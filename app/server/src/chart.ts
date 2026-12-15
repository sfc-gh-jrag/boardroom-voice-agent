import { PROVIDER, metricsIn, type Domain } from "./domains.js";
import { addDays, overTime, say, windows, type LiveMetrics, type MetricInfo, type Point } from "./metrics.js";

/**
 * Room chart re-authoring: "show that by campus", "last 30 days", "make it a
 * bar chart". A command edits the spec on screen (kept per session) and the
 * series are re-queried live (semantic view, aggregated in SQL), no agent.
 */

export type ChartSpec = {
  metric: string;
  /** Empty: all campuses. */
  facilities: string[];
  unit: string | null;
  groupBy: "none" | "campus" | "unit";
  /** Trailing days ending today (provider 7..90, payer 7..180). */
  window: number;
  /** Payer: quarter to date or last quarter; overrides `window`. */
  period?: "qtd" | "last_quarter" | "two_quarters";
  grain: "day" | "week" | "month";
  type: "line" | "bar";
  /** Value labels on the chart ("add labels"). */
  labels?: boolean;
  labelMode?: LabelMode;
  /** Legend: true shows it even for one series, false hides it; unset = default. */
  legend?: boolean;
};
/** An explicit chart-type change ("make it a bar", "as a line chart"), not "the bar chart" as a target. */
export const TYPE_CHANGE = /\b(make|turn|switch|change|convert|flip|redo|plot|draw|graph|chart)\b[^.]*\b(it|that|this|them|chart|graph|to|into|as)\b[^.]*\b(bars?|columns?|histogram|line|lines|trend ?line)\b|\b(as|into|to|in) an? (bar|column|line|trend ?line|histogram)\b|\b(bars?|lines?) instead\b|\bweekly bars?\b|\bdaily bars?\b/;
export type LabelMode = "all" | "last" | "max";
/** A chart type named as what the room wants: "bar graph(s)", "bars", "column chart", "line chart", "as a line". */
export const CHART_TYPE = /\b(?:stacked |grouped |side by side )?(?:bar|column)s?(?: (?:graph|chart|plot)s?)?\b|\bline (?:graph|chart|plot)s?\b|\b(?:as|into|to|in) an? line\b|\blines? instead\b|\bline again\b|\btrend ?line\b/;
/** "The bar chart" / "that line chart" as the block being talked about, not a type change. */
const TYPE_AS_TARGET = /\b(?:the|that|this) (?:bar|column|line) (?:graph|chart|plot)\b(?! (?:instead|please))/;
export function chartTypeIn(q: string): "bar" | "line" | null {
  if (!CHART_TYPE.test(q)) return null;
  // "Make the bar chart weekly" names its target, not a new type; an explicit change still wins.
  if (TYPE_AS_TARGET.test(q) && !TYPE_CHANGE.test(q.replace(TYPE_AS_TARGET, " "))) return null;
  const bar = q.search(/\b(?:bar|column)s?\b|\bhistogram\b/);
  const line = q.search(/\bline\b|\blines\b|\btrend ?line\b/);
  if (bar < 0) return line >= 0 ? "line" : null;
  if (line < 0) return "bar";
  // Both named ("not a line, a bar graph"): the later one is what is wanted.
  return bar > line ? "bar" : "line";
}
export type ChartLine = { label: string; points: Point[] };
export type ChartPayload = { spec: ChartSpec; title: string; subtitle: string; metric: string; kind: MetricInfo["kind"]; series: ChartLine[] };
export type ChartAnswer = { text: string; chart: ChartPayload; spec: ChartSpec; ms: number };

export const MONTHLY = /\bmonthly\b|\bby (the )?month\b|\bper month\b|\bmonth (by|over|to) month\b|\bmonths\b(?= instead)|\bmonthly bars?\b/;

export const DEFAULT_SPEC: ChartSpec = { metric: "ed_boarding_hours", facilities: [], unit: null, groupBy: "none", window: 90, grain: "day", type: "line" };
/** The chart a room opens on, per domain. */
export function defaultSpec(domain: Domain = PROVIDER): ChartSpec {
  return domain.id === "provider" ? { ...DEFAULT_SPEC } : { ...DEFAULT_SPEC, metric: domain.defaultMetric, unit: domain.defaultUnit, window: domain.windowMax };
}

const NUM: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4, six: 6, eight: 8, nine: 9, twelve: 12, thirteen: 13 };
// Explanations and other requests stay with the agent / action paths.
const NOT_COMMAND = /\bwhy\b|\bcause|\bdriv(er|ing|es|en)\b|\bcorrelat|\bforecast|\bpredict|\brecommend|\bshould\b|\bassign|\baction item|\bwrap|\bexplain|\bwhat happened\b/;

