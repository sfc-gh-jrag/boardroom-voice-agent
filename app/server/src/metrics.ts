import { AsyncLocalStorage } from "node:async_hooks";
import type { Config } from "./config.js";
import { PROVIDER, metricsIn, type Domain, type MetricInfo, type MetricKind } from "./domains.js";
import { errorText } from "./errors.js";
import { querySql, type AuthFn, type Binding, type Rows } from "./snowflake.js";
import { mark } from "./trace.js";
import { clock } from "./demoClock.js";

/**
 * Live metrics: every simple answer and chart edit is a parameterized query
 * run at request time on the domain's semantic view (METRICS logical table),
 * falling back to METRIC_DAILY directly if the semantic view can't take it.
 * Aggregation and weekly buckets happen in SQL. The only in-process state is
 * the metric registry (METRIC_CATALOG merged over domains.ts) and a 2-second
 * de-duplication of identical in-flight queries. Anything else ("why",
 * new chart shapes) goes to the Cortex Agent.
 */

export type { MetricInfo } from "./domains.js";
export type Point = { date: string; value: number };
export type Series = { metric: string; label: string; facility: string | null; unit: string | null; points: Point[]; domain?: string };
export type FastAnswer = { text: string; chart: Series; intent: Intent; ms: number };
export type Window = "this_week" | "last_week" | "qtd" | "last_quarter";
export type Intent = { metric: string; facility: string | null; unit: string | null; window: Window };
export type Range = { from: string; to: string };
export type Group = "none" | "facility" | "unit";
/** Period aggregate from SQL: total, day count, latest day's value. */
export type Agg = { sum: number; n: number; last: number };
export type Summary = { periods: (Agg | null)[]; weeks: (Agg | null)[]; points: Point[] };
export type QueryLog = { queryId: string; ms: number; rows: number; via: "semantic_view" | "table" | "catalog"; shared?: boolean };

/** Provider constants, kept for callers that predate domains. */
export const FACILITIES = PROVIDER.FACILITIES;
export const UNITS = PROVIDER.UNITS;
export const METRICS = PROVIDER.METRICS;

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return isoDay(d);
}
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Trailing 7-day weeks, matching DAY_BRIEF and the agent ("this week" = today and the 6 days before). */
export function windows(today: string, max = 90) {
  const thisStart = addDays(today, -6);
  return {
    this_week: { from: thisStart, to: today },
    last_week: { from: addDays(thisStart, -7), to: addDays(thisStart, -1) },
    ninety: { from: addDays(today, -(max - 1)), to: today },
  };
}

/** A period's value: totals add, levels take the latest day, rates average. */
export function aggValue(info: MetricInfo, a: Agg | null): number | null {
  if (!a || !a.n) return null;
  if (info.additive) return a.sum;
  if (info.stock) return a.last;
  return a.sum / a.n;
}
/** Over a list of points (already rolled up per day). */
export function overTime(info: MetricInfo, pts: Point[]): number | null {
  if (!pts.length) return null;
  const sum = pts.reduce((s, p) => s + p.value, 0);
  return aggValue(info, { sum, n: pts.length, last: pts[pts.length - 1].value });
}

/** Keyword intent parse. Null unless exactly one metric is named and it is a "what", not a "why". */
export function parseIntent(question: string, domain: Domain = PROVIDER): Intent | null {
  const raw = ` ${question.toLowerCase().replace(/[’']/g, "'")} `;
  // Explanations and comparisons across metrics need the agent.
  if (/\bwhy\b|\bcause|\bdriv(er|ing)\b|\bcorrelat|\bcompare|\bversus\b|\bvs\.?\b|\bforecast|\bpredict/.test(raw)) return null;
  // A metric's own multi-word label ("GLP-1 utilizers") is not a detail ask.
  const phrases = Object.values(domain.METRICS).map((m) => m.label.toLowerCase()).filter((l) => /\s/.test(l)).map((l) => escapeRx(l).replace(/\s+/g, "[- ]?"));
  const own = phrases.length ? raw.replace(new RegExp(phrases.join("|"), "g"), " ") : raw;
  if (domain.detail?.test(own)) return null;
  const { unit, q } = domain.parseUnit(raw, "fast");
  const facility = domain.FACILITIES.find((f) => new RegExp(`\\b${f.toLowerCase()}\\b`).test(q)) ?? null;
  const metrics = metricsIn(domain.METRICS, q).map((x) => x.metric);
  if (metrics.length !== 1) return null;
  let window: Window = /\blast week\b|\bprior week\b|\bprevious week\b/.test(q) ? "last_week" : "this_week";
  if (domain.quarters) {
    if (/\b(last|prior|previous) quarter\b|\bq3\b/.test(q)) window = "last_quarter";
    else if (/\bthis quarter\b|\bqtd\b|\bquarter[- ]to[- ]date\b|\bq4\b|\bthe quarter\b/.test(q)) window = "qtd";
  }
  return { metric: metrics[0], facility, unit: unit ?? null, window };
}

