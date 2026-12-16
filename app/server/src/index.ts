import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createThread, runAgent, type AgentMessage, type AgentRunCallbacks, type AgentRunResult, type AgentThread } from "./agent.js";
import { authHeadersFor } from "./auth.js";
import { authorChart, fitSpec, isAuthoringRequest, metricsNamed, retypeCustom, toCells, type CustomChart } from "./author.js";
import { BriefCache } from "./brief.js";
import { loadConfig, loadDotEnv, type Config } from "./config.js";
import { forSpeech, runDelegation, toAgentMessages, type DelegationEvent, type VoiceTurn } from "./delegation.js";
import { errorText } from "./errors.js";
import { createLiveSession, LiveSessionError } from "./liveSession.js";
import { chartCommand, defaultSpec, describeSpec, parseChartCommand, specFor, specFromQuestion, type ChartSpec } from "./chart.js";
import { actionCanvas, agentCanvas, canvasFor, chartBlock, compose, customBlock, finish, focusOf, kpiBlock, storylineKpis, metricCanvas, place, placement, remember, resetCanvas, seriesBlock, wrapCanvas, type Canvas, type ChartBlock } from "./canvas.js";
import { authoredCanvas, CANVAS_ASK, SPECIAL, vegaCanvas } from "./agentCanvas.js";
import { configFor, DOMAIN_IDS, DOMAINS, domainOf, type Domain, type DomainId } from "./domains.js";
import { LiveMetrics, parseIntent, touchActivity, withQueryLog, type QueryLog } from "./metrics.js";
import { isActionRequest, isWrapUp, Room, SPEAKERS, speakerOf } from "./room.js";
import type { AuthFn } from "./snowflake.js";
import { mark, MAX_STREAMS_PER_SESSION, setSource, span, subscribe, traced, tracesFor, withTrace } from "./trace.js";
import { clock, loadClock, periodsLine, refreshData } from "./demoClock.js";
import { pageImage, resolveCitations, type Citation } from "./documents.js";

/** web/ sits two levels up from both server/src (dev) and server/dist (built). */
const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");
const MAX_BODY_BYTES = 256 * 1024;
const KEEPALIVE_MS = 15_000;
const METRIC_RETRY_MS = 60_000;
/** Per-user limits per rolling minute: voice sessions, and lookups (ask / delegate / action / wrap-up). */
const SESSIONS_PER_MIN = 6;
const LOOKUPS_PER_MIN = 20;

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

/** One JSON line per event. Never log tokens or SDP. */
function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));
}

/** Last /api/diag line per session: at most one per second. */
const diagLast = new Map<string, number>();

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Sliding one-minute window per key. In memory: one limiter per app instance. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
  ) {}
  /** Seconds to wait, or 0 if the call is allowed (and counted). */
  take(key: string, now = Date.now()): number {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return Math.max(1, Math.ceil((recent[0] + this.windowMs - now) / 1000));
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
    return 0;
  }
}

/** The signed-in Snowflake user on SAR/SPCS ingress; the client address locally. */
function userKey(req: http.IncomingMessage): string {
  const user = req.headers["sf-context-current-user"];
  return (Array.isArray(user) ? user[0] : user)?.trim() || req.socket.remoteAddress || "local";
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large.");
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, "Body must be a JSON object.");
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function serveStatic(res: http.ServerResponse, urlPath: string): void {
  const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath).replace(/^\/+/, "");
  const file = path.resolve(WEB_DIR, rel);
  const type = STATIC_TYPES[path.extname(file)];
  if (!file.startsWith(WEB_DIR + path.sep) || !type || !fs.existsSync(file)) return sendJson(res, 404, { error: "Not found." });
  res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": type, "Cache-Control": "no-cache" });
  fs.createReadStream(file).pipe(res);
}

function str(value: unknown, name: string, max = 4000, required = true): string {
  const text = typeof value === "string" ? value.trim() : "";
  if ((required && !text) || text.length > max) throw new HttpError(400, `\`${name}\` must be a string of up to ${max} characters.`);
  return text;
}

export function parseTurns(value: unknown): VoiceTurn[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) throw new HttpError(400, "`turns` must be a list of at most 50 turns.");
  return value.map((turn: unknown) => {
    const { role, text } = (turn ?? {}) as { role?: unknown; text?: unknown };
    if ((role !== "user" && role !== "assistant") || typeof text !== "string" || text.length > 4000) {
      throw new HttpError(400, 'Each turn must be {role: "user" | "assistant", text}.');
    }
    return { role, text };
  });
}

function lastUserText(turns: readonly VoiceTurn[]): string {
  // The room's speech arrives in fragments ("show the split by" … "regions"): join the user turns since
  // Snowy last spoke, from the last one that addresses her (or just the last two when none does).
  let start = turns.length;
  while (start > 0 && turns[start - 1].role === "user") start -= 1;
  const run = turns.slice(start).map((t) => t.text.trim()).filter(Boolean);
  if (!run.length) {
    for (let i = turns.length - 1; i >= 0; i -= 1) if (turns[i].role === "user" && turns[i].text.trim()) return turns[i].text.trim();
    return "";
  }
  let from = -1;
  for (let i = run.length - 1; i >= 0; i -= 1) if (/\bsnowy\b/i.test(run[i])) { from = i; break; }
  if (from < 0) from = Math.max(0, run.length - (run[run.length - 1].split(/\s+/).length <= 3 ? 2 : 1));
  return run.slice(from).join(" ").replace(/\s*[-–—]\s+/g, " ").replace(/\s+/g, " ").trim();
}

/** Strip the wake word so "Hey Snowy, ..." parses like the question itself. */
function stripWake(text: string): string {
  const q = text.replace(/^\s*(hey|hi|ok|okay)?,?\s*snowy[,.!:]?\s*/i, "").trim();
  // "Close it. What does our contract say ...": the question is the request; any answer closes the page viewer.
  const m = /^(?:ok(?:ay)?,?\s*)?(?:close|hide|dismiss)\s+(?:it|that|this|the (?:document|doc|page|policy|contract|playbook|agreement|viewer))\s*[.,;!:]+\s*(?:and\s+)?(?:(?:hey\s+)?snowy[,.!:]?\s*)?(.+)$/i.exec(q);
  return m && m[1].split(/\s+/).length >= 4 ? m[1].trim() : q;
}

/** One domain's agent config, live metrics and briefing. */
type DomainRuntime = { domain: Domain; config: Config; metrics: LiveMetrics; briefs: BriefCache };
type Services = { config: Config; auth: AuthFn; room: Room; domains: Record<DomainId, DomainRuntime> };

function runtimeFor(svc: Services, value: unknown): DomainRuntime {
  return svc.domains[domainOf(value)];
}
type Answer = Extract<DelegationEvent, { type: "answer" }> & { queries?: QueryLog[] };

/** quickAnswer plus the live Snowflake queries it ran (query ids for the trace and the answer). */
async function quickAnswer(svc: Services, rt: DomainRuntime, sessionId: string, question: string, screen = ""): Promise<Answer | null> {
  touchActivity(svc.config, svc.auth, (msg, fields) => log("info", msg, fields));
  const { value, queries } = await withQueryLog(() => quickRoute(svc, rt, sessionId, question, screen));
  return value && queries.length ? { ...value, queries } : value;
}

