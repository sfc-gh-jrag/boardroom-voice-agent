import type { Config } from "./config.js";
import { errorText } from "./errors.js";
import { PROVIDER, metricsIn, type Domain } from "./domains.js";
import { addDays } from "./metrics.js";
import { complete, extractJson, querySql, type AuthFn, type Column } from "./snowflake.js";
import { span } from "./trace.js";
import { CANVAS_ASK } from "./agentCanvas.js";
import type { AgentRunResult, AgentSqlResult } from "./agent.js";
import { clock } from "./demoClock.js";

/** Run the domain agent on the session thread with one user message. */
export type AskAgent = (text: string) => Promise<AgentRunResult>;

/**
 * Chart authoring: "plot ED arrivals by hour of day for West", "pie of agency
 * spend by unit". The domain's Cortex Agent, on the session thread, writes and
 * runs the SQL over its semantic view (system_execute_sql); we take that result
 * set, and Haiku picks the chart spec. The agent's answer is the spoken sentence.
 */

export const CUSTOM_TYPES = ["line", "bar", "stacked_bar", "scatter", "pie", "heatmap", "table"] as const;
export type CustomType = (typeof CUSTOM_TYPES)[number];
export type Unit = "usd" | "pct" | "hours" | "count" | "number";
export type CustomSpec = {
  type: CustomType;
  title: string;
  /** Category, date or numeric column on the x axis (pie: slice label). */
  x: string;
  /** Numeric column (heatmap: the second category column). */
  y: string;
  /** Column that splits the data into series (line, bar, stacked_bar, scatter). */
  series?: string;
  /** Heatmap cell value. */
  value?: string;
  xLabel: string;
  yLabel: string;
  sort?: "x" | "y_desc" | "y_asc" | "none";
  unit: Unit;
  /** Value labels on the chart. */
  labels?: boolean;
  labelMode?: "all" | "last" | "max";
  /** Legend: true forces it on, false hides it. */
  legend?: boolean;
};
export type Cell = string | number | null;
export type CustomChart = { kind: "custom"; spec: CustomSpec; columns: Column[]; rows: Cell[][] };
export type Timings = Record<string, number>;
export type Authored = { text: string; chart: CustomChart | null; timings: Timings; sql?: string; error?: string };

const MAX_ROWS = 500;
const SAMPLE_ROWS = 50;
export const FALLBACK_TEXT = "I couldn't build that chart; try rephrasing.";

// ---------- routing ----------

/** Chart types our SVG renderer lacks: the agent draws these with Data to Chart. */
export const SPECIAL = /\b(histograms?|box ?(and whisker )?plots?|boxplots?|sankey|area charts?|stacked area|combo( charts?)?|waterfall|funnel|choropleth|on a map|map (of|by|chart))\b|\bagent'?s chart\b/i;
const TYPE_WORD = /\b(scatter( ?plot)?|pie|donut|doughnut|heat ?map|histogram|stacked|table)\b/;
const VERB = /\b(plot|chart|graph|visuali[sz]e|draw)\b/;
const SHOW = /\b(show|give|pull up|display|put up|break ?down)\b/;
const NOT_CHART = /\bwhy\b|\bexplain\b|\bcause|\brecommend|\bshould\b|\bassign\b|\baction item|\bwrap( |-)?up\b/;

export const metricsNamed = (q: string, domain: Domain = PROVIDER) => metricsIn(domain.METRICS, q).length;

/** A request for a chart that chart.ts cannot build from METRIC_DAILY (live SQL). */
export function isAuthoringRequest(question: string, chartCommandHandles: boolean, domain: Domain = PROVIDER): boolean {
  const q = ` ${question.toLowerCase()} `;
  if (NOT_CHART.test(q)) return false;
  if (SPECIAL.test(q)) return true;
  const newShape = TYPE_WORD.test(q) || domain.newShape.test(q) || (/\b(vs\.?|versus|against)\b/.test(q) && metricsNamed(q, domain) >= 2);
  if (!(TYPE_WORD.test(q) || VERB.test(q) || (SHOW.test(q) && newShape))) return false;
  return newShape || !chartCommandHandles;
}