function snapWindow(days: number, domain: Domain): number {
  const options = domain.windowOptions;
  return options.reduce((best, w) => (Math.abs(w - days) < Math.abs(best - days) ? w : best), domain.windowMax);
}

/** Apply a chart command to what is on screen. Null: not a chart command. */
export function parseChartCommand(question: string, prev: ChartSpec, domain: Domain = PROVIDER): ChartSpec | null {
  let q = ` ${question.toLowerCase().replace(/[’']/g, "'").replace(/[?.!,;:]/g, " ")} `;
  const { rx, METRICS, FACILITIES } = domain;
  if (NOT_COMMAND.test(q) || !(rx.command.test(q) || rx.byFacility.test(q) || rx.byUnit.test(q) || CHART_TYPE.test(q))) return null;
  // A sub-measure METRIC_DAILY doesn't hold ("imaging PA"): a new chart or the agent, not this metric.
  if (domain.detail?.test(q)) return null;
  // "How's boarding across all campuses?" is a question for the fast path, not a chart edit.
  if (/^\s*(how|what|what's|how's|is|are|did|was|were|when|which|where|who)\b/.test(q) && !rx.strong.test(q) && !rx.byFacility.test(q) && !CHART_TYPE.test(q)) return null;
  if (/\breset\b|\bstart over\b|\bclear the chart\b|\bdefault (chart|view)\b/.test(q)) return defaultSpec(domain);
  const spec: ChartSpec = { ...prev, facilities: [...prev.facilities] };

  // Unit: "4 West" before the West campus.
  const hit = domain.parseUnit(q, "command");
  q = hit.q;
  const unit = hit.unit;

  // Metric: the earliest one named wins.
  const named = metricsIn(METRICS, q).map((x) => ({ m: x.metric, at: x.at }));
  if (named.length && named[0].m !== spec.metric) {
    spec.metric = named[0].m;
    // Units are metric-specific: a new metric starts from the campus level.
    spec.unit = null;
  }

  // Scope and grouping.
  const facilities = FACILITIES.filter((f) => new RegExp(`\\b${f.toLowerCase()}\\b`).test(q));
  const allCampuses = rx.allFacilities.test(q);
  const byCampus = rx.byFacility.test(q);
  const byUnit = !byCampus && rx.byUnit.test(q);
  const lastQ = Boolean(domain.quarters) && /\b(last|prior|previous) quarter\b|\bq3\b/.test(q);
  const thisQ = Boolean(domain.quarters) && /\bthis quarter\b|\bqtd\b|\bquarter[- ]to[- ]date\b|\bq4\b|\b(latest|current|recent|most recent) quarter\b|\bquarter so far\b|\b(just|only|focus on) the quarter\b/.test(q);
  // "QTD vs last quarter" compares periods, not regions.
  const compare = !(lastQ && thisQ) && /\bcompar|\bversus\b|\bvs\b|\bside by side\b|\bagainst\b/.test(q);
  // A fresh request ("show falls on 4 West"): new metric plus a unit or grouping, no campus named.
  if (named.length && named[0].m !== prev.metric && !facilities.length && (unit || byCampus || byUnit || compare)) {
    spec.facilities = [];
    spec.groupBy = "none";
  }

  if (allCampuses) spec.facilities = [];
  if (facilities.length >= 2) {
    spec.facilities = facilities.length === FACILITIES.length ? [] : facilities;
    spec.groupBy = "campus";
  } else if (facilities.length === 1) {
    spec.facilities = facilities;
    if (spec.groupBy === "campus" && !byCampus) spec.groupBy = "none";
  }
  if (byCampus || (compare && facilities.length < 2 && !byUnit)) {
    spec.groupBy = "campus";
    if (facilities.length < 2) spec.facilities = [];
  }
  if (byUnit) spec.groupBy = "unit";
  if (allCampuses && !byCampus && !compare && facilities.length < 2) spec.groupBy = spec.groupBy === "unit" ? "unit" : "none";
  if (unit !== undefined) {
    spec.unit = unit;
    if (unit && spec.groupBy === "unit") spec.groupBy = "none";
  }
  if (spec.groupBy === "unit") spec.unit = null;

  // Window.
  const m = q.match(/\b(\d+|a|one|two|three|four|six|eight|nine|twelve|thirteen)\s+(days?|weeks?|months?)\b/);
  const hadPeriod = spec.period;
  delete spec.period;
  if (m) {
    const n = /^\d+$/.test(m[1]) ? Number(m[1]) : NUM[m[1]];
    spec.window = snapWindow(n * (m[2].startsWith("week") ? 7 : m[2].startsWith("month") ? 30 : 1), domain);
  } else if (lastQ && thisQ) {
    spec.period = "two_quarters";
    spec.grain = "week";
  } else if (lastQ) spec.period = "last_quarter";
  else if (thisQ) spec.period = "qtd";
  else if (/\b(last|this|past) week\b/.test(q)) spec.window = 7;
  else if (/\bfortnight\b/.test(q)) spec.window = 14;
  else if (/\b(last|past|this) month\b/.test(q)) spec.window = 30;
  else if (rx.full.test(q)) spec.window = domain.windowMax;
  else if (hadPeriod) spec.period = hadPeriod;

  // Grain and chart type.
  if (MONTHLY.test(q)) spec.grain = "month";
  else if (/\bweekly\b|\bby week\b|\bweek over week\b|\bper week\b|\bweeks\b(?= instead)/.test(q)) spec.grain = "week";
  else if (/\bdaily\b|\bby day\b|\bper day\b|\bday by day\b/.test(q)) spec.grain = "day";
  // Chart type: any request that names one ("make it a bar", "bar graphs by region", "I asked for a bar graph").
  const type = chartTypeIn(q);
  if (type) spec.type = type;
  // Bars over a quarter or more, daily, are unreadable on a room screen: weekly unless daily was asked for.
  if (type === "bar" && spec.grain === "day" && !/\bdaily\b|\bby day\b|\bper day\b|\bday by day\b/.test(q) && (spec.period || spec.window > 30)) spec.grain = "week";
  if (spec.window === 7 && spec.grain === "week" && !spec.period) spec.grain = "day";
  return spec;
}