/**
 * Everything that does not need the Cortex Agent: action items, wrap-up,
 * screen composition, chart commands and the fast path, each answered by a
 * live query. Null: send it to the agent.
 */
/** Same chart on screen, ignoring label and legend toggles. */
function sameChart(a: ChartSpec, b: ChartSpec): boolean {
  const k = (s: ChartSpec) => JSON.stringify([s.metric, [...s.facilities].sort(), s.unit, s.groupBy, s.window, s.grain, s.type, s.period ?? null]);
  return k(a) === k(b);
}

async function quickRoute(svc: Services, rt: DomainRuntime, sessionId: string, question: string, screen = ""): Promise<Answer | null> {
  const started = Date.now();
  const q = stripWake(question);
  const { domain, metrics } = rt;
  if (sessionId && isActionRequest(q)) {
    mark("router", "Route: action item", { why: "assign / action-item phrasing" });
    const action = await traced("roomdb", "Create action item", { procedure: `${domain.schema}.CREATE_ACTION_ITEM` }, () => svc.room.createAction(sessionId, q, domain), (a) => ({ actionId: a.actionId, owner: a.owner }));
    setSource("action");
    const due = new Date(`${action.dueDate}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
    const canvas = await actionCanvas(metrics, sessionId, { t: "act", h: `${action.owner} · due ${due}`, b: action.item });
    return { type: "answer", source: "action", action, canvas, text: `Done: ${action.owner} owns "${action.item}", due ${due}.`, toolTypes: [], totalMs: Date.now() - started };
  }
  if (sessionId && isWrapUp(q)) {
    mark("router", "Route: wrap-up", { why: "wrap-up phrasing" });
    const wrapup = await traced("roomdb", "Wrap up the meeting", { schema: domain.schema, model: rt.config.noteModel }, () => svc.room.wrapUp(sessionId, domain), (w) => ({ decisions: w.decisions.length, actionItems: w.actionItems.length }));
    setSource("wrapup");
    const text =
      `${wrapup.summary} ${wrapup.decisions.length} decision${wrapup.decisions.length === 1 ? "" : "s"} and ` +
      `${wrapup.actionItems.length} action item${wrapup.actionItems.length === 1 ? "" : "s"} are on screen.`;
    const canvas = await wrapCanvas(metrics, sessionId, wrapup);
    return { type: "answer", source: "wrapup", wrapup, canvas, text: text.trim(), toolTypes: [], totalMs: Date.now() - started };
  }
  // "Open the contract", "show me page two", "close the document": the page viewer, on the last cited sources.
  const docCommand = sessionId ? openDocCommand(rt, sessionId, q) : null;
  if (docCommand) {
    mark("router", "Route: open document", { why: "open / page / close phrasing" });
    setSource("document");
    return { ...docCommand, totalMs: Date.now() - started };
  }
  // What a policy, contract or procedure says: the agent's document search answers it, not a metric lookup.
  if (DOCUMENT_QUESTION.test(` ${q.toLowerCase()} `)) {
    mark("router", "Route: Cortex Agent (documents)", { why: "asks what a policy, contract or procedure says" });
    return null;
  }
  // ROUTING=agent: no live SQL paths. The full agent answers (with the conversation and the screen) and draws the chart.
  if (svc.config.agentOnly) {
    mark("router", "Route: Cortex Agent (agent-only routing)", { why: "ROUTING=agent" });
    return null;
  }
  // "What should we worry about?": the storylines as tiles, live from Snowflake, with the figures to say.
  // Only when no metric is named: "how are we doing on our MLR" is an MLR question.
  const overview = OVERVIEW.test(q.toLowerCase()) && !metricsNamed(q.toLowerCase(), domain) && metrics.ready ? await compose(metrics, sessionId, "show the storylines as tiles") : null;
  if (overview) {
    mark("router", "Route: overview (storyline tiles)", { why: "overview / worry phrasing" });
    setSource("canvas");
    const kpis = overview.canvas.blocks.filter((b): b is Extract<typeof b, { kind: "kpi" }> => b.kind === "kpi");
    const figures = kpis.map((k) => `${k.title.replace(/ · /, " ")}: ${k.display}${k.bad ? " (moving the wrong way)" : ""}`).join("; ");
    return { type: "answer", source: "canvas", text: `${overview.text} Figures: ${figures}.`, canvas: overview.canvas, toolTypes: [], totalMs: overview.ms };
  }
  const handOff = (why: string): Promise<Answer | null> => {
    const onScreen = chartSpecs.get(sessionId);
    mark("router", "Route: hand off to Cortex Agent", { why });
    return authored(svc, rt, sessionId, onScreen ? `${describeSpec(onScreen, domain)} \u2014 change: ${q} (build the chart with this change; keep everything else the same)` : q, screen, q);
  };
  // Screen composition (tiles, side by side, rank in a table, restyle the second one ...): live SQL, no agent.
  const composeStep = span("router", "Routing: compose the canvas?", {});
  const composed = metrics.ready ? await compose(metrics, sessionId, q) : null;
  composeStep.end("ok", { compose: composed?.op ?? false });
  // A screen edit the live engine can't make (or made no change for): the agent builds it.
  if (composed && (composed.op === "unsupported" || composed.op === "unchanged")) return handOff(`live engine: ${composed.op}`);
  if (composed) {
    mark("router", "Route: compose canvas", { why: "screen layout request", op: composed.op });
    setSource("canvas");
    const focus = composed.canvas.blocks[focusOf(domain, sessionId)];
    if (focus?.kind === "chart" && focus.spec) chartSpecs.set(sessionId, focus.spec);
    // Labels on a custom chart: later restyles keep them.
    const prevCustom = customCharts.get(sessionId);
    if ((composed.op === "labels" || composed.op === "legend") && focus?.kind === "chart" && (focus.chart as { kind?: string }).kind === "custom" && prevCustom) rememberCustom(sessionId, prevCustom.question, focus.chart as CustomChart);
    return { type: "answer", source: "canvas", text: composed.text, canvas: composed.canvas, toolTypes: [], totalMs: composed.ms };
  }
  // A custom chart on screen: "make it a bar chart" re-renders the same rows.
  const custom = customCharts.get(sessionId);
  if (custom) {
    const retyped = retypeCustom(q, custom.chart, domain);
    if (retyped) {
      mark("router", "Route: restyle custom chart", { why: "chart on screen + chart-type words", type: retyped.chart.spec.type });
      mark("chart", "Re-render same rows (no query)", { rows: retyped.chart.rows.length }, Date.now() - started);
      setSource("chart");
      rememberCustom(sessionId, custom.question, retyped.chart);
      const at = canvasFor(domain, sessionId)?.blocks.findIndex((b) => b.kind === "chart" && (b.chart as { kind?: string }).kind === "custom") ?? -1;
      const canvas = place(domain, sessionId, customBlock(retyped.chart, custom.question), at >= 0 ? { mode: "replace", index: at } : { mode: "replace-all" });
      return { type: "answer", source: "chart", text: retyped.text, chart: retyped.chart, canvas, toolTypes: [], totalMs: Date.now() - started };
    }
  }
  // A Data to Chart (Vega) chart on screen: refinements re-author the original request with the change.
  const vegaQ = vegaQuestions.get(sessionId);
  if (vegaQ && canvasFor(domain, sessionId)?.blocks.some(isAuthoredBlock) && VEGA_REFINE.test(` ${q.toLowerCase()} `) && !metricsNamed(q.toLowerCase(), domain)) {
    mark("router", "Route: re-author agent chart", { why: "refinement of the Data to Chart chart on screen" });
    return authored(svc, rt, sessionId, `${vegaQ} \u2014 change: ${q} (this replaces any period, grouping or chart type in the original request)`, screen, `${vegaQ}; then: ${q}`.slice(0, 500));
  }
  // Chart commands edit what is on screen, so they go before the fast path. Parsing first: no query unless it is one.
  const routeStep = span("router", "Routing: chart command?", {});
  const prevSpec = chartSpecs.get(sessionId) ?? defaultSpec(domain);
  // Styling the live engine has no notion of (colors, highlight, annotate): the agent builds it rather than a filter being guessed.
  if (chartSpecs.has(sessionId) && /\b(colou?r(ed|s)?|red|green|fade|faded|grey|gray|highlight(ed)?|annotate|shade|bold|dashed|thicker)\b/.test(q.toLowerCase())) return handOff("styling the live engine can't do");
  const isCommand = Boolean(parseChartCommand(q, prevSpec, domain));
  routeStep.end("ok", { command: isCommand });
  // A brand-new chart (scatter, pie, by hour, top 5 ...): the domain agent queries it on the session thread.
  if (isAuthoringRequest(q, isCommand, domain)) {
    mark("router", "Route: author a new chart", { why: "new chart shape the live chart engine cannot build" });
    return authored(svc, rt, sessionId, q, screen);
  }
  // "Last 30 days" on a custom chart: re-author the original request with the change.
  if (custom && isCommand && !metricsNamed(q.toLowerCase(), domain)) {
    mark("router", "Route: re-author custom chart", { why: "period/grouping change on a custom chart" });
    return authored(svc, rt, sessionId, `${custom.question} — change: ${q} (this replaces any period or grouping in the original request; keep it a ${custom.chart.spec.type.replace("_", " ")} chart)`, screen);
  }
  const spec0 = isCommand ? parseChartCommand(q, prevSpec, domain) : null;
  // The headline tile's query runs alongside the chart's, for a one-line chart.
  const kpiFor = (metric: string, facility: string | null, unit: string | null) => kpiBlock(metrics, metric, facility, unit).catch(() => null);
  const commandKpi = spec0 && spec0.groupBy === "none" && metrics.ready ? kpiFor(spec0.metric, spec0.facilities.length === 1 ? spec0.facilities[0] : null, spec0.unit) : undefined;
  const command = isCommand ? await chartCommand(metrics, q, prevSpec) : null;
  // A chart request that leaves the chart as it was means the live engine didn't understand the change: the agent builds it.
  if (isCommand && chartSpecs.has(sessionId) && (!command || sameChart(command.spec, prevSpec))) return handOff(command ? "live engine made no change" : "live engine returned no chart");
  if (command) {
    mark("router", "Route: chart command", { why: "edits the chart on screen" });
    mark("chart", "Chart engine (live SQL)", { metric: command.spec.metric, source: metrics.source }, command.ms);
    setSource("chart");
    rememberSpec(sessionId, command.spec);
    const block: ChartBlock = { kind: "chart", id: "c-main", title: command.chart.title, src: "sql", describe: describeSpec(command.spec, domain), chart: command.chart, spec: command.spec };
    const canvas = await metricCanvas(metrics, sessionId, block, command.ms, command.spec.unit === spec0?.unit ? commandKpi : undefined);
    return { type: "answer", source: "chart", text: command.text, chart: command.chart, spec: command.spec, canvas, toolTypes: [], totalMs: Date.now() - started };
  }
  const intent = metrics.ready ? parseIntent(q, domain) : null;
  const fastKpi = intent ? kpiFor(intent.metric, intent.facility, intent.unit) : undefined;
  const fast = intent ? await metrics.fast(q) : null;
  if (fast) {
    mark("router", "Route: fast path", { why: "single metric question, answered by one live query" });
    mark("metrics", "Fast path (live SQL)", { metric: fast.intent.metric, source: metrics.source }, fast.ms);
    setSource("fast");
    rememberSpec(sessionId, specFor(fast.intent.metric, fast.intent.facility, fast.intent.unit, domain));
    const canvas = await metricCanvas(metrics, sessionId, { ...seriesBlock(fast.chart, domain), id: "c-main" }, 0, fastKpi);
    return { type: "answer", source: "fast", text: fast.text, chart: fast.chart, canvas, toolTypes: [], totalMs: Date.now() - started };
  }
  mark("router", "Route: Cortex Agent", { why: "needs reasoning or data beyond METRIC_DAILY" });
  return null;
}

async function authored(svc: Services, rt: DomainRuntime, sessionId: string, question: string, screen: string, baseQuestion?: string): Promise<Answer> {
  const where = placement(rt.domain, sessionId, question);
  let lastRun: AgentRunResult | undefined;
  const ask = async (text: string) => {
    const message: AgentMessage = { role: "user", content: [{ type: "text", text: `${periodsLine()}\n${text}` }] };
    lastRun = await runOnThread(svc, rt, sessionId, message, [message], {});
    return lastRun;
  };
  const result = await authorChart(rt.config, svc.auth, question, screen, log, rt.domain, ask);
  setSource("chart");
  lastRuns.delete(`${rt.domain.id}:${sessionId}`);
  // The agent's own screen layout (or its Data to Chart chart) wins over the app's.
  const byAgent = lastRun ? agentScreen(rt, sessionId, lastRun, question, result.text, SPECIAL.test(question)) : null;
  if (byAgent) {
    if (sessionId) {
      if (byAgent.canvas.blocks.some(isAuthoredBlock)) vegaQuestions.set(sessionId, baseQuestion ?? question);
      else vegaQuestions.delete(sessionId);
    }
    log("info", "Chart authored", { sessionId, domain: rt.domain.id, question: question.slice(0, 200), ...result.timings, canvas: byAgent.how });
    const text = result.chart || !lastRun?.text ? result.text : lastRun.text;
    return { type: "answer", source: byAgent.source, text, ...(result.chart ? { chart: result.chart } : {}), canvas: byAgent.canvas, toolTypes: lastRun?.toolTypes ?? ["system_execute_sql"], totalMs: result.timings.totalMs };
  }
  mark("chart", "Canvas composed by app", { why: lastRun?.canvasError ?? (lastRun?.canvasRaw ? "agent canvas rejected" : "no agent canvas") });
  if (result.chart) mark("chart", "Render custom chart", { type: result.chart.spec.type, rows: result.chart.rows.length });
  const fields = { sessionId, domain: rt.domain.id, question: question.slice(0, 200), ...result.timings, type: result.chart?.spec.type, rows: result.chart?.rows.length };
  if (result.error) log("warn", "Chart authoring failed", { ...fields, error: result.error, sql: result.sql?.slice(0, 1500) });
  else log("info", "Chart authored", { ...fields, sql: result.sql?.slice(0, 1500) });
  if (result.chart) rememberCustom(sessionId, question, result.chart);
  const canvas = result.chart ? place(rt.domain, sessionId, customBlock(result.chart, question), where) : undefined;
  return { type: "answer", source: "chart", text: result.text, ...(result.chart ? { chart: result.chart, canvas } : {}), toolTypes: ["system_execute_sql"], totalMs: result.timings.totalMs };
}

/** Wording that asks what a written policy, contract or procedure says or requires. */
/** "What should we worry about?", "what's going on?": an overview, answered with the storyline tiles. */
const OVERVIEW = /\b(worr(y|ied|ies)|concern(ed|s)?|on fire|keep(s)? me up|what('s| is) going on|what('s| is) happening|how are we doing|what should (we|i) (know|look at|focus on)|anything (we|i) should know|big picture)\b/;
const DOCUMENT_QUESTION = /\b(polic(?:y|ies)|procedures?|protocols?|playbooks?|contracts?|agreements?|clauses?|exhibits?|guidelines?|statement of work|sow|service levels?|slas?|criteria|step therapy|per our|according to|what (?:does|do) (?:our|the) \w+(?: \w+)? (?:say|require|state)|what(?:'s| is) (?:required|the process|our process|the escalation)|escalation (?:steps|tiers?|path|process)|who (?:must|has to|needs to|is responsible|approves)|(?:are|is) we (?:required|allowed|permitted))\b/;

/** The data refresh in progress or last finished (one at a time). */
let refreshJob: { state: "idle" | "running" | "done" | "error"; startedAt?: number; finishedAt?: number; target?: string; result?: unknown; message?: string; today?: string } = { state: "idle" };

/** The request behind the Data to Chart chart on each room screen, so refinements can re-author it. */
const vegaQuestions = new Map<string, string>();
const isAuthoredBlock = (b: { kind: string; chart?: unknown }) => b.kind === "vega" || (b.kind === "chart" && (b.chart as { kind?: string } | undefined)?.kind === "custom");
const VEGA_REFINE = /\b(make|turn|switch|change|convert|redo|show)\b.*\b(it|that|this)\b|\b(as|into) an? \w+|\blast \d+|\bover the last\b|\b(by|per) (campus|unit|region|week|day|month)\b|\b(weekly|daily|monthly|bins?|buckets?)\b|\b(just|only|exclude|excluding|without|focus on|zoom in|drop|remove|add|include|instead|compare)\b|\btop \d+\b|\b(highlight|sort|rank)\b/;

/** Custom (authored) chart on each room screen, with the request that built it. */
const customCharts = new Map<string, { question: string; chart: CustomChart }>();
function rememberCustom(sessionId: string, question: string, chart: CustomChart): void {
  if (!sessionId) return;
  customCharts.delete(sessionId);
  vegaQuestions.delete(sessionId);
  customCharts.set(sessionId, { question, chart });
  if (customCharts.size > 200) customCharts.delete(customCharts.keys().next().value as string);
}

/** The chart spec on each room screen, so "show that by campus" applies to it. */
const chartSpecs = new Map<string, ChartSpec>();
function rememberSpec(sessionId: string, spec: ChartSpec): void {
  if (!sessionId) return;
  customCharts.delete(sessionId);
  vegaQuestions.delete(sessionId);
  chartSpecs.delete(sessionId);
  chartSpecs.set(sessionId, spec);
  if (chartSpecs.size > 1000) chartSpecs.delete(chartSpecs.keys().next().value as string);
}

/** Agent answer about one named metric: put its chart on screen (live query) and remember it. */
async function withAgentChart(svc: Services, rt: DomainRuntime, sessionId: string, question: string, answer: Answer): Promise<Answer> {
  const run = sessionId ? lastRuns.get(`${rt.domain.id}:${sessionId}`) : undefined;
  if (sessionId) lastRuns.delete(`${rt.domain.id}:${sessionId}`);
  // Voice answers arrive without citations: resolve the run's, so the Sources chips show and can be opened.
  if (!answer.citations?.length && run?.citations?.length) {
    const citations = await resolveCitations(svc.config, svc.auth, run.citations).catch((error) => {
      log("warn", "Citations not resolved", { error: errorText(error).slice(0, 200) });
      return [];
    });
    if (citations.length) answer = { ...answer, citations };
  }
  if (sessionId && answer.citations?.length) rememberCitations(rt, sessionId, answer.citations as Citation[]);
  const byAgent = run ? agentScreen(rt, sessionId, run, question, answer.text, SPECIAL.test(question)) : null;
  if (byAgent) return { ...answer, source: byAgent.source, canvas: byAgent.canvas };
  if (run) mark("chart", "Canvas composed by app", { why: run.canvasError ?? (run.canvasRaw ? "agent canvas rejected" : "no agent canvas") });
  if (!rt.metrics.ready) return answer;
  // ROUTING=agent: no live SQL behind the agent's answer. Without its own layout, the screen charts
  // the agent's last query result (no extra query); a one-row answer shows as text.
  if (svc.config.agentOnly) {
    const hit = run ? [...run.sqlResults].reverse().find((r) => r.ok && r.columns.length >= 2 && r.rows.length > 1) : undefined;
    if (sessionId && hit) {
      const rows = toCells(hit.columns, hit.rows.slice(0, 500));
      const chart: CustomChart = { kind: "custom", spec: fitSpec({}, hit.columns, rows, question, rt.domain), columns: hit.columns, rows };
      mark("chart", "Chart from the agent's query result", { type: chart.spec.type, rows: rows.length });
      rememberCustom(sessionId, question, chart);
      const canvas = place(rt.domain, sessionId, customBlock(chart, question), placement(rt.domain, sessionId, question));
      return { ...answer, chart, canvas };
    }
    return { ...answer, canvas: agentCanvas(rt.metrics, sessionId, answer.text, null) };
  }
  const spec = specFromQuestion(question, rt.domain);
  const block: ChartBlock | null = spec ? await chartBlock(rt.metrics, spec, "c-main").catch(() => null) : null;
  if (spec && block) {
    mark("chart", "Chart engine: agent's metric on screen", { metric: spec.metric });
    rememberSpec(sessionId, spec);
  }
  const canvas = agentCanvas(rt.metrics, sessionId, answer.text, block);
  return block ? { ...answer, chart: block.chart, spec, canvas } : { ...answer, canvas };
}

/**
 * One Cortex Agents thread per room session, so the agent keeps its own memory
 * of earlier lookups. Each run sends one user message (thread rule) carrying the
 * question, what Snowy last said, and what the room screen shows.
 */
const threads = new Map<string, AgentThread>();
/** The last agent run per room screen, so its canvas block and data reach the answer. */
const lastRuns = new Map<string, AgentRunResult>();
/** The sources of the last answer that cited documents, per room screen, for "open the document". */
const lastCitations = new Map<string, { citations: Citation[]; open?: { index: number; page: number } }>();

function rememberCitations(rt: DomainRuntime, sessionId: string, citations: Citation[]): void {
  const key = `${rt.domain.id}:${sessionId}`;
  lastCitations.delete(key);
  lastCitations.set(key, { citations });
  if (lastCitations.size > 500) lastCitations.delete(lastCitations.keys().next().value as string);
}

const OPEN_DOC = /\b(open|pull up|bring up|pull (?:it|that) up|bring (?:it|that) up|go to|turn to|flip to|take me to|show (?:me )?(?:the )?(?:source|citation|document|doc|page|actual|original|exhibit))\b|\b(next|previous|prior|last) page\b|\bpage (\d+|one|two|three|four|five|six)\b/;
const CLOSE_DOC = /\b(close|hide|dismiss|put away)\b.*\b(document|doc|source|page|viewer|contract|policy|playbook|agreement|that|it|this)\b/;
const DOC_WORD = /\b(document|doc|source|citation|page|contract|policy|playbook|agreement|exhibit|procedure)\b/;
const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };

/** "Open the contract", "page two", "next page", "close it": null when it is not a page-viewer request. */
function openDocCommand(rt: DomainRuntime, sessionId: string, question: string): Omit<Answer, "totalMs"> | null {
  const q = question.toLowerCase();
  const key = `${rt.domain.id}:${sessionId}`;
  const state = lastCitations.get(key);
  if (CLOSE_DOC.test(q)) {
    // Opened by voice or by tapping a Sources chip: either way the viewer is the thing to close.
    if (!state?.citations.length) return null;
    state.open = undefined;
    return { type: "answer", source: "document", text: "Closed the document.", toolTypes: [], openDoc: { close: true }, citations: state.citations };
  }
  const m = OPEN_DOC.exec(q);
  // "Open it" / "pull it up" count only once a document has been cited.
  if (!m || !(DOC_WORD.test(q) || (state?.citations.length && /\b(open|pull up|bring up) (it|that)\b|\b(open|pull|bring) (it|that) up\b/.test(q)))) return null;
  if (!state?.citations.length)
    return { type: "answer", source: "document", text: "No document has been cited yet. Ask me what a policy or contract says, and I can open the page it came from.", toolTypes: [] };
  const { citations } = state;
  // Which document: the one whose title the request names, else the one already open, else the first source.
  const named = citations.findIndex((c) => c.title.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3 && !/^(policy|with|from|and|the)$/.test(w)).some((w) => q.includes(w)));
  const index = named >= 0 ? named : state.open?.index ?? 0;
  const c = citations[index];
  let page = c.page;
  const step = /\bnext page\b/.test(q) ? 1 : /\b(previous|prior|last) page\b/.test(q) ? -1 : 0;
  const asked = /\bpage (\d+|one|two|three|four|five|six)\b/.exec(q);
  if (asked) page = NUMBER_WORDS[asked[1]] ?? Number(asked[1]);
  else if (step && state.open?.index === index) page = state.open.page + step;
  if (page < 1 || page > c.pageCount)
    return { type: "answer", source: "document", text: `${c.title} has ${c.pageCount} page${c.pageCount === 1 ? "" : "s"}; there is no page ${page}.`, toolTypes: [], citations };
  state.open = { index, page };
  const cited = citations.some((s) => s.docId === c.docId && s.page === page);
  return { type: "answer", source: "document", text: `On screen: ${c.title}, page ${page}${cited ? ", with the cited lines highlighted" : ""}.`, toolTypes: [], citations, openDoc: { index, page } };
}

/**
 * The agent's proposed screen bound to its run's data, or its Data to Chart
 * chart; null when the app should compose the screen.
 */
function agentScreen(rt: DomainRuntime, sessionId: string, run: AgentRunResult, question: string, text: string, special: boolean): { canvas: Canvas; source: string; how: string } | null {
  const got = authoredCanvas(run, rt.domain, question);
  let canvas: Canvas | null = "canvas" in got ? got.canvas : null;
  if (!canvas && "error" in got && got.error !== "no canvas block") log("warn", "Agent canvas rejected", { sessionId, domain: rt.domain.id, error: got.error, raw: JSON.stringify(run.canvasRaw ?? null).slice(0, 600) });
  // A Data to Chart answer the agent drew but did not lay out (or laid out without it).
  if (run.chartResults.length && (!canvas || !canvas.blocks.some((b) => b.kind === "vega")) && special) canvas = vegaCanvas(run, text) ?? canvas;
  if (!canvas) return null;
  const blocks = canvas.blocks.map((b) => `${b.kind}:${b.describe}`).join(" | ").slice(0, 400);
  const how = "canvas" in got && canvas === got.canvas ? "agent" : "data_to_chart";
  mark("chart", how === "agent" ? "Canvas authored by agent" : "Canvas composed by app (Data to Chart)", { layout: canvas.layout, blocks, ...("error" in got ? { rejected: got.error } : {}) });
  remember(rt.domain, sessionId, canvas);
  return { canvas, source: canvas.blocks.some((b) => b.kind === "vega") ? "data_to_chart" : "agent", how };
}

function threadMessage(turns: readonly VoiceTurn[], question: string, screen: string): AgentMessage {
  let said = "";
  for (let i = turns.length - 1; i >= 0; i -= 1) if (turns[i].role === "assistant" && turns[i].text.trim()) { said = turns[i].text.trim(); break; }
  const context = [said && `Snowy just told the room: "${said}"`, screen && `The room screen shows: ${screen}`].filter(Boolean);
  const text = context.length ? `(Context: ${context.join(". ")}. Resolve "this" or "that week" against it.)\n${question}` : question;
  // The periods come from the demo clock with each question: the agent spec holds no dates.
  return { role: "user", content: [{ type: "text", text: `${periodsLine()}\n${text}\n\n${CANVAS_ASK}` }] };
}

async function runOnThread(
  svc: Services,
  rt: DomainRuntime,
  sessionId: string,
  single: AgentMessage,
  fallback: AgentMessage[],
  callbacks: AgentRunCallbacks,
  signal?: AbortSignal,
): Promise<AgentRunResult> {
  const config = rt.config;
  const agent = `${config.agentDatabase}.${config.agentSchema}.${config.agentName}`;
  setSource("agent");
  // Status phases and tool calls show up on the trace as they stream.
  const traceCallbacks: AgentRunCallbacks = {
    onStatus: (status, message) => {
      mark("agent", `Agent: ${status}`, { message: message?.slice(0, 120) });
      callbacks.onStatus?.(status, message);
    },
    onToolUse: (toolType) => {
      mark("agent", `Agent tool: ${toolType}`, { toolType });
      callbacks.onToolUse?.(toolType);
    },
  };
  const run = (messages: AgentMessage[], thread?: AgentThread) =>
    traced("agent", "Cortex Agent run", { agent, threadId: thread?.threadId, parentMessageId: thread?.parentMessageId, stateless: !thread || undefined },
      () => runAgent(config, messages, svc.auth(), traceCallbacks, signal, fetch, thread),
      (r) => ({ toolTypes: r.toolTypes.join(", ") || "none", assistantMessageId: r.assistantMessageId }));
  if (!sessionId) return run(fallback);
  // Keyed by domain too: a session never moves its thread to another agent.
  const key = `${rt.domain.id}:${sessionId}`;
  try {
    let thread = threads.get(key);
    if (!thread) {
      const threadId = await traced("agent", "Create agent thread", { api: "/api/v2/cortex/threads" }, () => createThread(config, svc.auth(), `room ${rt.domain.id} ${sessionId}`), (id) => ({ threadId: id }));
      thread = { threadId, parentMessageId: 0 };
      threads.set(key, thread);
      log("info", "Agent thread created", { sessionId, domain: rt.domain.id, threadId: thread.threadId });
    } else mark("agent", "Reuse agent thread", { threadId: thread.threadId, parentMessageId: thread.parentMessageId });
    const result = await run([single], thread);
    if (result.assistantMessageId) thread.parentMessageId = result.assistantMessageId;
    lastRuns.delete(key);
    lastRuns.set(key, result);
    if (lastRuns.size > 500) lastRuns.delete(lastRuns.keys().next().value as string);
    return result;
  } catch (error) {
    if (signal?.aborted) throw error;
    // Never leave the room without an answer: drop the thread and run stateless.
    log("warn", "Thread run failed; running stateless", { sessionId, error: errorText(error) });
    threads.delete(key);
    return run(fallback);
  }
}

async function agentAnswer(svc: Services, rt: DomainRuntime, sessionId: string, single: AgentMessage, messages: AgentMessage[]): Promise<Answer> {
  const result = await runOnThread(svc, rt, sessionId, single, messages, {});
  const citations = await resolveCitations(svc.config, svc.auth, result.citations).catch((error) => {
    log("warn", "Citations not resolved", { error: errorText(error).slice(0, 200) });
    return [];
  });
  return { type: "answer", source: "agent", text: forSpeech(result.text) || "I looked, but found nothing for that question.", toolTypes: result.toolTypes, totalMs: result.totalMs, ...(citations.length ? { citations } : {}) };
}

async function handleDelegate(svc: Services, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const body = await readJson(req);
  const delegationId = str(body.delegationId, "delegationId", 128);
  const sessionId = str(body.sessionId, "sessionId", 128, false);
  const turns = parseTurns(body.turns);
  const screen = str(body.screen ?? "", "screen", 600, false);
  const rt = runtimeFor(svc, body.domain);

  const controller = new AbortController();
  res.on("close", () => controller.abort());
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  const emit = (event: DelegationEvent) => {
    if (event.type === "answer") mark("router", "Answer streamed to browser (SSE)", { source: (event as Answer).source, chars: event.text.length });
    if (!res.writableEnded) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const keepalive = setInterval(() => !res.writableEnded && res.write(": ping\n\n"), KEEPALIVE_MS);

  log("info", "Delegation started", { delegationId, domain: rt.domain.id, turns: turns.length });
  await withTrace(userKey(req), sessionId, rt.domain.id, "voice", async () => {
  mark("router", "POST /api/delegate", { delegationId, turns: turns.length, question: lastUserText(turns).length + " chars" });
  // Agent answers get their chart from a live query: emit once it is back.
  const pending: Promise<void>[] = [];
  try {
    const quick = await quickAnswer(svc, rt, sessionId, lastUserText(turns), screen).catch((error) => {
      log("warn", "Quick path failed; using the agent", { error: errorText(error) });
      return null;
    });
    if (quick) {
      log("info", "Delegation answered", { delegationId, source: quick.source, ms: quick.totalMs });
      emit(quick);
      return;
    }
    const voiceTurns = turns.map((t) => ({ ...t, text: t.role === "user" ? stripWake(t.text) : t.text }));
    const single = threadMessage(voiceTurns, lastUserText(voiceTurns), screen);
    await runDelegation(
      voiceTurns,
      (messages, callbacks, signal) => runOnThread(svc, rt, sessionId, single, messages, callbacks, signal),
      (event) => {
        if (event.type === "answer") {
          log("info", "Delegation answered", { delegationId, source: "agent", ms: event.totalMs, tools: event.toolTypes });
          pending.push(withAgentChart(svc, rt, sessionId, lastUserText(voiceTurns), { ...event, source: "agent" }).then(emit));
          return;
        }
        if (event.type === "error") {
          log("error", "Delegation failed", { delegationId, status: event.status, detail: event.detail });
          return emit({ type: "error", text: event.text, detail: "The lookup failed. Details are in the server log." });
        }
        emit(event);
      },
      controller.signal,
      screen,
    );
    await Promise.all(pending);
  } finally {
    clearInterval(keepalive);
    res.end();
  }
  });
}

/** Typed-question fallback: same routing as a voice delegation, as plain JSON. */
async function handleAsk(svc: Services, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const body = await readJson(req);
  const q = str(body.q, "q", 2000);
  const sessionId = str(body.sessionId, "sessionId", 128, false);
  const history = parseTurns(body.turns);
  const screen = str(body.screen ?? "", "screen", 600, false);
  const rt = runtimeFor(svc, body.domain);
  return withTrace(userKey(req), sessionId, rt.domain.id, "typed", async () => {
    mark("router", "POST /api/ask", { question: `${q.length} chars` });
    const quick = await quickAnswer(svc, rt, sessionId, q, screen);
    if (quick) return sendJson(res, 200, quick);
    const messages = toAgentMessages([...history, { role: "user", text: stripWake(q) }], undefined, screen);
    const answer = await agentAnswer(svc, rt, sessionId, threadMessage(history, stripWake(q), screen), messages);
    sendJson(res, 200, await withAgentChart(svc, rt, sessionId, stripWake(q), answer));
  });
}

/** GET /api/trace/stream: live trace events for one room session (SSE). */
function handleTraceStream(req: http.IncomingMessage, res: http.ServerResponse, sessionId: string): void {
  if (!subscribe(userKey(req), sessionId, res)) throw new HttpError(429, `At most ${MAX_STREAMS_PER_SESSION} trace streams per session.`);
  res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.write(`event: hello\ndata: ${JSON.stringify({ sessionId })}\n\n`);
  const keepalive = setInterval(() => !res.writableEnded && res.write(": ping\n\n"), KEEPALIVE_MS);
  res.on("close", () => clearInterval(keepalive));
}

function rejectCrossSite(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if ((req.method !== "POST" && !req.url?.startsWith("/api/trace")) || !origin) return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    return true;
  }
}

export function createServer(svc: Services): http.Server {
  const { config, room } = svc;
  const sessionLimit = new RateLimiter(SESSIONS_PER_MIN);
  const lookupLimit = new RateLimiter(LOOKUPS_PER_MIN);
  const limited = (req: http.IncomingMessage, res: http.ServerResponse, limiter: RateLimiter, what: string): boolean => {
    const wait = limiter.take(userKey(req));
    if (!wait) return false;
    res.setHeader("Retry-After", String(wait));
    throw new HttpError(429, `Too many ${what}. Try again in ${wait} s.`);
  };
  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const route = `${req.method} ${url.pathname}`;
    const started = Date.now();
    try {
      if (rejectCrossSite(req)) throw new HttpError(403, "Cross-site request refused.");
      if (req.method === "POST" && !/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
        throw new HttpError(415, "POST bodies must be application/json.");
      }
      switch (route) {
        case "GET /api/config": {
          const rt = runtimeFor(svc, url.searchParams.get("domain"));
          const d = rt.domain;
          return sendJson(res, 200, {
            domain: d.id,
            title: d.title,
            subtitle: d.subtitle,
            today: clock.today,
            dataRefresh: svc.config.dataRefresh,
            dataRefreshedAt: clock.refreshedAt,
            dataShiftDays: clock.shiftDays,
            liveMetrics: rt.metrics.ready,
            metricSource: rt.metrics.source,
            metricCatalog: rt.metrics.catalog,
            available: rt.metrics.ready,
            domains: Object.fromEntries(DOMAIN_IDS.map((id) => [id, { title: DOMAINS[id].title, available: svc.domains[id].metrics.ready }])),
            speakers: SPEAKERS.filter((s) => s !== "Snowy"),
            facilities: d.FACILITIES,
            units: d.UNITS,
            facilityLabel: d.facilityLabel,
            facilityPlural: d.facilityPlural,
            unitLabel: d.unitLabel,
            defaultMetric: d.defaultMetric,
            windowMax: d.windowMax,
            metrics: Object.fromEntries(Object.entries(d.METRICS).map(([k, v]) => [k, { label: v.label, kind: v.kind }])),
            agent: `${rt.config.agentDatabase}.${rt.config.agentSchema}.${rt.config.agentName}`,
            arch: {
              gateway: rt.config.aiGatewayName,
              liveModel: rt.config.liveModel,
              role: rt.config.role,
              warehouse: rt.config.warehouse,
              schema: d.schema,
              briefView: d.briefView,
              semanticView: d.semanticView,
              agent: `${rt.config.agentDatabase}.${rt.config.agentSchema}.${rt.config.agentName}`,
              noteModel: rt.config.noteModel,
            },
          });
        }
        case "POST /api/session": {
          limited(req, res, sessionLimit, `voice sessions (limit ${SESSIONS_PER_MIN} a minute)`);
          const body = await readJson(req);
          const sdp = body.sdp;
          if (typeof sdp !== "string" || !sdp.startsWith("v=0")) throw new HttpError(400, "Body needs an SDP offer in `sdp`.");
          const rt = runtimeFor(svc, body.domain);
          const traceSession = str(body.sessionId ?? "", "sessionId", 128, false);
          return await withTrace(userKey(req), traceSession, rt.domain.id, "session", async () => {
            touchActivity(config, svc.auth, (msg, fields) => log("info", msg, fields));
            mark("router", "POST /api/session", { offerBytes: sdp.length });
            // No briefing in the voice session: every figure Snowy says comes from a Snowflake lookup this turn.
            const brief = undefined as string | undefined;
            const session = await traced(
              "gateway",
              "AI Gateway: create live session",
              { gateway: rt.config.aiGatewayName, model: rt.config.liveModel, api: `/api/v2/aigateways/${rt.config.aiGatewayName}/v1/live/sessions`, briefChars: brief?.length ?? 0 },
              () => createLiveSession(rt.config, sdp, svc.auth(), fetch, brief, rt.domain.id),
              (s) => ({ liveSession: s.sessionId.slice(0, 12) + "…" }),
            );
            mark("model", "SDP answer returned: browser connects to the model directly", { model: rt.config.liveModel });
            log("info", "Live session created", { sessionId: session.sessionId, domain: rt.domain.id, ms: Date.now() - started, briefChars: brief?.length ?? 0 });
            return sendJson(res, 201, { sessionId: session.sessionId, sdp: session.answerSdp, briefed: Boolean(brief), gateway: rt.config.aiGatewayName, model: rt.config.liveModel });
          });
        }
        case "POST /api/delegate":
          limited(req, res, lookupLimit, `lookups (limit ${LOOKUPS_PER_MIN} a minute)`);
          return await handleDelegate(svc, req, res);
        case "GET /api/fast": {
          // Chart commands need the session's screen: /api/ask and /api/delegate handle them.
          const q = stripWake(url.searchParams.get("q") ?? "");
          const rt = runtimeFor(svc, url.searchParams.get("domain"));
          // ROUTING=agent: no live SQL preview; the screen waits for the agent's answer.
          if (svc.config.agentOnly) return sendJson(res, 200, null);
          // "What should we worry about?": the storylines as tiles, the same tiles the composer builds.
          if (OVERVIEW.test(q.toLowerCase()) && !metricsNamed(q.toLowerCase(), rt.domain) && rt.metrics.ready) {
            const tiles = await storylineKpis(rt.metrics, "sm");
            if (tiles.length) return sendJson(res, 200, { canvas: finish(tiles, tiles.length === 4 ? "grid-2x2" : undefined) });
          }
          const isCommand = Boolean(parseChartCommand(q, defaultSpec(rt.domain), rt.domain));
          const fast = isCommand || isAuthoringRequest(q, isCommand, rt.domain) ? null : await rt.metrics.fast(q);
          if (!fast) return sendJson(res, 200, null);
          // Stateless preview of the canvas the delegation will return.
          const k = await kpiBlock(rt.metrics, fast.intent.metric, fast.intent.facility, fast.intent.unit);
          const chart = { ...seriesBlock(fast.chart, rt.domain), id: "c-main" };
          return sendJson(res, 200, { ...fast, canvas: { layout: "hero", blocks: k ? [k, chart] : [chart] } });
        }
        case "GET /api/chart": {
          const rt = runtimeFor(svc, url.searchParams.get("domain"));
          const METRICS = rt.domain.METRICS;
          const metric = url.searchParams.get("metric") || rt.domain.defaultMetric;
          if (!METRICS[metric]) throw new HttpError(400, `Unknown metric. One of: ${Object.keys(METRICS).join(", ")}.`);
          // The opening chart (no metric given) uses the domain's headline scope.
          const opening = !url.searchParams.get("metric");
          const facility = url.searchParams.get("facility") || (opening ? rt.domain.defaultFacility : null);
          const unit = url.searchParams.get("unit") || (opening ? rt.domain.defaultUnit : null);
          return sendJson(res, 200, await rt.metrics.chart(metric, facility, unit));
        }
        case "POST /api/ask":
          limited(req, res, lookupLimit, `lookups (limit ${LOOKUPS_PER_MIN} a minute)`);
          return await handleAsk(svc, req, res);
        case "POST /api/action": {
          limited(req, res, lookupLimit, `lookups (limit ${LOOKUPS_PER_MIN} a minute)`);
          const body = await readJson(req);
          const sid = str(body.sessionId, "sessionId", 128);
          const d = runtimeFor(svc, body.domain).domain;
          const action = await withTrace(userKey(req), sid, d.id, "action", () =>
            traced("roomdb", "Create action item", { procedure: `${d.schema}.CREATE_ACTION_ITEM` }, () => room.createAction(sid, str(body.utterance, "utterance", 2000), d), (a) => ({ actionId: a.actionId })));
          log("info", "Action item created", { actionId: action.actionId, ms: Date.now() - started });
          return sendJson(res, 201, action);
        }
        case "GET /api/actions":
          return sendJson(res, 200, room.actionsFor(url.searchParams.get("sessionId") ?? ""));
        case "POST /api/wrapup": {
          limited(req, res, lookupLimit, `lookups (limit ${LOOKUPS_PER_MIN} a minute)`);
          const body = await readJson(req);
          const sid = str(body.sessionId, "sessionId", 128);
          const d = runtimeFor(svc, body.domain).domain;
          return sendJson(res, 200, await withTrace(userKey(req), sid, d.id, "wrapup", () => traced("roomdb", "Wrap up the meeting", { schema: d.schema }, () => room.wrapUp(sid, d))));
        }
        case "GET /api/trace":
          return sendJson(res, 200, tracesFor(userKey(req), str(url.searchParams.get("sessionId") ?? "", "sessionId", 128)));
        case "GET /api/trace/stream":
          return handleTraceStream(req, res, str(url.searchParams.get("sessionId") ?? "", "sessionId", 128));
        case "POST /api/transcript": {
          const body = await readJson(req);
          const speaker = speakerOf(body.speaker);
          await room.addTurn(str(body.sessionId, "sessionId", 128), speaker, str(body.text, "text", 8000), runtimeFor(svc, body.domain).domain);
          return sendJson(res, 201, { ok: true });
        }
        case "POST /api/diag": {
          const body = await readJson(req);
          const sid = str(body.sessionId, "sessionId", 128);
          const now = Date.now();
          if (now - (diagLast.get(sid) ?? 0) < 1000) return sendJson(res, 202, { ok: false, limited: true });
          diagLast.set(sid, now);
          if (diagLast.size > 2000) diagLast.clear();
          const kind = String(body.kind ?? "").slice(0, 32);
          let data = JSON.stringify(body.data ?? {});
          if (data.length > 2000) data = `${data.slice(0, 2000)}…`;
          log("info", "Client diag", { sessionId: sid, kind, data });
          return sendJson(res, 202, { ok: true });
        }
        case "POST /api/reset": {
          const body = await readJson(req);
          const all = body.all === true;
          const sessionId = str(body.sessionId, "sessionId", 128);
          await room.reset(sessionId, all);
          if (all) {
            chartSpecs.clear();
            customCharts.clear();
            resetCanvas(null);
            threads.clear();
          } else {
            chartSpecs.delete(sessionId);
            customCharts.delete(sessionId);
            vegaQuestions.delete(sessionId);
            resetCanvas(sessionId);
            for (const id of DOMAIN_IDS) threads.delete(`${id}:${sessionId}`);
          }
          log("info", "Demo reset", { sessionId, domain: domainOf(body.domain), all });
          return sendJson(res, 200, { ok: true, all });
        }
        case "GET /api/doc/page": {
          const png = await pageImage(svc.config, svc.auth, url.searchParams.get("doc") ?? "", Number(url.searchParams.get("page")));
          if (!png) throw new HttpError(404, "Page not found.");
          res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "private, max-age=3600" });
          return void res.end(png);
        }
        case "POST /api/refresh-data": {
          if (!svc.config.dataRefresh) return sendJson(res, 403, { state: "off", message: "Data refresh is turned off for this deployment." });
          const body = await readJson(req);
          const date = typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : new Date().toISOString().slice(0, 10);
          if (refreshJob.state === "running") return sendJson(res, 202, { ...refreshJob });
          const startedAt = Date.now();
          refreshJob = { state: "running", startedAt, target: date };
          log("info", "Data refresh started", { target: date, from: clock.today });
          void (async () => {
            try {
              const result = await refreshData(svc.config, svc.auth, date);
              chartSpecs.clear();
              customCharts.clear();
              vegaQuestions.clear();
              resetCanvas(null);
              threads.clear();
              for (const id of DOMAIN_IDS) {
                svc.domains[id].briefs.reset();
                await svc.domains[id].metrics.load().catch((e) => log("warn", "Metric reload after refresh failed", { domain: id, error: errorText(e).slice(0, 200) }));
                svc.domains[id].briefs.get(svc.auth()).catch(() => undefined);
              }
              refreshJob = { state: "done", startedAt, finishedAt: Date.now(), target: date, result, today: clock.today };
              log("info", "Data refresh finished", { ...result, today: clock.today, ms: Date.now() - startedAt });
            } catch (error) {
              refreshJob = { state: "error", startedAt, finishedAt: Date.now(), target: date, message: errorText(error).slice(0, 300) };
              log("error", "Data refresh failed", { target: date, error: refreshJob.message });
            }
          })();
          return sendJson(res, 202, { ...refreshJob });
        }
        case "GET /api/refresh-status": {
          return sendJson(res, 200, { ...refreshJob, today: clock.today, refreshedAt: clock.refreshedAt, shiftDays: clock.shiftDays });
        }
        case "POST /api/reload": {
          const body = await readJson(req);
          const rt = runtimeFor(svc, body.domain);
          await rt.metrics.load();
          return sendJson(res, 200, { domain: rt.domain.id, live: rt.metrics.ready, catalog: rt.metrics.catalog, metrics: Object.keys(rt.domain.METRICS).length, ms: rt.metrics.loadMs });
        }
        default:
          if (req.method === "GET" && !url.pathname.startsWith("/api/")) return serveStatic(res, url.pathname);
          throw new HttpError(404, "Not found.");
      }
    } catch (error) {
      const status = error instanceof HttpError ? error.status : error instanceof LiveSessionError ? error.status : 502;
      log(status >= 500 ? "error" : "warn", "Request failed", { route, status, error: errorText(error).slice(0, 500) });
      if (res.headersSent) return void res.end();
      // Upstream bodies stay in the log; the browser gets a short message.
      sendJson(res, status, { error: error instanceof HttpError ? error.message : `${route} failed (${status}). Details are in the server log.` });
    } finally {
      if (url.pathname.startsWith("/api/") && route !== "POST /api/delegate" && route !== "GET /api/trace/stream") log("info", "Request", { route, ms: Date.now() - started });
    }
  });
}

/**
 * Load one domain's metric registry (METRIC_CATALOG or domains.ts) and probe
 * METRIC_DAILY, retrying until it works: the server answers from the agent
 * meanwhile. No metric rows are preloaded; answers query live. Domains load
 * independently, so a missing payer schema never affects the provider room.
 */
function loadMetrics(svc: Services, rt: DomainRuntime): void {
  rt.metrics
    .load()
    .then(() => log("info", "Live metrics ready", { domain: rt.domain.id, source: rt.metrics.source, catalog: rt.metrics.catalog, metrics: Object.keys(rt.domain.METRICS).length, ms: rt.metrics.loadMs }))
    .catch((error) => {
      rt.metrics.error = errorText(error).slice(0, 500);
      log("error", "Live metrics probe failed; domain unavailable, retrying", { domain: rt.domain.id, error: rt.metrics.error });
      setTimeout(() => loadMetrics(svc, rt), METRIC_RETRY_MS).unref();
    });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadDotEnv();
  const config = loadConfig();
  const auth = authHeadersFor(config);
  const runtime = (domain: Domain): DomainRuntime => {
    const dconfig = configFor(config, domain);
    return {
      domain,
      config: dconfig,
      metrics: new LiveMetrics(config, domain, auth, log),
      briefs: new BriefCache(dconfig, (message) => log("warn", "Briefing unavailable", { domain: domain.id, error: message })),
    };
  };
  const svc: Services = {
    config,
    auth,
    room: new Room(config, auth, log),
    domains: { provider: runtime(DOMAINS.provider), payer: runtime(DOMAINS.payer) },
  };
  loadClock(config, auth)
    .then((found) => log("info", found ? "Demo clock loaded" : "No demo clock row; using the built-in date", { today: clock.today, shiftDays: clock.shiftDays }))
    .catch((error) => log("warn", "Demo clock unavailable; using the built-in date", { error: errorText(error).slice(0, 200) }));
  for (const id of DOMAIN_IDS) {
    loadMetrics(svc, svc.domains[id]);
    // Pre-warm the briefing so the first session create doesn't wait on it.
    svc.domains[id].briefs.get(auth()).catch(() => undefined);
  }
  createServer(svc).listen(config.port, config.host, () => {
    log("info", "Snowy exec room listening", { url: `http://${config.host}:${config.port}`, auth: config.authMode, snowflake: config.snowflakeUrl });
  });
}