const RETYPE: [RegExp, CustomType][] = [
  [/\bstacked\b/, "stacked_bar"],
  [/\bbars?\b|\bcolumns?\b/, "bar"],
  [/\blines?\b/, "line"],
  [/\btable\b/, "table"],
  [/\bpie\b|\bdonut\b|\bdoughnut\b/, "pie"],
  [/\bscatter\b/, "scatter"],
  [/\bheat ?map\b/, "heatmap"],
];

/** "Make it a bar chart" on a custom chart: same data, new type. Null if not a retype. */
export function retypeCustom(question: string, chart: CustomChart, domain: Domain = PROVIDER): { text: string; chart: CustomChart } | null {
  const q = ` ${question.toLowerCase()} `;
  if (!/\b(make|turn|switch|change|show|convert|redo|flip)\b.*\b(it|that|this|chart)\b.*\b(as|into|to|a|an)\b|^\s*make (it|that|this) |\b(as|into|to) an? \w+/.test(q)) return null;
  if (/\b(legends?|labels?|colou?rs?|font|axis|axes)\b/.test(q)) return null;
  if (metricsNamed(q, domain) || domain.newShape.test(q)) return null;
  const hit = RETYPE.find(([re]) => re.test(q));
  if (!hit) return null;
  const spec = fitSpec({ ...chart.spec, type: hit[1] }, chart.columns, chart.rows, "", domain);
  const text = chart.spec.type === hit[1] ? `Nothing changed: ${spec.title} is already a ${label(spec.type)}. I can add value labels or a legend, or show it another way.`
    : spec.type === hit[1] ? `On screen: ${spec.title}, now as a ${label(spec.type)}.`
    : hit[1] === "stacked_bar" && spec.type === "bar" && nonAdditive(spec.y, spec.unit, chart.rows, chart.columns.findIndex((c) => c.name === spec.y), domain) ? `On screen: ${spec.title}, shown side by side since rates don't add up.`
    : `That data doesn't fit a ${label(hit[1])}, so it's shown as a ${label(spec.type)}.`;
  return { text, chart: { ...chart, spec } };
}

const label = (t: CustomType) => (t === "stacked_bar" ? "stacked bar chart" : t === "table" ? "table" : `${t} chart`);

// ---------- column helpers ----------

const isNum = (c: Column) => c.type === "fixed" || c.type === "real";
const isDate = (c: Column) => c.type === "date" || c.type.startsWith("timestamp");

export function toCells(columns: Column[], rows: (string | null)[][]): Cell[][] {
  return rows.map((r) => r.map((v, i) => {
    if (v === null) return null;
    const c = columns[i];
    if (isNum(c)) return Number(v);
    if (c?.type === "date" && /^-?\d+$/.test(v)) return new Date(Number(v) * 86_400_000).toISOString().slice(0, 10);
    if (c?.type.startsWith("timestamp") && /^-?\d+(\.\d+)?/.test(v)) return new Date(Number(v.split(" ")[0]) * 1000).toISOString().slice(0, 16).replace("T", " ");
    return v;
  }));
}

function guessUnit(name: string, question: string): Unit {
  const s = `${name} ${question}`.toLowerCase();
  if (/usd|spend|cost|dollar|\$/.test(name.toLowerCase()) || (/spend|cost/.test(s) && !/pct|count/.test(name.toLowerCase()))) return "usd";
  if (/pct|percent|rate|occupancy/.test(name.toLowerCase())) return "pct";
  if (/(boarding|los)_?hours|_hours$|^hours/.test(name.toLowerCase())) return "hours";
  if (/count|visits|arrivals|cases|events|falls|discharges/.test(name.toLowerCase())) return "count";
  return "number";
}

/** Rates, percents and averages don't add up, so they are never stacked or totalled. */
export function nonAdditive(name: string, unit: Unit, rows: Cell[][], index: number, domain: Domain = PROVIDER): boolean {
  const n = name.toLowerCase();
  if (/pct|rate|ratio|avg|average|percent|mean|per_?1000|pmpm|share/.test(n)) return true;
  const metric = Object.entries(domain.METRICS).find(([k]) => n.includes(k.toLowerCase().replace(/_(pct|usd|hours)$/, "")));
  if (metric && ["pct", "per1000", "usd_unit"].includes(metric[1].kind)) return true;
  if (unit === "pct") return rows.every((r) => r[index] === null || Math.abs(Number(r[index])) <= 100);
  return false;
}