// ---------- query log (per request) and in-flight de-duplication ----------

const queryLog = new AsyncLocalStorage<QueryLog[]>();
/** Run `fn` and collect every live metric query it ran (query id, ms, rows). */
export async function withQueryLog<T>(fn: () => Promise<T>): Promise<{ value: T; queries: QueryLog[] }> {
  const list: QueryLog[] = [];
  const value = await queryLog.run(list, fn);
  return { value, queries: list };
}

type Result = { rows: Rows; queryId: string; ms: number };
const DEDUPE_MS = 2000;
const inflight = new Map<string, Promise<Result>>();

/** Positional `?` bindings, in the order they appear in the statement. */
class Binds {
  private readonly values: string[] = [];
  p(value: string): string {
    this.values.push(value);
    return "?";
  }
  get bindings(): Record<string, Binding> {
    const out: Record<string, Binding> = {};
    this.values.forEach((value, i) => (out[String(i + 1)] = { type: "TEXT", value }));
    return out;
  }
  get key(): string {
    return JSON.stringify(this.values);
  }
}

// ---------- warehouse keepalive ----------

const KEEPALIVE_MS = 4 * 60_000;
/** A room counts as active this long after its last request. */
const ACTIVE_MS = 15 * 60_000;
let lastActive = 0;
let keepaliveTimer: NodeJS.Timeout | undefined;
/** Note room activity; while any room is active, keep VOICE_ROOM_WH from suspending. */
export function touchActivity(config: Config, auth: AuthFn, log: (msg: string, fields: Record<string, unknown>) => void): void {
  if (!config.warehouseKeepalive) return;
  lastActive = Date.now();
  if (keepaliveTimer) return;
  keepaliveTimer = setInterval(() => {
    if (Date.now() - lastActive > ACTIVE_MS) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = undefined;
      log("Warehouse keepalive stopped (no active room)", { warehouse: config.warehouse });
      return;
    }
    const started = Date.now();
    querySql(config, auth, "SELECT 1", undefined, 30)
      .then(() => log("Warehouse keepalive", { warehouse: config.warehouse, ms: Date.now() - started }))
      .catch((error) => log("Warehouse keepalive failed", { warehouse: config.warehouse, error: errorText(error).slice(0, 200) }));
  }, KEEPALIVE_MS);
  keepaliveTimer.unref();
}

// ---------- metric registry ----------

const CATALOG_KIND: Record<string, MetricKind> = { hours: "hours", pct: "pct", percent: "pct", usd: "usd", count: "count", per_1000: "per1000", per1000: "per1000", members: "members", usd_pmpm: "usd_unit", usd_unit: "usd_unit", score: "score", seconds: "seconds", sec: "seconds" };
const toBool = (v: unknown): boolean | null => (v === true || v === false ? v : v == null || v === "" ? null : /^(true|1)$/i.test(String(v)));
const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One METRIC_CATALOG row merged over the domains.ts definition (catalog wins for label, unit, kind, synonyms). */
export function mergeCatalogRow(base: MetricInfo | undefined, row: { label?: string; unit?: string; kind?: string; synonyms?: string[]; higherIsBetter?: boolean | null }, key: string): MetricInfo {
  const kindName = (row.kind ?? "").toLowerCase();
  // The catalog label is a phrase too, so "GLP-1 utilizers" resolves without a synonym.
  const syn = [...(row.synonyms ?? []), ...(row.label ? [row.label] : [])].map((s) => String(s).trim().toLowerCase()).filter((s) => s.length >= 2);
  const synRx = syn.length ? syn.map((s) => `\\b${escapeRx(s).replace(/\s+/g, "[- ]?")}\\b`).join("|") : "";
  // Existing keys keep their tuned phrases; synonyms add to them.
  const words = base ? (synRx ? new RegExp(`${base.words.source}|${synRx}`) : base.words) : new RegExp(synRx || `\\b${escapeRx(key.replace(/_/g, " "))}\\b`);
  const kind = CATALOG_KIND[(row.unit ?? "").toLowerCase()] ?? base?.kind ?? "num";
  return {
    label: row.label?.trim() || base?.label || key,
    kind,
    additive: kindName ? kindName === "additive" : (base?.additive ?? false),
    ...(kindName === "level" || (!kindName && base?.stock) ? { stock: true } : {}),
    words,
    // HIGHER_IS_BETTER wins; else domains.ts, else "up is bad" unless the label reads as a good-direction rate.
    higherIsWorse: typeof row.higherIsBetter === "boolean" ? !row.higherIsBetter : base?.higherIsWorse ?? !/closure|on[- ]time|before noon|adherence|satisfaction|completion|members/i.test(row.label ?? key),
    ...(base?.perDay ? { perDay: true } : {}),
    ...(synRx ? { catalogWords: new RegExp(synRx) } : {}),
  };
}