function windowLabel(spec: ChartSpec, domain: Domain = PROVIDER): string {
  const w =
    spec.period === "qtd" ? "quarter to date" : spec.period === "last_quarter" ? "last quarter (Jul–Sep)" : spec.period === "two_quarters" ? "last quarter and quarter to date"
    : spec.window === 7 ? "last 7 days" : spec.window === 14 ? "last two weeks" : spec.window === domain.windowMax ? `full ${domain.windowMax} days` : `last ${spec.window} days`;
  return `${w}, ${spec.grain === "month" ? "monthly" : spec.grain === "week" ? "weekly" : "daily"}${spec.type === "bar" ? ", bar chart" : ""}`;
}

/** One line for speech and for the agent's "on screen" context. */
export function describeSpec(spec: ChartSpec, domain: Domain = PROVIDER): string {
  const info = domain.METRICS[spec.metric];
  const scope = spec.facilities.length ? spec.facilities.join(" and ") : `all ${domain.facilityPlural}`;
  const what = spec.unit ? `${spec.unit} ${info.label.toLowerCase()}` : info.label;
  const how = spec.groupBy === "campus" ? `by ${domain.facilityLabel}${spec.facilities.length ? ` (${scope})` : ""}` : spec.groupBy === "unit" ? `by ${domain.unitLabel}, ${scope}` : domain.id === "provider" ? `at ${scope}` : `for ${scope}`;
  return `${what} ${how}, ${windowLabel(spec, domain)}`;
}

/** The spec for a fast-path or agent answer, so later commands apply to it. */
export function specFor(metric: string, facility: string | null, unit: string | null, domain: Domain = PROVIDER): ChartSpec {
  return { ...defaultSpec(domain), metric, facilities: facility ? [facility] : [], unit };
}

/** Metric, campus and unit named in any question (agent answers): null when no single metric is named. */
/** `lead`: Snowy's own sentence; chart the metric she names first rather than giving up on several. */
export function specFromQuestion(question: string, domain: Domain = PROVIDER, lead = false): ChartSpec | null {
  const { METRICS, FACILITIES } = domain;
  const hit = domain.parseUnit(` ${question.toLowerCase()} `, "question");
  const q = hit.q;
  const unit = hit.unit ?? null;
  const found = metricsIn(METRICS, q);
  const metrics = lead ? [...found].sort((a, b) => a.at - b.at).slice(0, 1).map((x) => x.metric) : found.map((x) => x.metric);
  if (metrics.length !== 1) return null;
  const facilities = FACILITIES.filter((f) => new RegExp(`\\b${f.toLowerCase()}\\b`).test(q));
  return { ...defaultSpec(domain), metric: metrics[0], unit, facilities: facilities.length === FACILITIES.length ? [] : facilities, groupBy: facilities.length > 1 ? "campus" : "none" };
}


/** The dates a spec covers. */
export function specRange(spec: ChartSpec, today: string, domain: Domain = PROVIDER): { from: string; to: string } {
  if (spec.period && domain.quarters) {
    const q = domain.quarters;
    const r = spec.period === "qtd" ? q.qtd : spec.period === "last_quarter" ? q.last : { from: q.last.from, to: q.qtd.to };
    return { from: r.from, to: r.to > today ? today : r.to };
  }
  const days = spec.grain === "week" ? Math.floor(spec.window / 7) * 7 : spec.window;
  return { from: addDays(today, -(days - 1)), to: today };
}