const pretty = (name: string) => name.toLowerCase().replace(/_/g, " ").replace(/\b\w/g, (m) => m.toUpperCase());

/** Make a spec valid for these columns: unknown columns, wrong types and impossible types fall back. */
export function fitSpec(raw: Partial<CustomSpec>, columns: Column[], rows: Cell[][], question = "", domain: Domain = PROVIDER): CustomSpec {
  const names = columns.map((c) => c.name);
  const find = (n?: string) => (n ? names.find((x) => x.toLowerCase() === String(n).toLowerCase()) : undefined);
  const col = (n?: string) => columns.find((c) => c.name === n);
  const nums = columns.filter(isNum);
  const cats = columns.filter((c) => !isNum(c));
  const dates = columns.filter(isDate);
  let type: CustomType = CUSTOM_TYPES.includes(raw.type as CustomType) ? (raw.type as CustomType) : "table";
  let x = find(raw.x);
  let y = find(raw.y);
  let series = find(raw.series);
  let value = find(raw.value);

  const ok = (): boolean => {
    if (type === "table") return true;
    if (!x || !y || x === y) return false;
    if (type === "heatmap") return Boolean(value && isNum(col(value)!) && value !== x && value !== y);
    if (!isNum(col(y)!)) return false;
    if (type === "scatter") return isNum(col(x)!);
    if (type === "pie") return !isNum(col(x)!) || rows.length <= 24;
    return true;
  };
  if (!ok()) {
    // Heuristics: date -> line, 1 category + 1 number -> bar, 2 numbers -> scatter, else table.
    series = undefined;
    value = undefined;
    const numNoX = (except: string[]) => nums.find((c) => !except.includes(c.name))?.name;
    if (type === "heatmap" && cats.length >= 2 && nums.length) {
      x = cats[0].name; y = cats[1].name; value = nums[0].name;
    } else if (type === "scatter" && nums.length >= 2) {
      x = nums[0].name; y = nums[1].name; series = cats[0]?.name;
    } else if (dates.length && nums.length) {
      type = type === "bar" || type === "stacked_bar" ? type : "line";
      x = dates[0].name; y = numNoX([x]); series = cats.find((c) => c.name !== x)?.name;
    } else if (cats.length && nums.length) {
      type = type === "pie" || type === "stacked_bar" || type === "line" ? type : "bar";
      x = cats[0].name; y = nums[0].name;
      if (type === "stacked_bar" || cats.length > 1) series = cats[1]?.name;
      if (type === "pie") series = undefined;
    } else if (nums.length >= 2) {
      type = type === "line" || type === "bar" ? type : "scatter";
      x = nums[0].name; y = nums[1].name;
    } else type = "table";
  }
  if (type === "stacked_bar" && !series) type = "bar";
  if (series && (series === x || series === y || series === value)) series = undefined;
  if (type === "table") { x = x ?? names[0]; y = y ?? names[1] ?? names[0]; }
  const unit: Unit = ["usd", "pct", "hours", "count", "number"].includes(String(raw.unit)) ? (raw.unit as Unit) : guessUnit(value ?? y ?? "", question);
  // Stacking rates would add them up: show the series side by side instead.
  if (type === "stacked_bar" && y && nonAdditive(y, unit, rows, names.indexOf(y), domain)) type = "bar";
  const labels = raw.labels === true || /\bwith (data |the )?(labels|values|numbers)\b|\blabell?ed\b/.test(question.toLowerCase());
  return {
    type,
    title: String(raw.title || question || "Custom chart").slice(0, 120),
    x: x!,
    y: y!,
    ...(series ? { series } : {}),
    ...(value ? { value } : {}),
    xLabel: String(raw.xLabel || pretty(x!)).slice(0, 60),
    yLabel: String(raw.yLabel || pretty(type === "heatmap" ? y! : y!)).slice(0, 60),
    sort: ["x", "y_desc", "y_asc", "none"].includes(String(raw.sort)) ? raw.sort : type === "pie" ? "y_desc" : "none",
    unit,
    ...(labels ? { labels: true, labelMode: raw.labelMode === "last" || raw.labelMode === "max" ? raw.labelMode : "all" } : {}),
  };
}