// ---------- the service ----------

export class LiveMetrics {
  /** True once the registry is loaded and METRIC_DAILY answered a probe. */
  ready = false;
  /** Last error from the registry load / probe. */
  error = "";
  loadMs = 0;
  catalog: "METRIC_CATALOG" | "domains.ts" = "domains.ts";
  /** False after the semantic view rejected a query: METRIC_DAILY directly from then on. */
  private useSv = true;
  private readonly baseMetrics: Record<string, MetricInfo>;

  constructor(
    private readonly config: Config,
    readonly domain: Domain,
    private readonly auth: AuthFn,
    private readonly log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void = () => undefined,
  ) {
    this.baseMetrics = { ...domain.METRICS };
  }

  get today(): string {
    return clock.today;
  }

  private get schema(): string {
    // Provider keeps OPS_SCHEMA's override.
    return this.domain.id === "provider" ? this.config.opsSchema : this.domain.schema;
  }

  get source(): string {
    return this.useSv ? this.domain.semanticView : `${this.schema}.METRIC_DAILY`;
  }

  info(metric: string): MetricInfo {
    return this.domain.METRICS[metric];
  }

  /**
   * Load METRIC_CATALOG (metadata only) and merge it into the domain's
   * registry; fall back to domains.ts when the table is missing. Then probe
   * METRIC_DAILY so the room knows it can answer live. No metric rows are kept.
   */
  async load(): Promise<void> {
    const started = Date.now();
    const merged: Record<string, MetricInfo> = { ...this.baseMetrics };
    try {
      const { rows } = await querySql(this.config, this.auth, `SELECT METRIC, LABEL, UNIT, KIND, SYNONYMS, HIGHER_IS_BETTER FROM ${this.schema}.METRIC_CATALOG`, undefined, 30);
      for (const r of rows) {
        const key = String(r[0] ?? "").trim();
        if (!key) continue;
        let synonyms: string[] = [];
        try {
          synonyms = r[4] ? (JSON.parse(String(r[4])) as unknown[]).map(String) : [];
        } catch {
          synonyms = [];
        }
        merged[key] = mergeCatalogRow(this.baseMetrics[key], { label: r[1] ?? undefined, unit: r[2] ?? undefined, kind: r[3] ?? undefined, synonyms, higherIsBetter: toBool(r[5]) }, key);
      }
      this.catalog = "METRIC_CATALOG";
      this.log("info", "METRIC_CATALOG loaded", { domain: this.domain.id, metrics: rows.length, new: Object.keys(merged).filter((k) => !this.baseMetrics[k]) });
    } catch (error) {
      this.catalog = "domains.ts";
      this.log("warn", "METRIC_CATALOG unavailable; using domains.ts", { domain: this.domain.id, error: errorText(error).slice(0, 200) });
    }
    // Same object identity: everything that holds the domain sees the merged registry.
    for (const k of Object.keys(this.domain.METRICS)) delete this.domain.METRICS[k];
    Object.assign(this.domain.METRICS, merged);
    await querySql(this.config, this.auth, `SELECT 1 FROM ${this.schema}.METRIC_DAILY LIMIT 1`, undefined, 30);
    this.useSv = true;
    this.ready = true;
    this.error = "";
    this.loadMs = Date.now() - started;
  }