/** Series for a spec, from one live query (two when a fallback grouping or unit is needed). */
export async function buildChart(live: LiveMetrics, requested: ChartSpec): Promise<ChartPayload> {
  const domain = live.domain;
  const { METRICS, FACILITIES, UNITS } = domain;
  const info = METRICS[requested.metric];
  const range = specRange(requested, live.today, domain);
  let spec = requested;
  const fetch = (s: ChartSpec, group: "none" | "facility" | "unit") => live.seriesBy(s.metric, range, s.facilities, group === "unit" ? null : s.unit, group, s.grain);
  let groupBy = spec.groupBy;
  let by = await fetch(spec, groupBy === "campus" ? "facility" : groupBy);
  // A unit kept from the previous chart that this metric isn't tracked for: drop it.
  if (![...by.values()].some((p) => p.length) && spec.unit) {
    spec = { ...spec, unit: null };
    by = await fetch(spec, groupBy === "campus" ? "facility" : groupBy);
  }
  // By unit, but the metric is tracked per campus only: by campus instead.
  if (groupBy === "unit" && UNITS.filter((u) => by.get(u)?.length).length < 2) {
    groupBy = "campus";
    by = await fetch(spec, "facility");
  }
  const all = domain.id === "provider" ? "All campuses" : `All ${domain.facilityPlural}`;
  let series: ChartLine[];
  if (groupBy === "campus") {
    const facs = spec.facilities.length ? FACILITIES.filter((f) => spec.facilities.includes(f)) : FACILITIES;
    series = facs.map((f) => ({ label: f, points: by.get(f) ?? [] }));
  } else if (groupBy === "unit") {
    series = UNITS.map((u) => ({ label: u, points: by.get(u) ?? [] }));
  } else {
    const scope = spec.facilities.length ? spec.facilities.join(" + ") : all;
    series = [{ label: spec.unit ? `${spec.unit} · ${scope}` : scope, points: by.get("all") ?? [] }];
  }
  series = series.filter((s) => s.points.length);
  const effective: ChartSpec = { ...spec, groupBy };
  const scope = spec.facilities.length ? spec.facilities.join(" & ") : all;
  const title = `${spec.unit ? `${spec.unit} · ` : ""}${info.label} — ${groupBy === "campus" ? `by ${domain.facilityLabel}` : groupBy === "unit" ? `by ${domain.unitLabel} · ${scope}` : scope}`;
  return { spec: effective, title, subtitle: windowLabel(effective, domain), metric: spec.metric, kind: info.kind, series };
}

/** A chart command against the spec on screen, with a one-sentence confirmation. */
export async function chartCommand(live: LiveMetrics, question: string, prev: ChartSpec): Promise<ChartAnswer | null> {
  const started = performance.now();
  if (!live.ready) return null;
  const domain = live.domain;
  const spec = parseChartCommand(question, prev, domain);
  if (!spec) return null;
  const chart = await buildChart(live, spec);
  if (!chart.series.length) return null;
  const info = domain.METRICS[spec.metric];
  // This week's figure (a quarter's, for a quarter chart), for the worst line when there are several.
  const quarters = domain.quarters;
  const from = spec.period === "two_quarters" && quarters ? quarters.qtd.from : spec.period ? specRange(spec, live.today, domain).from : windows(live.today).this_week.from;
  const period = spec.period === "qtd" || spec.period === "two_quarters" ? "Quarter to date" : spec.period === "last_quarter" ? "Last quarter" : "This week";
  const value = (s: ChartLine): number | null => {
    if (chart.spec.grain === "week" && !spec.period) return s.points.at(-1)?.value ?? null;
    return overTime(info, s.points.filter((p) => p.date >= from));
  };
  // Monthly buckets (a partial month weighs the same as a full one) would skew a period figure: take it from days.
  const basis = chart.spec.grain === "month" ? (await buildChart(live, { ...chart.spec, grain: "day" })).series : chart.series;
  const vals = basis.map((s) => ({ s, v: value(s) })).filter((x): x is { s: ChartLine; v: number } => x.v !== null);
  let headline = "";
  if (vals.length === 1) headline = ` ${period}: ${say(vals[0].v, info.kind, info.label)}.`;
  else if (vals.length > 1) {
    const worst = vals.reduce((a, b) => ((info.higherIsWorse ? b.v > a.v : b.v < a.v) ? b : a));
    headline = ` Worst ${period.toLowerCase()}: ${worst.s.label} at ${say(worst.v, info.kind, info.label)}.`;
  }
  const note = spec.groupBy === "unit" && chart.spec.groupBy !== "unit" ? ` ${info.label} is tracked by ${domain.facilityLabel}, not by ${domain.unitLabel}.` : "";
  return { text: `On screen: ${describeSpec(chart.spec, domain)}.${note}${headline}`, chart, spec: chart.spec, ms: Math.round(performance.now() - started) };
}