/** The chart type the speaker asked for, if any. */
function requestedType(q: string): CustomType | null {
  const s = q.toLowerCase();
  if (/\bstacked\b/.test(s)) return "stacked_bar";
  if (/\bheat ?map\b/.test(s)) return "heatmap";
  if (/\bscatter\b/.test(s)) return "scatter";
  if (/\bpie\b|\bdonut\b|\bdoughnut\b/.test(s)) return "pie";
  if (/\btable\b/.test(s)) return "table";
  if (/\bhistogram\b|\bbars?\b|\bcolumns?\b/.test(s)) return "bar";
  if (/\bline\b|\btrend\b/.test(s)) return "line";
  return null;
}

// ---------- SQL guard ----------

/** One read-only SELECT / WITH statement, or throw. Returns it without a trailing semicolon. */
export function guardSql(sql: string): string {
  const s = sql.trim().replace(/;\s*$/, "").trim();
  const bare = s.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  if (!/^\s*(select|with)\b/i.test(bare)) throw new Error("Agent SQL is not a SELECT.");
  if (bare.includes(";")) throw new Error("Agent SQL has more than one statement.");
  if (/\b(insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|call|put|copy|execute|use)\b/i.test(bare.replace(/"[^"]*"/g, '""'))) {
    throw new Error("Agent SQL is not read-only.");
  }
  return s;
}

// ---------- agent SQL ----------

const AGENT_ASK =
  "Answer with one short spoken sentence with the key numbers (no markdown, no tables). " +
  "Return the data needed for this chart by querying it with one SQL query that returns the grouped columns the chart needs; " +
  "do not create a chart yourself.";
const AGENT_ASK_SPECIAL =
  "Answer with one to three short spoken sentences with the key numbers (no markdown, no tables). " +
  "Query the data with one SQL query, then build the requested chart type with data_to_chart from that result.";

/** The agent's answer text, when it reads as one spoken sentence. */
function spokenSentence(text: string): string | null {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t || t.length > 320 || /[|#*`]|\n/.test(text.trim()) || /\bSELECT\b|```/i.test(t)) return null;
  if (/\b(can't|cannot|unable|don't have|no data)\b/i.test(t)) return null;
  return t;
}

/** The agent's reason for not querying ("there's no South campus"), if it is speakable. */
function forRoom(text: string): string | null {
  const t = text.replace(/\s+/g, " ").trim();
  return t && t.length <= 320 && !/[|#*`]/.test(t) ? t : null;
}

// ---------- spec from Haiku ----------

const SPEC_SYSTEM = (domain: Domain) => `You design one chart for ${domain.id === "provider" ? "a hospital executive meeting" : "a health plan executive QBR"} from a query result. Reply with strict JSON only, no prose:
{"type": "line|bar|stacked_bar|scatter|pie|heatmap|table", "title": "short title", "x": "COLUMN", "y": "COLUMN", "series": "COLUMN or null", "value": "COLUMN or null", "xLabel": "axis label", "yLabel": "axis label", "sort": "x|y_desc|y_asc|none", "unit": "usd|pct|hours|count|number", "labels": false, "sentence": "..."}
Rules:
- Use exact column names from the result. Honor the chart type the speaker asked for when the data allows.
- line: x is a date or ordered number (e.g. hour), y numeric, optional series column for multiple lines.
- bar: x category, y numeric, optional series (grouped). stacked_bar: x category, y numeric, series required.
- scatter: x and y both numeric, optional series column for color. pie: x category, y numeric. heatmap: x and y are category columns, value is the numeric cell column. table: x and y are any two columns.
- labels: true only when the speaker asks for labels, values or numbers on the chart ("with labels", "show the values"); else false.
- Never stack rates, percents or averages (they don't add up): use bar with a series instead.
- unit describes y (heatmap: value): usd for dollars, pct for percents (0-100), hours, count, else number.
- If the request contains "change:", the change overrides the original period or grouping; describe the changed chart.
- sentence: ONE spoken sentence with the key insight and real numbers from the data (round: whole hours and percents, dollars in thousands like "about 79 thousand dollars"). Name ${domain.id === "provider" ? "campuses, units" : "regions, lines of business"} and categories exactly as they appear in the data (never expand abbreviations). Only state numbers that appear in or follow directly from the data. No markdown, no column names, no SQL.`;

function sampleFor(columns: Column[], rows: Cell[][]): string {
  const head = rows.slice(0, SAMPLE_ROWS);
  // Precomputed facts so the sentence's highs and lows are right.
  let extra = "";
  columns.forEach((c, n) => {
    if (!isNum(c)) return;
    const sorted = [...rows].filter((r) => r[n] !== null).sort((a, b) => Number(b[n]) - Number(a[n]));
    if (!sorted.length) return;
    const sum = sorted.reduce((a, r) => a + Number(r[n]), 0);
    extra +=
      `\n${c.name}: sum ${sum.toFixed(2)}; highest rows ${JSON.stringify(sorted.slice(0, 3))}; lowest rows ${JSON.stringify(sorted.slice(-3))}`;
  });
  return `Columns: ${columns.map((c) => `${c.name} (${c.type})`).join(", ")}\nRows: ${rows.length}\nSample rows (first ${head.length}): ${JSON.stringify(head)}${extra}`;
}

/** Fallback sentence when Haiku fails: the largest y. */
function plainSentence(spec: CustomSpec, columns: Column[], rows: Cell[][]): string {
  const xi = columns.findIndex((c) => c.name === spec.x);
  const yi = columns.findIndex((c) => c.name === (spec.value ?? spec.y));
  if (xi < 0 || yi < 0 || !isNum(columns[yi]) || !rows.length) return `On screen: ${spec.title}.`;
  const top = rows.reduce((a, b) => (Number(b[yi]) > Number(a[yi]) ? b : a));
  return `On screen: ${spec.title}; the highest is ${top[xi]} at ${Math.round(Number(top[yi]) * 10) / 10}.`;
}

// ---------- the pipeline ----------

export async function authorChart(
  config: Config,
  auth: AuthFn,
  question: string,
  screen: string,
  log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void,
  domain: Domain,
  ask: AskAgent,
): Promise<Authored> {
  const timings: Timings = {};
  const t0 = performance.now();
  let mark = t0;
  const lap = (stage: string) => {
    const now = performance.now();
    timings[stage] = Math.round(now - mark);
    mark = now;
  };
  let sql: string | undefined;
  try {
    const context =
      `Today is ${clock.today} (${new Date(`${clock.today}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })}). This week means ${addDays(clock.today, -6)} through ${clock.today}; last week means ${addDays(clock.today, -13)} through ${addDays(clock.today, -7)}. ` +
      (domain.quarters
        ? `This quarter (QTD) means ${domain.quarters.qtd.from} through ${domain.quarters.qtd.to}; last quarter means ${domain.quarters.last.from} through ${domain.quarters.last.to}. ` +
          `Unless a period is named, use the last ${domain.windowMax} days (${addDays(clock.today, -(domain.windowMax - 1))} through ${clock.today}). Return the grouped columns the chart needs, ordered sensibly.`
        : `Unless a period is named, use the last 90 days (${addDays(clock.today, -89)} through ${clock.today}). Return the grouped columns the chart needs, ordered sensibly.`) +
      (domain.authorHint ? ` ${domain.authorHint}` : "") +
      (screen ? ` The room screen currently shows: ${screen}.` : "");
    const run = await ask(`Chart request: ${question}\n\n(${context})\n\n${SPECIAL.test(question) ? AGENT_ASK_SPECIAL : AGENT_ASK}\n\n${CANVAS_ASK}`);
    lap("agentMs");
    // The last successful system_execute_sql is the chart's data.
    const hit: AgentSqlResult | undefined = [...run.sqlResults].reverse().find((r) => r.ok && r.columns.length);
    const step = span("warehouse", "SQL from agent (system_execute_sql)", { queryId: hit?.queryId, tools: run.toolTypes.join(", ") || "none" });
    if (!hit?.sql) {
      const failed = run.sqlResults.find((r) => !r.ok)?.error;
      step.end("error", { error: failed ?? "agent ran no SQL" });
      throw Object.assign(new Error(`Agent returned no SQL result${failed ? `: ${failed}` : ""}. Agent said: ${run.text.slice(0, 200)}`), { spoken: forRoom(run.text) });
    }
    sql = guardSql(hit.sql.replace(/\/\*[\s\S]*?\*\/\s*;?\s*$/, ""));
    let columns = hit.columns;
    let rawRows = hit.rows;
    let rerun = false;
    // Truncated in the stream (or capped by us): run it again as the room role.
    if (hit.numRows > hit.rows.length || hit.rows.length > MAX_ROWS) {
      const again = await querySql(config, auth, `SELECT * FROM (\n${sql}\n) LIMIT ${MAX_ROWS}`, undefined, 30);
      columns = again.columns;
      rawRows = again.rows;
      rerun = true;
    }
    step.end("ok", { queryId: hit.queryId, rows: rawRows.length, producedRows: hit.numRows, rerun, sql: sql.replace(/\s+/g, " ").slice(0, 400) });
    lap("sqlMs");
    const rows = toCells(columns, rawRows.slice(0, MAX_ROWS));
    if (!rows.length) {
      timings.totalMs = Math.round(performance.now() - t0);
      return { text: "That query came back empty, so there's nothing to chart; try a different period or campus.", chart: null, timings, sql };
    }

    // Data to Chart drew it: the agent's chart and canvas are used, no spec model.
    if (SPECIAL.test(question) && run.chartResults.length) {
      timings.totalMs = Math.round(performance.now() - t0);
      return { text: run.text.replace(/\s+/g, " ").trim() || plainSentence(fitSpec({}, columns, rows, question, domain), columns, rows), chart: null, timings, sql };
    }
    let raw: any = {};
    const specStep = span("llm", "Chart spec (AI_COMPLETE)", { model: "haiku", rows: rows.length });
    try {
      const reply = await complete(config, auth, SPEC_SYSTEM(domain), `Speaker asked: "${question}"\n${sampleFor(columns, rows)}`, 600);
      raw = extractJson(reply);
    } catch (error) {
      log("warn", "Chart spec model failed; using heuristics", { error: errorText(error).slice(0, 300) });
    }
    lap("specMs");
    // Labels only when the speaker asks; "add labels" turns them on later.
    if (!/\blabel|\bvalues?\b|\bnumbers\b/i.test(question)) raw.labels = false;
    const wanted = requestedType(question);
    let spec = fitSpec(raw, columns, rows, question, domain);
    if (wanted && spec.type !== wanted) {
      const forced = fitSpec({ ...raw, type: wanted }, columns, rows, question, domain);
      if (forced.type === wanted || (wanted === "stacked_bar" && forced.type === "bar" && forced.series)) spec = forced;
    }
    specStep.end("ok", { type: spec.type, x: spec.x, y: spec.y, series: spec.series });
    const agentSaid = spokenSentence(run.text);
    let sentence = agentSaid ?? (typeof raw.sentence === "string" && raw.sentence.trim() ? raw.sentence.trim() : plainSentence(spec, columns, rows));
    const yAt = columns.findIndex((c) => c.name === spec.y);
    if (wanted === "stacked_bar" && spec.type === "bar" && nonAdditive(spec.y, spec.unit, rows, yAt, domain)) sentence = `${sentence.replace(/[.!]?$/, ".")} The ${spec.series ? "series are" : "bars are"} shown side by side since rates don't add up.`;
    timings.totalMs = Math.round(performance.now() - t0);
    return { text: sentence, chart: { kind: "custom", spec, columns, rows }, timings, sql };
  } catch (error) {
    lap("failedMs");
    timings.totalMs = Math.round(performance.now() - t0);
    return { text: (error as { spoken?: string | null }).spoken || FALLBACK_TEXT, chart: null, timings, sql, error: errorText(error).slice(0, 500) };
  }
}

/** One line for the agent's "on screen" context. */
export function describeCustom(chart: CustomChart): string {
  const s = chart.spec;
  return `custom ${label(s.type)} "${s.title}" (x ${s.x}, y ${s.y}${s.series ? `, series ${s.series}` : ""}${s.value ? `, value ${s.value}` : ""}; ${chart.rows.length} rows)`;
}