  /** Run one metric query: semantic view first, METRIC_DAILY if the view rejects it. */
  private async run(build: (b: Binds, src: (b: Binds, metric: string, range: Range) => string) => string, what: string): Promise<Rows> {
    const attempt = async (sv: boolean): Promise<Result> => {
      const b = new Binds();
      const statement = build(b, sv ? this.svSource : this.tableSource);
      const key = `${statement}\n${b.key}`;
      const shared = inflight.get(key);
      if (shared) {
        const r = await shared;
        mark("warehouse", "Snowflake SQL (same in-flight query, shared)", { queryId: r.queryId, rows: r.rows.length, what });
        queryLog.getStore()?.push({ queryId: r.queryId, ms: 0, rows: r.rows.length, via: sv ? "semantic_view" : "table", shared: true });
        return r;
      }
      const started = performance.now();
      const p = querySql(this.config, this.auth, statement, b.bindings, 30, `Snowflake SQL · ${what}`).then((out) => ({ rows: out.rows, queryId: out.queryId ?? "", ms: Math.round(performance.now() - started) }));
      inflight.set(key, p);
      // In flight only: a finished query is never reused, so every answer is a fresh query.
      const drop = () => inflight.get(key) === p && inflight.delete(key);
      setTimeout(drop, DEDUPE_MS).unref();
      p.then(drop, drop);
      const r = await p;
      queryLog.getStore()?.push({ queryId: r.queryId, ms: r.ms, rows: r.rows.length, via: sv ? "semantic_view" : "table" });
      return r;
    };
    if (this.useSv) {
      try {
        return (await attempt(true)).rows;
      } catch (error) {
        this.useSv = false;
        this.log("warn", "Semantic view query failed; querying METRIC_DAILY directly", { domain: this.domain.id, view: this.domain.semanticView, error: errorText(error).slice(0, 300) });
      }
    }
    return (await attempt(false)).rows;
  }

  private readonly svSource = (b: Binds, metric: string, r: Range) =>
    `SELECT FACILITY_NAME F, UNIT_NAME U, METRIC_DATE D, TOTAL_VALUE V FROM SEMANTIC_VIEW(${this.domain.semanticView} DIMENSIONS METRICS.FACILITY_NAME, METRICS.UNIT_NAME, METRICS.METRIC_DATE METRICS METRICS.TOTAL_VALUE WHERE METRICS.METRIC = ${b.p(metric)} AND METRICS.METRIC_DATE BETWEEN ${b.p(r.from)}::DATE AND ${b.p(r.to)}::DATE)`;
  private readonly tableSource = (b: Binds, metric: string, r: Range) =>
    `SELECT FACILITY_NAME F, UNIT_NAME U, METRIC_DATE D, VALUE V FROM ${this.schema}.METRIC_DAILY WHERE METRIC = ${b.p(metric)} AND METRIC_DATE BETWEEN ${b.p(r.from)}::DATE AND ${b.p(r.to)}::DATE`;

  /**
   * Daily roll-up CTE `daily(G, D, DV)`. Facility or unit left out: rolled up
   * across them. A unit named but not tracked for the metric: facility-level
   * rows (UNIT_NAME null). No unit named and facility-level rows exist: those,
   * rather than adding up units. Decided per group, in SQL.
   */
  private cte(b: Binds, src: (b: Binds, metric: string, range: Range) => string, metric: string, range: Range, facilities: string[], unit: string | null, group: Group): string {
    const info = this.info(metric);
    const g = group === "facility" ? "F" : group === "unit" ? "U" : "'all'";
    const u = group === "unit" ? "" : (unit ?? "").toLowerCase();
    const facs = facilities.map((f) => f.toLowerCase()).join("|");
    const roll = info?.additive || info?.stock ? "SUM" : "AVG";
    return `WITH base AS (${src(b, metric, range)}),
f AS (SELECT ${g} G, U, D, V FROM base WHERE V IS NOT NULL AND (${b.p(facs)} = '' OR ARRAY_CONTAINS(LOWER(F)::VARIANT, SPLIT(${b.p(facs)}, '|')))),
s AS (SELECT G, U, D, V, COUNT_IF(LOWER(U) = ${b.p(u)}) OVER (PARTITION BY G) NU, COUNT_IF(U IS NULL) OVER (PARTITION BY G) NN FROM f),
p AS (SELECT G, D, V FROM s WHERE IFF(${b.p(u)} <> '', IFF(NU > 0, LOWER(U) = ${b.p(u)}, U IS NULL), IFF(NN > 0, U IS NULL, TRUE))${group === "unit" ? " AND G IS NOT NULL" : ""}),
daily AS (SELECT G, D, ${roll}(V) DV FROM p GROUP BY G, D)`;
  }

  /** Bucketed series per group (day, trailing 7-day weeks ending today, or calendar months), aggregated in SQL. */
  async seriesBy(metric: string, range: Range, facilities: string[], unit: string | null, group: Group, grain: "day" | "week" | "month"): Promise<Map<string, Point[]>> {
    const info = this.info(metric);
    const agg = grain !== "day" && info?.additive ? "SUM" : "AVG";
    const rows = await this.run((b, src) => {
      const cte = this.cte(b, src, metric, range, facilities, unit, group);
      const key = grain === "month" ? "DATE_TRUNC('month', D)" : grain === "week" ? `DATEADD(day, -7 * FLOOR(DATEDIFF(day, D, ${b.p(this.today)}::DATE) / 7), ${b.p(this.today)}::DATE)` : "D";
      return `${cte}
SELECT G, TO_CHAR(K, 'YYYY-MM-DD'), ${agg}(DV) FROM (SELECT G, ${key} K, DV FROM daily) GROUP BY G, K ORDER BY G, K`;
    }, `${metric} by ${group}, ${grain}`);
    const out = new Map<string, Point[]>();
    for (const r of rows) {
      if (r[1] === null || r[2] === null) continue;
      const g = String(r[0] ?? "");
      out.set(g, [...(out.get(g) ?? []), { date: String(r[1]), value: Number(r[2]) }]);
    }
    return out;
  }

  /**
   * One query per answer: period aggregates (sum, days, latest day) for each
   * range, the last `weeks` trailing 7-day weeks, and optionally the daily
   * points, per group.
   */
  async summary(metric: string, range: Range, facilities: string[], unit: string | null, group: Group, periods: Range[], weeks = 0, points = false): Promise<Map<string, Summary>> {
    const rows = await this.run((b, src) => {
      const parts = [this.cte(b, src, metric, range, facilities, unit, group)];
      const sel: string[] = periods.map((r, i) => `SELECT 'p' P, G, '${i}' K, SUM(DV) S, COUNT(*) N, MAX_BY(DV, D) L FROM daily WHERE D BETWEEN ${b.p(r.from)}::DATE AND ${b.p(r.to)}::DATE GROUP BY G`);
      if (weeks) sel.push(`SELECT 'w', G, TO_VARCHAR(FLOOR(DATEDIFF(day, D, ${b.p(this.today)}::DATE) / 7)), SUM(DV), COUNT(*), MAX_BY(DV, D) FROM daily WHERE D > DATEADD(day, ${-7 * weeks}, ${b.p(this.today)}::DATE) GROUP BY 2, 3`);
      if (points) sel.push(`SELECT 'd', G, TO_CHAR(D, 'YYYY-MM-DD'), DV, 1, DV FROM daily`);
      return `${parts[0]}\n${sel.join("\nUNION ALL ")}`;
    }, `${metric} summary by ${group}`);
    const out = new Map<string, Summary>();
    const get = (g: string) => out.get(g) ?? (out.set(g, { periods: periods.map(() => null), weeks: Array.from({ length: weeks }, () => null), points: [] }), out.get(g)!);
    for (const r of rows) {
      const s = get(String(r[1] ?? ""));
      const agg: Agg = { sum: Number(r[3]), n: Number(r[4]), last: Number(r[5]) };
      if (r[0] === "p") s.periods[Number(r[2])] = agg;
      else if (r[0] === "w") s.weeks[Number(r[2])] = agg;
      else if (r[0] === "d") s.points.push({ date: String(r[2]), value: agg.sum });
    }
    for (const s of out.values()) s.points.sort((a, b) => a.date.localeCompare(b.date));
    return out;
  }

  /** Daily series for one scope (the opening / fast-path chart). */
  async series(metric: string, facility: string | null, unit: string | null, from?: string, to?: string): Promise<Series> {
    const w = windows(this.today, this.domain.windowMax).ninety;
    const range = { from: from ?? w.from, to: to ?? w.to };
    const by = await this.seriesBy(metric, range, facility ? [facility] : [], unit, "none", "day");
    return this.asSeries(metric, facility, unit, by.get("all") ?? []);
  }

  chart(metric: string, facility: string | null, unit: string | null): Promise<Series> {
    return this.series(metric, facility, unit);
  }

  private asSeries(metric: string, facility: string | null, unit: string | null, points: Point[]): Series {
    return { metric, label: this.info(metric)?.label ?? metric, facility, unit, points, ...(this.domain.id === "provider" ? {} : { domain: this.domain.id }) };
  }

  /** The fast path: one live query. Null when the question isn't a known intent or there is no data for it. */
  async fast(question: string): Promise<FastAnswer | null> {
    const started = performance.now();
    const intent = parseIntent(question, this.domain);
    if (!intent || !this.ready) return null;
    const info = this.info(intent.metric);
    const w = windows(this.today, this.domain.windowMax);
    const q = this.domain.quarters;
    const ranges = { this_week: w.this_week, last_week: w.last_week, qtd: q?.qtd ?? w.this_week, last_quarter: q?.last ?? w.last_week };
    const main = ranges[intent.window];
    const priorRange = intent.window === "this_week" ? w.last_week : intent.window === "qtd" ? ranges.last_quarter : null;
    // Periods: main, prior (if any), whole window (baseline).
    const periods = [main, priorRange ?? main, w.ninety];
    const got = (await this.summary(intent.metric, w.ninety, intent.facility ? [intent.facility] : [], intent.unit, "none", periods, 0, true)).get("all");
    if (!got) return null;
    const current = aggValue(info, got.periods[0]);
    if (current === null) return null;
    const prior = priorRange ? aggValue(info, got.periods[1]) : null;
    const base = got.periods[2];
    // Baseline per day (additive) or average, over the window.
    const baselineDaily = base && base.n ? base.sum / base.n : null;
    const chart = this.asSeries(intent.metric, intent.facility, intent.unit, got.points);

    const where = this.domain.where(intent.facility, intent.unit);
    const verb = info.additive ? "totalled" : info.stock ? "stood at" : "averaged";
    const period = { this_week: "this week", last_week: "last week", qtd: "quarter to date", last_quarter: "last quarter" }[intent.window];
    const priorName = intent.window === "qtd" ? "last quarter" : "last week";
    let text = `${info.label} ${where} ${verb} ${say(current, info.kind, info.label)}${info.perDay ? " a day" : ""} ${period}`;
    if (prior !== null && priorRange) {
      // Per-day rates, in case a window has missing days.
      const cur = info.additive ? current / Math.max(1, got.periods[0]?.n ?? 1) : current;
      const pri = info.additive ? prior / Math.max(1, got.periods[1]?.n ?? 1) : prior;
      const change = pri === 0 ? 0 : (cur - pri) / Math.abs(pri);
      // Membership moves slowly: flat means under half a percent.
      const flat = info.stock ? 0.005 : 0.03;
      const direction = Math.abs(change) < flat ? "about flat with" : change > 0 ? "up from" : "down from";
      const pct = info.stock && Math.abs(change) >= 0.005 ? ` (${change > 0 ? "+" : ""}${(change * 100).toFixed(1)} percent)` : "";
      text += `, ${direction} ${say(prior, info.kind, info.label)} ${priorName}${pct}`;
    }
    const days = this.domain.windowMax;
    if (baselineDaily !== null && !info.additive && !info.stock) text += `; the ${days}-day average is ${say(baselineDaily, info.kind, info.label)}`;
    if (baselineDaily !== null && info.additive && (intent.window === "this_week" || intent.window === "last_week")) {
      text += `; that compares with about ${say(baselineDaily * 7, info.kind, info.label)} in a typical week`;
    }
    text += ".";
    return { text, chart, intent, ms: Math.round(performance.now() - started) };
  }
}

/** Numbers rounded for speech. `label` names a count ("12 falls"). */
export function say(value: number, kind: MetricInfo["kind"], label = "Falls"): string {
  switch (kind) {
    case "hours":
      return `${value.toFixed(1)} hours`;
    case "pct":
      return `${Math.round(value)} percent`;
    case "usd":
      return value >= 1_000_000 ? `$${(value / 1_000_000).toFixed(1)} million` : `$${Math.round(value / 1000)} thousand`;
    case "usd_unit":
      return `$${Math.round(value).toLocaleString("en-US")}`;
    case "per1000":
      return `${value.toFixed(1)} per thousand members`;
    case "score":
      return value.toFixed(1);
    case "seconds":
      return `${Math.round(value)} seconds`;
    case "members":
      return value >= 1_000_000 ? `${(value / 1_000_000).toFixed(2)} million members` : value >= 10_000 ? `${Math.round(value / 1000)} thousand members` : `${Math.round(value).toLocaleString("en-US")} members`;
    case "count": {
      const n = Math.round(value);
      if (label !== "Falls") return n.toLocaleString("en-US");
      return `${n} ${n === 1 ? "fall" : "falls"}`;
    }
    default:
      return Math.abs(value) >= 100 ? Math.round(value).toLocaleString("en-US") : value.toFixed(1);
  }
}
