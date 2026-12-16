import type { CustomChart } from "./author.js";
import { retypeCustom } from "./author.js";
import { TYPE_CHANGE, buildChart, defaultSpec, describeSpec, parseChartCommand, specFor, type ChartPayload, type ChartSpec, type LabelMode } from "./chart.js";
import { metricsIn, type Domain, type MetricInfo } from "./domains.js";
import { addDays, aggValue, windows, type Agg, type LiveMetrics, type Series, type Summary } from "./metrics.js";
import { mark } from "./trace.js";

/**
 * The room screen as a free-flow canvas Snowy authors per request: a layout
 * plus blocks (KPI tiles, charts, ranked tables, cards, insight text). Every
 * answer returns one; composition requests ("storylines as tiles", "put X and
 * Y side by side", "make the second one a weekly bar") are built here from
 * live SQL on the semantic view with no agent. One canvas per session, so
 * refinements apply to what is on screen.
 */

export type Layout = "hero" | "split" | "grid-2x2" | "tiles+chart" | "table+chart" | "board";
/** Where a block's data came from: shown on the block and on the How tab. */
export type Src = "sql" | "analyst" | "agent" | "ai_complete" | "data_to_chart";
type Base = { id: string; title: string; src: Src; describe: string };
export type KpiBlock = Base & {
  kind: "kpi";
  metric: string;
  facility: string | null;
  unit: string | null;
  value: number;
  prior: number | null;
  delta: number | null;
  display: string;
  priorDisplay: string;
  deltaText: string;
  dir: "up" | "dn" | "fl";
  bad: boolean;
  spark: number[];
  size?: "sm";
};
export type ChartBlock = Base & { kind: "chart"; chart: ChartPayload | CustomChart | Series; spec?: ChartSpec; question?: string; labels?: boolean; labelMode?: LabelMode; legend?: boolean };
export type TableRow = { label: string; value: number; display: string; priorDisplay: string; deltaText: string; dir: "up" | "dn" | "fl"; bad: boolean };
export type TableBlock = Base & { kind: "table"; metric: string; kind_: MetricInfo["kind"]; rows: TableRow[]; max: number };
export type Card = { t: "" | "act" | "watch"; h: string; b: string };
export type CardsBlock = Base & { kind: "cards"; cards: Card[] };
export type TextBlock = Base & { kind: "text"; text: string };
/** A Data to Chart Vega-Lite spec, sanitized (inline data only). */
export type VegaBlock = Base & { kind: "vega"; spec: Record<string, unknown>; legend?: boolean };
export type Block = KpiBlock | ChartBlock | TableBlock | CardsBlock | TextBlock | VegaBlock;
export type Canvas = { layout: Layout; blocks: Block[] };
export type Composed = { text: string; canvas: Canvas; ms: number; op: string };

export const MAX_BLOCKS = 6;

// ---------- per-session state ----------

const canvases = new Map<string, { canvas: Canvas; focus: number }>();
const key = (domain: Domain, sessionId: string) => `${domain.id}:${sessionId}`;
export function canvasFor(domain: Domain, sessionId: string): Canvas | null {
  return canvases.get(key(domain, sessionId))?.canvas ?? null;
}
export function focusOf(domain: Domain, sessionId: string): number {
  return canvases.get(key(domain, sessionId))?.focus ?? 0;
}
/** Store the canvas on screen and log the composition step. */
export function remember(domain: Domain, sessionId: string, canvas: Canvas, focus = -1, ms = 0): Canvas {
  if (sessionId) {
    const k = key(domain, sessionId);
    canvases.delete(k);
    canvases.set(k, { canvas, focus: focus >= 0 ? focus : Math.max(0, canvas.blocks.findIndex((b) => b.kind === "chart")) });
    if (canvases.size > 1000) canvases.delete(canvases.keys().next().value as string);
  }
  const sources = [...new Set(canvas.blocks.map((b) => b.src))];
  mark("chart", "Composed canvas", { layout: canvas.layout, blocks: canvas.blocks.map((b) => `${b.kind}:${b.describe}`).join(" | ").slice(0, 400), sources: sources.join(", ") }, ms);
  return canvas;
}
export function resetCanvas(sessionId: string | null): void {
  if (sessionId === null) return canvases.clear();
  for (const k of [...canvases.keys()]) if (k.endsWith(`:${sessionId}`)) canvases.delete(k);
}

// ---------- formatting ----------

export function fmt(value: number, kind: MetricInfo["kind"], domain: Domain): string {
  switch (kind) {
    case "hours":
      return value >= 100 ? `${Math.round(value).toLocaleString("en-US")} h` : `${value.toFixed(1)} h`;
    case "pct":
      return domain.id === "payer" ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;
    case "usd":
      return value >= 1e6 ? `$${(value / 1e6).toFixed(1)}M` : `$${Math.round(value / 1000)}K`;
    case "usd_unit":
      return `$${Math.round(value).toLocaleString("en-US")}`;
    case "members":
      return value >= 1e6 ? `${(value / 1e6).toFixed(2)}M` : `${Math.round(value / 1000)}K`;
    case "per1000":
    case "score":
      return value.toFixed(1);
    case "seconds":
      return `${Math.round(value)} s`;
    case "count":
      return String(Math.round(value));
    default:
      return Math.abs(value) >= 100 ? Math.round(value).toLocaleString("en-US") : value.toFixed(1);
  }
}

/** Layout from what is on the canvas. */
export function autoLayout(blocks: Block[]): Layout {
  const n = blocks.length;
  const count = (k: Block["kind"]) => blocks.filter((b) => b.kind === k).length;
  if (count("cards")) return "board";
  if (n <= 1) return "hero";
  if (n === 2 && count("table") === 1) return "table+chart";
  if (n === 2 && (count("kpi") === 1 || count("text") === 1)) return "hero";
  if (count("kpi") >= 2 && count("kpi") === n - 1 && count("chart") === 1 && n <= 6) return "tiles+chart";
  if (n <= 3) return "split";
  if (n === 4) return "grid-2x2";
  return "board";
}

// ---------- blocks from live SQL ----------

type Period = { cur: { from: string; to: string }; prior: { from: string; to: string }; curName: string; priorName: string };
function period(live: LiveMetrics): Period {
  const w = windows(live.today, live.domain.windowMax);
  const q = live.domain.quarters;
  if (q) return { cur: { from: q.qtd.from, to: live.today }, prior: q.last, curName: "QTD", priorName: "Q3" };
  return { cur: w.this_week, prior: w.last_week, curName: "this week", priorName: "last week" };
}

/** Period value; additive metrics over quarters become a weekly run rate so QTD and Q3 compare. */
function periodValue(info: MetricInfo, a: Agg | null, perWeek: boolean): number | null {
  if (!a || !a.n) return null;
  if (info.additive && perWeek) return (a.sum / a.n) * 7;
  return aggValue(info, a);
}
const SPARK_WEEKS = 8;
/** Dates a KPI query covers: the prior period and the sparkline weeks. */
function kpiRange(live: LiveMetrics, p: Period) {
  const sparkFrom = addDays(live.today, -(7 * SPARK_WEEKS - 1));
  return { from: p.prior.from < sparkFrom ? p.prior.from : sparkFrom, to: live.today };
}

function where(domain: Domain, facility: string | null, unit: string | null): string {
  const parts = [unit, facility ? (domain.id === "provider" ? `${facility}` : `${facility} region`) : null].filter(Boolean);
  return parts.length ? parts.join(" · ") : domain.id === "provider" ? "all campuses" : "all regions";
}

/** A KPI tile: one live query (this period, prior period, 8 weekly sparkline points). */
export async function kpiBlock(live: LiveMetrics, metric: string, facility: string | null, unit: string | null, title?: string, size?: "sm"): Promise<KpiBlock | null> {
  if (!live.domain.METRICS[metric]) return null;
  const p = period(live);
  const s = (await live.summary(metric, kpiRange(live, p), facility ? [facility] : [], unit, "none", [p.cur, p.prior], SPARK_WEEKS)).get("all");
  return s ? kpiFrom(live, metric, facility, unit, s, title, size) : null;
}

function kpiFrom(live: LiveMetrics, metric: string, facility: string | null, unit: string | null, s: Summary, title?: string, size?: "sm"): KpiBlock | null {
  const domain = live.domain;
  const info = domain.METRICS[metric];
  const p = period(live);
  const perWeek = Boolean(domain.quarters);
  const value = periodValue(info, s.periods[0], perWeek);
  if (value === null) return null;
  const prior = periodValue(info, s.periods[1], perWeek);
  const delta = prior === null || prior === 0 ? null : (value - prior) / Math.abs(prior);
  const flat = info.stock ? 0.005 : 0.03;
  const dir = delta === null || Math.abs(delta) < flat ? "fl" : delta > 0 ? "up" : "dn";
  const bad = dir !== "fl" && (dir === "up") === info.higherIsWorse;
  // Sparkline: the last 8 trailing 7-day weeks, oldest first.
  const spark: number[] = [];
  for (let k = s.weeks.length - 1; k >= 0; k -= 1) {
    const v = aggValue(info, s.weeks[k]);
    if (v !== null) spark.push(Math.round(v * 100) / 100);
  }
  const display = fmt(value, info.kind, domain);
  const priorDisplay = prior === null ? "" : fmt(prior, info.kind, domain);
  const pct = delta === null ? "" : ` (${delta > 0 ? "+" : ""}${(delta * 100).toFixed(Math.abs(delta) < 0.1 ? 1 : 0)}%)`;
  const deltaText = prior === null ? p.curName : `${dir === "up" ? "▲" : dir === "dn" ? "▼" : "▬"} from ${priorDisplay} ${p.priorName}${pct}`;
  const scope = where(domain, facility, unit);
  return {
    kind: "kpi",
    id: `k-${metric}-${facility ?? "all"}-${unit ?? "all"}`,
    title: title ?? `${info.label} · ${scope} · ${p.curName}${info.additive && perWeek ? " weekly run rate" : ""}`,
    src: "sql",
    describe: `${info.label} ${scope} ${p.curName} ${display}${info.additive && perWeek ? " per week" : ""}`,
    metric,
    facility,
    unit,
    value,
    prior,
    delta,
    display,
    priorDisplay,
    deltaText,
    dir,
    bad,
    spark,
    ...(size ? { size } : {}),
  };
}

let seq = 0;
export async function chartBlock(live: LiveMetrics, spec: ChartSpec, id?: string): Promise<ChartBlock | null> {
  const chart = await buildChart(live, spec);
  if (!chart.series.length) return null;
  return { kind: "chart", id: id ?? `c-${++seq}`, title: chart.title, src: "sql", describe: describeSpec(chart.spec, live.domain), chart, spec: chart.spec };
}
export function seriesBlock(series: Series, domain: Domain, src: Src = "sql"): ChartBlock {
  const info = domain.METRICS[series.metric];
  return { kind: "chart", id: `c-${++seq}`, title: `${info?.label ?? series.metric} — ${where(domain, series.facility, series.unit)}`, src, describe: `${info?.label ?? series.metric} ${where(domain, series.facility, series.unit)}, daily`, chart: series, spec: specFor(series.metric, series.facility, series.unit, domain) };
}
export function customBlock(chart: CustomChart, question: string, src: Src = "agent"): ChartBlock {
  return { kind: "chart", id: `c-${++seq}`, title: chart.spec.title, src, describe: `custom ${chart.spec.type} "${chart.spec.title}"`, chart, question };
}
export function textBlock(text: string, src: Src = "agent"): TextBlock {
  return { kind: "text", id: `t-${++seq}`, title: "", src, describe: `insight "${text.slice(0, 80)}"`, text };
}

/** First sentence of an answer, for an insight block. */
export function insight(text: string): string {
  const m = text.match(/^(.{20,240}?[.!?])(\s|$)/);
  return (m ? m[1] : text.slice(0, 240)).trim();
}

/** Ranked table of one metric by facility (or by unit), worst first: one live query grouped in SQL. */
export async function rankBlock(live: LiveMetrics, metric: string, by: "facility" | "unit", facility: string | null, unit: string | null): Promise<TableBlock | null> {
  const domain = live.domain;
  const info = domain.METRICS[metric];
  if (!info) return null;
  const p = period(live);
  const groups = await live.summary(metric, kpiRange(live, p), by === "unit" && facility ? [facility] : [], by === "facility" ? unit : null, by, [p.cur, p.prior]);
  const labels = by === "facility" ? domain.FACILITIES : domain.UNITS;
  const entries = labels.map((label) => {
    const s = groups.get(label);
    return { label, k: s ? kpiFrom(live, metric, by === "facility" ? label : facility, by === "unit" ? label : unit, s) : null };
  });
  const rows: TableRow[] = entries
    .filter((e): e is { label: string; k: KpiBlock } => Boolean(e.k))
    .map((e) => ({ label: e.label, value: e.k.value, display: e.k.display, priorDisplay: e.k.priorDisplay, deltaText: e.k.deltaText, dir: e.k.dir, bad: e.k.bad }));
  if (rows.length < 2) return null;
  rows.sort((a, b) => (info.higherIsWorse ? b.value - a.value : a.value - b.value));
  const byName = by === "facility" ? domain.facilityLabel : domain.unitLabel;
  const scope = by === "facility" ? (unit ?? "") : (facility ?? "");
  return {
    kind: "table",
    id: `tb-${metric}-${by}`,
    title: `${scope ? `${scope} · ` : ""}${info.label} by ${byName} · ${p.curName} vs ${p.priorName}`,
    src: "sql",
    describe: `ranked table of ${info.label} by ${byName}${scope ? `, ${scope}` : ""}`,
    metric,
    kind_: info.kind,
    rows,
    max: Math.max(...rows.map((r) => r.value)),
  };
}

// ---------- storylines ----------

type Story = { metric: string; facility: string | null; unit: string | null; title: string };
const STORIES: Record<string, Story[]> = {
  provider: [
    { metric: "ed_boarding_hours", facility: "West", unit: null, title: "West ED boarding · this week" },
    { metric: "discharges_before_noon_pct", facility: null, unit: null, title: "Discharges before noon · this week" },
    { metric: "agency_spend_usd", facility: null, unit: "Tele", title: "Tele agency spend · this week" },
    { metric: "falls", facility: null, unit: "4 West", title: "4 West falls · this week" },
    { metric: "or_first_case_on_time_pct", facility: null, unit: null, title: "OR first-case on-time · this week" },
  ],
  payer: [
    { metric: "mlr_pct", facility: null, unit: "Medicare Advantage", title: "MA medical loss ratio · QTD" },
    { metric: "specialty_rx_cost_usd", facility: null, unit: null, title: "GLP-1 / specialty Rx · QTD weekly run rate" },
    { metric: "members", facility: null, unit: "Medicaid", title: "Medicaid membership · QTD" },
    { metric: "pa_turnaround_hours", facility: null, unit: "Commercial", title: "Commercial imaging PA turnaround · QTD" },
    { metric: "care_gap_closure_pct", facility: null, unit: "Medicare Advantage", title: "MA care gap closure · QTD" },
  ],
};
/** The storyline tiles: one live query each, run in parallel. */
export async function storylineKpis(live: LiveMetrics, size?: "sm"): Promise<KpiBlock[]> {
  const tiles = await Promise.all(STORIES[live.domain.id].map((s) => kpiBlock(live, s.metric, s.facility, s.unit, s.title, size)));
  return tiles.filter((k): k is KpiBlock => Boolean(k));
}
/** Watch-list cards for wrap-up: storylines moving the wrong way. */
export async function watchCards(live: LiveMetrics, skip = 1): Promise<Card[]> {
  return (await storylineKpis(live))
    .slice(skip)
    .filter((k) => k.bad)
    .map((k) => ({ t: "watch" as const, h: k.title.replace(/ · (this week|QTD.*)$/, ""), b: `${k.priorDisplay} → ${k.display}` }));
}

// ---------- parsing ----------

const STORY = /\bstory ?lines?\b|\boverview\b|\btiles?\b|\bkpis?\b|\bscore ?card\b|\bat a glance\b|\bheadlines?\b|\bdashboard\b|\bbig picture\b/;
const RANK = /\brank(ed|ing|s)?\b|\bleader ?board\b|\bworst to best\b|\bbest to worst\b|\bworst first\b/;
const TABLE = /\b(in|as) a table\b|\btable\b/;
const SIDE = /\bside by side\b|\bnext to each other\b|\bnext to\b|\balongside\b|\bcompare\b|\bversus\b|\bvs\.?\b|\bagainst\b/;
const ORD: [RegExp, (n: number, focus: number) => number][] = [
  [/\b(first|left|top|1st)\b(?![- ]case)|\bleft[- ]hand\b/, () => 0],
  [/\b(second|2nd)( one| chart| block| tile| panel| graph| kpi)?\b/, () => 1],
  [/\b(third|3rd)( one| chart| block| tile| panel| graph| kpi)?\b/, () => 2],
  [/\b(fourth|4th)( one| chart| block| tile| panel| graph| kpi)?\b/, () => 3],
  [/\b(fifth|5th)( one| chart| block| tile| panel| graph| kpi)?\b/, () => 4],
  [/\b(right|bottom)\b|\blast (one|chart|block|tile|panel|graph|kpi)\b|\bright[- ]hand\b/, (n) => n - 1],
  [/\bother one\b/, (n, f) => (f === 0 ? Math.min(1, n - 1) : 0)],
];
const TARGETED = /\b(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th|left|right|top|bottom|last|other) (one|chart|block|tile|panel|graph|kpi|side)\b|\bthe (left|right|top|bottom)\b|\b(left|right)[- ]hand\b/;
const REMOVE = /\b(remove|drop|delete|hide|get rid of|take (off|away|down)|lose)\b|\bclear (that|it|this|the (first|second|third|fourth|last|left|right|top|bottom))\b/;
const CLEAR_ALL = /\bclear (the )?(screen|canvas|board|everything|all)\b|\bstart (over|fresh)\b|\bblank (screen|canvas)\b/;
const ADD = /\b(add|include|bring in|throw in|tack on)\b|^\s*(and )?also show\b/;
const ACTIONISH = /\bwhy\b|\bcause|\bexplain\b|\brecommend|\bshould\b|\bassign\b|\baction item|\bwrap( |-)?up\b|\bforecast|\bpredict/;
const LABEL_WORD = /\b(data )?labels?\b|\blabel (the |each )?(bars?|points?|slices?|lines?|chart|it|them|values?)\b|\b(values|numbers|figures)\b/;
const LABEL_OFF = /\b(remove|hide|drop|clear|turn off|take (off|away|out)|get rid of|lose|no more|without)\b/;
const LABEL_ON = /\b(add|show|put|turn on|include|display|label|with|want|give|see)\b/;

const LEGEND_WORD = /\b(legends?|colou?r key|key)\b/;
const LEGEND_OFF = /\b(remove|hide|drop|clear|turn off|take (off|away|out)|get rid of|lose|no( more)?|without)\b/;
const LEGEND_ON = /\b(add|show|put|turn on|include|display|give|want|need|see)\b/;
const VISUAL_TARGET = /\b(chart|graph|plot|bars?|lines?|it|that|this|axis|axes|colou?rs?|font)\b/;
const VISUAL_UNSUPPORTED: [RegExp, string][] = [
  [/\bcolou?rs?\b|\b(red|blue|green|orange|purple|yellow|black|grey|gray|pink)\b/, "change the colours"],
  [/\bfonts?\b|\btext size\b|\bbigger text\b/, "change the font"],
  [/\blog(arithmic)? scale\b|\b(axis|axes|y-axis|x-axis|scale)\b/, "change the axes"],
  [/\bgrid ?lines?\b/, "change the gridlines"],
  [/\bannotat\w*|\bcall ?outs?\b|\bhighlight\w*/, "annotate or highlight points"],
  [/\b(rename|retitle)\b|\bchange the title\b|\btitle (it|the chart)\b/, "rename the chart"],
  [/\bsort\w*\b|\breorder\b/, "re-sort this chart"],
  [/\b(thicker|thinner|bolder|wider|narrower)\b/, "change line or bar widths"],
  [/\bzoom\w*\b/, "zoom the chart"],
];
const CAN_DO = "I can add value labels or a legend, change the chart type, period, grain, or break it down by campus/unit.";
/** Vague readability asks ("make it clearer"): labels + legend, the edits that help most. */
const CLEARER = /\b(clearer|clarity|cleaner|legible|readable|easier to (read|see|follow|understand)|hard(er)? to (read|see|follow)|can't (read|see|make out)|(more|less) (clear|cluttered|busy))\b/;

/** The chart block a command targets: ordinal, else focus, else most recent. */
function pickChart(q: string, current: Canvas, focus: number): { b: ChartBlock | VegaBlock; i: number } | null {
  const charts = current.blocks.map((b, i) => ({ b, i })).filter((x) => x.b.kind === "chart" || x.b.kind === "vega") as { b: ChartBlock | VegaBlock; i: number }[];
  if (!charts.length) return null;
  const t = target(q, current.blocks.length, focus);
  return (t !== null ? charts.find((x) => x.i === t) : undefined) ?? charts.find((x) => x.i === focus) ?? charts[charts.length - 1];
}
function chartName(block: ChartBlock | VegaBlock, domain: Domain): string {
  if (block.kind === "vega") return block.title || "chart";
  const custom = (block.chart as CustomChart).kind === "custom" ? (block.chart as CustomChart) : null;
  const name = custom ? custom.spec.title : block.spec ? `${block.spec.unit ? `${block.spec.unit} ` : ""}${domain.METRICS[block.spec.metric]?.label ?? block.title}` : block.title.replace(/ — .*$/, "");
  return name.replace(/ chart$/i, "");
}

/** "Add a legend" / "hide the key": the legend on one chart block. */
function legendCommand(q: string, current: Canvas | null, focus: number, domain: Domain): { canvas: Canvas; text: string; focus: number } | null {
  if (!LEGEND_WORD.test(q)) return null;
  if (!/\blegends?\b/.test(q) && !/\b(the|a|colou?r) key\b/.test(q)) return null;
  const off = LEGEND_OFF.test(q);
  if (!off && !LEGEND_ON.test(q) && !/\blegends?\b/.test(q)) return null;
  if (!current?.blocks.length) return { canvas: current ?? { layout: "hero", blocks: [] }, text: "There's no chart on screen yet; ask for a chart first.", focus };
  const pick = pickChart(q, current, focus);
  if (!pick) return { canvas: current, text: "Nothing on screen is a chart, so there's no legend to change.", focus };
  const on = !off;
  const set = <T extends object>(s: T): T => ({ ...s, legend: on });
  const block = pick.b;
  let next: Block;
  if (block.kind === "vega") next = { ...block, legend: on };
  else {
    const custom = (block.chart as CustomChart).kind === "custom" ? (block.chart as CustomChart) : null;
    const pay = block.chart as ChartPayload;
    const chart = custom ? { ...custom, spec: set(custom.spec) } : pay.series && pay.spec ? { ...pay, spec: set(pay.spec) } : block.chart;
    next = { ...block, chart, ...(block.spec ? { spec: set(block.spec) } : {}), legend: on };
  }
  const blocks = current.blocks.map((b, k) => (k === pick.i ? next : b));
  const n = current.blocks.filter((b) => b.kind === "chart" || b.kind === "vega").length;
  const where = n > 1 ? ` (the ${ordinal(pick.i)} block)` : "";
  const name = chartName(block, domain);
  const text = on ? `Added a legend to the ${name} chart${where}.` : `Removed the legend from the ${name} chart${where}.`;
  return { canvas: { layout: current.layout, blocks }, text, focus: pick.i };
}

/** Visual edits not supported yet: say so instead of guessing. */
function unsupportedVisual(q: string, current: Canvas | null): string | null {
  if (!current?.blocks.some((b) => b.kind === "chart" || b.kind === "vega")) return null;
  if (!/\b(make|change|turn|set|use|add|put|switch|can you|could you|please|give|show|rename|retitle|sort|reorder|highlight|annotate|zoom|increase|decrease|bigger|smaller)\b/.test(q)) return null;
  if (!VISUAL_TARGET.test(q) && !/\b(sort|zoom|rename|retitle|annotat|highlight)/.test(q)) return null;
  for (const [re, what] of VISUAL_UNSUPPORTED) if (re.test(q)) return `I can't ${what} yet. ${CAN_DO}`;
  return null;
}

/** "Add labels" / "hide the values" / "label the second one": value labels on one chart block. */
function labelCommand(q: string, refs: Ref[], current: Canvas | null, focus: number, domain: Domain): { canvas: Canvas; text: string; focus: number } | null {
  if (!LABEL_WORD.test(q)) return null;
  const explicit = /\blabels?\b|\blabel (the|each|it|them)\b|\bon the (chart|bars?|graph|points?)\b/.test(q);
  // "Show the numbers for MLR by region" is a chart request, not a label toggle.
  if (!explicit && (refs.length || !/^\s*(and )?(please )?(can you |could you )?(add|show|put|turn on|include|display|give|remove|hide|drop|clear|turn off|take|get rid|lose|no more)\b/.test(q))) return null;
  const off = LABEL_OFF.test(q);
  if (!off && !LABEL_ON.test(q)) return null;
  if (!current?.blocks.length) return { canvas: current ?? { layout: "hero", blocks: [] }, text: "There's no chart on screen to label yet; ask for a chart first.", focus };
  const charts = current.blocks.map((b, i) => ({ b, i })).filter((x) => x.b.kind === "chart");
  if (!charts.length) return { canvas: current, text: "Nothing on screen is a chart, so there's nothing to label; the tiles and tables already show their values.", focus };
  const t = target(q, current.blocks.length, focus);
  let pick = t !== null ? charts.find((x) => x.i === t) : charts.find((x) => x.i === focus) ?? charts[charts.length - 1];
  if (!pick && t !== null) {
    const kind = current.blocks[t].kind;
    return { canvas: current, text: `The ${ordinal(t)} block is a ${kind === "kpi" ? "KPI tile" : kind}, which already shows its values; labels go on charts.`, focus };
  }
  pick = pick ?? charts[charts.length - 1];
  const block = pick.b as ChartBlock;
  const custom = (block.chart as CustomChart).kind === "custom" ? (block.chart as CustomChart) : null;
  const name = custom ? custom.spec.title : block.spec ? `${block.spec.unit ? `${block.spec.unit} ` : ""}${domain.METRICS[block.spec.metric]?.label ?? block.title}` : block.title.replace(/ — .*$/, "");
  const nice = custom ? name : name.replace(/^(.)(?=[a-z])/, (m) => m.toLowerCase()).replace(/\bmlr\b/i, "MLR");
  const what = /\bchart\b|\bgraph\b|\bplot\b/i.test(nice) ? nice : `${nice} chart`;
  if (custom?.spec.type === "table") return { canvas: current, text: `The ${what.replace(/ chart$/, "")} is a table, which already shows every value.`, focus: pick.i };
  if (custom?.spec.type === "heatmap" && off) return { canvas: current, text: "The heatmap's cell values are part of the chart, so they stay; I can make it a table instead.", focus: pick.i };
  const mode: LabelMode = /\b(last|latest|current|end(ing)?) (value|point|number|figure)s?\b/.test(q) ? "last" : /\b(max|peak|highest|high|extremes?)\b/.test(q) ? "max" : "all";
  const on = !off;
  const was = Boolean(block.labels ?? block.spec?.labels ?? (custom?.spec.labels));
  const set = <T extends object>(s: T): T => (on ? { ...s, labels: true, labelMode: mode } : { ...s, labels: false, labelMode: undefined });
  const chart = custom ? { ...custom, spec: set(custom.spec) } : "spec" in block.chart && (block.chart as ChartPayload).series ? { ...(block.chart as ChartPayload), spec: set((block.chart as ChartPayload).spec) } : block.chart;
  const next: ChartBlock = { ...block, chart, ...(block.spec ? { spec: set(block.spec) } : {}), labels: on, labelMode: on ? mode : undefined };
  const blocks = current.blocks.map((b, k) => (k === pick!.i ? next : b));
  const where = charts.length > 1 ? ` (the ${ordinal(pick.i)} block)` : "";
  const modeSay = mode === "last" ? "the latest value" : mode === "max" ? "the high and low points" : "values";
  const text = on ? (was ? `The ${what}${where} already shows values; now labelling ${modeSay}.` : `Added ${modeSay} to the ${what}${where}.`) : was ? `Removed the values from the ${what}${where}.` : `The ${what}${where} has no value labels to remove.`;
  return { canvas: { layout: current.layout, blocks }, text, focus: pick.i };
}

function norm(q: string): string {
  return ` ${q.toLowerCase().replace(/[’']/g, "'").replace(/[?.!;:]/g, " ")} `;
}
/** Metric, unit and facility named in a fragment, earliest metric first. */
function namedMetrics(domain: Domain, text: string): { metric: string; at: number }[] {
  return metricsIn(domain.METRICS, text);
}
type Ref = { metric: string; facility: string | null; unit: string | null };
function refsIn(domain: Domain, q: string): Ref[] {
  const global = domain.FACILITIES.filter((f) => new RegExp(`\\b${f.toLowerCase()}\\b`).test(domain.parseUnit(q, "command").q));
  const parts = q.split(/\band\b|\bvs\.?\b|\bversus\b|\bagainst\b|\bwith\b|\bnext to\b|\balongside\b|,|\bplus\b|\bthen\b/);
  const refs: Ref[] = [];
  for (const part of parts) {
    const hit = domain.parseUnit(` ${part} `, "command");
    const facs = domain.FACILITIES.filter((f) => new RegExp(`\\b${f.toLowerCase()}\\b`).test(hit.q));
    for (const { metric } of namedMetrics(domain, hit.q)) {
      if (refs.some((r) => r.metric === metric && r.unit === (hit.unit ?? null) && r.facility === (facs[0] ?? null))) continue;
      refs.push({ metric, facility: facs[0] ?? (global.length === 1 ? global[0] : null), unit: hit.unit ?? null });
    }
  }
  return refs;
}
function target(q: string, n: number, focus: number): number | null {
  for (const [re, f] of ORD) if (re.test(q)) return Math.max(0, Math.min(n - 1, f(n, focus)));
  return null;
}
const sideSpec = (domain: Domain, r: Ref): ChartSpec => ({
  ...defaultSpec(domain),
  metric: r.metric,
  facilities: r.facility ? [r.facility] : [],
  unit: r.unit,
  window: domain.id === "provider" ? 30 : 90,
  grain: domain.id === "provider" ? "day" : "week",
});

/** A block on screen as a chart spec, so it can be restyled. */
function specOf(b: Block, domain: Domain): ChartSpec | null {
  if (b.kind === "chart") return b.spec ?? null;
  if (b.kind === "kpi") return { ...sideSpec(domain, b), grain: "week" };
  if (b.kind === "table") return { ...defaultSpec(domain), metric: b.metric, groupBy: "campus", grain: "week" };
  return null;
}

/** Blank-canvas fallback for edits: the default chart. */
async function baseCanvas(live: LiveMetrics, current: Canvas | null): Promise<Canvas> {
  if (current?.blocks.length) return current;
  const b = await chartBlock(live, defaultSpec(live.domain));
  return { layout: "hero", blocks: b ? [b] : [] };
}

export function finish(blocks: Block[], layout?: Layout): Canvas {
  const kept = blocks.slice(-MAX_BLOCKS);
  return { layout: layout ?? autoLayout(kept), blocks: kept };
}

const LAYOUT_SAY: Record<Layout, string> = { hero: "headline view", split: "side by side", "grid-2x2": "a two-by-two grid", "tiles+chart": "tiles over a chart", "table+chart": "a table with a chart", board: "a board" };
const ordinal = (i: number) => ["first", "second", "third", "fourth", "fifth", "sixth"][i] ?? `#${i + 1}`;

/**
 * Composition requests, answered from live SQL. Null: not a composition
 * request, or one the composer can't build (the caller then tries the chart
 * engine or the agent-authored chart).
 */
export async function compose(live: LiveMetrics, sessionId: string, question: string): Promise<Composed | null> {
  const started = performance.now();
  if (!live.ready) return null;
  const domain = live.domain;
  const q = norm(question);
  if (ACTIONISH.test(q)) return null;
  const current = canvasFor(domain, sessionId);
  const focus = focusOf(domain, sessionId);
  const done = (op: string, text: string, canvas: Canvas, newFocus = -1): Composed => {
    const ms = Math.round(performance.now() - started);
    remember(domain, sessionId, canvas, newFocus, ms);
    return { text, canvas, ms, op };
  };
  const refs = refsIn(domain, q);

  // "Make it clearer": value labels and a legend on the chart in focus.
  if (CLEARER.test(q) && current) {
    // A long daily series is mostly noise: roll it up to weeks, then label it.
    const pick = pickChart(q, current, focus);
    const spec = pick && pick.b.kind === "chart" ? pick.b.spec : undefined;
    if (pick && spec && spec.grain === "day" && (spec.period || spec.window > 30)) {
      const next = await chartBlock(live, { ...spec, grain: "week", labels: true, legend: true, labelMode: "all" }, pick.b.id);
      if (next) {
        mark("router", "Clarity edit: weekly + labels + legend", { was: `${spec.window} days daily` });
        const blocks = current.blocks.map((b, k) => (k === pick.i ? { ...next, labels: true, legend: true } : b));
        return done("restyle", `On screen: ${next.describe}, rolled up to weekly with value labels and a legend, which smooths the daily noise. I can also narrow the period or break it out by ${domain.facilityLabel}.`, { layout: current.layout, blocks }, pick.i);
      }
    }
    const labelled = labelCommand(" add labels ", [], current, focus, domain);
    const withLegend = labelled && legendCommand(" add a legend ", labelled.canvas, labelled.focus, domain);
    if (withLegend) {
      mark("router", "Clarity edit: labels + legend", { question: q.trim().slice(0, 120) });
      const name = withLegend.text.replace(/^Added a legend to the /, "").replace(/\.$/, "");
      return done("labels", `On screen: the ${name}, now with value labels and a legend. If it's still not clear, I can change the chart type, shorten the period, or break it out by ${domain.facilityLabel}.`, withLegend.canvas, withLegend.focus);
    }
    if (labelled) return done("labels", labelled.text, labelled.canvas, labelled.focus);
  }

  // Legend on a chart block.
  const legended = legendCommand(q, current, focus, domain);
  if (legended) return done("legend", legended.text, legended.canvas, legended.focus);

  // Visual edits not supported: an honest answer, no chart change.
  const unsupported = unsupportedVisual(q, current);
  if (unsupported && current) {
    mark("router", "Visual edit not supported", { question: q.trim().slice(0, 120) });
    return done("unsupported", unsupported, current, focus);
  }

  // Value labels on a chart block.
  const labelled = labelCommand(q, refs, current, focus, domain);
  if (labelled) return done("labels", labelled.text, labelled.canvas, labelled.focus);

  // Clear the whole canvas: back to the default chart.
  if (CLEAR_ALL.test(q)) {
    const canvas = await baseCanvas(live, null);
    return done("clear", "On screen: a clean canvas with the default chart.", canvas);
  }

  // Remove one block.
  if (current?.blocks.length && REMOVE.test(q) && !refs.length) {
    const i = target(q, current.blocks.length, focus) ?? focus;
    const gone = current.blocks[i];
    const rest = current.blocks.filter((_, k) => k !== i);
    const canvas = rest.length ? finish(rest) : await baseCanvas(live, null);
    return done("remove", `Removed the ${ordinal(i)} block (${gone.title || "insight"}); ${canvas.blocks.length} left on screen.`, canvas);
  }

  // Storylines / overview / KPIs / dashboard.
  if (STORY.test(q) && !RANK.test(q) && !TARGETED.test(q) && !ADD.test(q)) {
    const named = refs.length ? (await Promise.all(refs.map((r) => kpiBlock(live, r.metric, r.facility, r.unit, undefined, "sm")))).filter((k): k is KpiBlock => Boolean(k)) : [];
    const tiles = named.length ? named : await storylineKpis(live, "sm");
    if (!tiles.length) return null;
    const dashboard = /\bdashboard\b|\bwith a chart\b|\bplus a chart\b/.test(q);
    const asTiles = /\btiles?\b|\bkpis?\b|\bscore ?card\b/.test(q) && !dashboard;
    const lead = tiles[0];
    const needChart = !asTiles || tiles.length === 5 || tiles.length === 1;
    const leadChart = needChart ? await chartBlock(live, { ...sideSpec(domain, lead), grain: "week", window: domain.windowMax }, `c-lead-${lead.metric}`) : null;
    let blocks: Block[] = tiles;
    if (needChart) blocks = leadChart ? [...tiles, leadChart] : tiles;
    const canvas = finish(blocks, tiles.length === 4 && blocks.length === 4 ? "grid-2x2" : undefined);
    const what = named.length ? `${tiles.length} KPI tile${tiles.length === 1 ? "" : "s"}` : `the ${tiles.length} storylines as tiles`;
    const worst = tiles.filter((t) => t.bad).map((t) => t.title.replace(/ · .*$/, ""));
    return done("tiles", `On screen: ${what}${blocks.length > tiles.length ? `, with ${lead.title.replace(/ · .*$/, "")} charted below` : ""}.${worst.length ? ` Moving the wrong way: ${worst.slice(0, 3).join(", ")}.` : ""}`, canvas, blocks.length - 1);
  }

  // Rank campuses / regions / units in a table.
  const byUnit = domain.rx.byUnit.test(q) || /\b(units|lines of business|lobs|products)\b/.test(q);
  const byFac = /\b(campus(es)?|regions?|facilit(y|ies)|sites|markets)\b/.test(q);
  if (RANK.test(q) || (TABLE.test(q) && (byFac || byUnit) && !/\bpie|scatter|heat ?map|stacked\b/.test(q))) {
    const base = refs[0] ?? (() => {
      const b = current?.blocks[focus];
      const s = b ? specOf(b, domain) : null;
      return s ? { metric: s.metric, facility: s.facilities.length === 1 ? s.facilities[0] : null, unit: s.unit } : { metric: domain.defaultMetric, facility: null, unit: null };
    })();
    const by = byUnit && !byFac ? "unit" : "facility";
    const chartSpec: ChartSpec = { ...defaultSpec(domain), metric: base.metric, facilities: [], unit: by === "facility" ? base.unit : null, groupBy: by === "facility" ? "campus" : "unit", grain: "week", window: domain.windowMax };
    // The table and its chart are independent queries: run them together.
    const [table, chart] = await Promise.all([rankBlock(live, base.metric, by, base.facility, by === "facility" ? base.unit : null), chartBlock(live, chartSpec, `c-rank-${base.metric}`)]);
    if (!table) return null;
    const canvas = finish(chart ? [table, chart] : [table]);
    const top = table.rows[0];
    const rest = table.rows.slice(1).map((r) => `${r.label} ${r.display}`).join(", ");
    return done("rank", `On screen: ${base.unit && by === "facility" ? `${base.unit} ` : ""}${domain.METRICS[base.metric].label} ranked by ${by === "facility" ? domain.facilityLabel : domain.unitLabel}, worst first. ${top.label} is worst at ${top.display}, then ${rest}.`, canvas, 1);
  }

  // Block-targeted edits: "make the second one a weekly bar", or any restyle when several charts are up.
  // Shapes the live-SQL engine cannot draw (pie, table, scatter, area ...) go to chart authoring instead.
  const AUTHOR_SHAPE = /\b(pie|donut|doughnut|scatter|heat ?map|table|histograms?|area)\b/;
  const multi = (current?.blocks.filter((b) => b.kind === "chart" || b.kind === "kpi").length ?? 0) >= 2;
  const shapeBlock = current?.blocks[target(q, current.blocks.length, focus) ?? focus];
  const isCustom = shapeBlock?.kind === "chart" && (shapeBlock.chart as CustomChart).kind === "custom";
  if (current?.blocks.length && AUTHOR_SHAPE.test(q) && !refs.length && !isCustom) return null;
  if (current?.blocks.length && (TARGETED.test(q) || (multi && /\b(make|turn|switch|change|show|convert)\b.*\b(it|that|this)\b/.test(q))) && refs.length <= 1) {
    const i = target(q, current.blocks.length, focus) ?? focus;
    const block = current.blocks[i];
    const stripped = q.replace(TARGETED, " ").replace(/\b(one|it|that|this)\b/g, " ");
    let next: Block | null = null;
    if (block.kind === "chart" && block.chart && (block.chart as CustomChart).kind === "custom") {
      const r = retypeCustom(`make it ${stripped}`, block.chart as CustomChart, domain);
      if (r) next = { ...block, chart: r.chart, title: r.chart.spec.title, describe: `custom ${r.chart.spec.type} "${r.chart.spec.title}"` };
    } else {
      const spec = specOf(block, domain);
      const edited = spec ? parseChartCommand(`${TYPE_CHANGE.test(q) ? "make it " : "show "}${stripped}`, spec, domain) : null;
      if (edited) next = await chartBlock(live, edited, block.id);
    }
    if (!next) return null;
    if (block.kind === "chart" && next.kind === "chart" && block.spec && next.spec && JSON.stringify(block.spec) === JSON.stringify(next.spec)) {
      return done("unchanged", `Nothing changed: the ${ordinal(i)} block is already ${next.describe}.`, current, i);
    }
    const blocks = current.blocks.map((b, k) => (k === i ? next! : b));
    const canvas = { layout: current.layout, blocks };
    return done("restyle", `On screen: the ${ordinal(i)} block is now ${next.describe}.`, canvas, i);
  }

  // Side by side / compare two metrics.
  if (SIDE.test(q) && refs.length >= 2) {
    const blocks = (await Promise.all(refs.slice(0, 4).map((r, k) => chartBlock(live, sideSpec(domain, r), `c-side-${k}-${r.metric}`)))).filter((b): b is ChartBlock => Boolean(b));
    if (blocks.length < 2) return null;
    const canvas = finish(blocks, blocks.length === 4 ? "grid-2x2" : "split");
    return done("side", `On screen: ${blocks.map((b) => b.title.replace(/ — .*$/, "")).join(" and ")} side by side.`, canvas, blocks.length - 1);
  }

  // Add a block to what is on screen.
  if (ADD.test(q) && refs.length) {
    const base = await baseCanvas(live, current);
    const asKpi = /\b(tile|kpi|number)\b/.test(q);
    const added = (await Promise.all(refs.slice(0, 3).map((r) => (asKpi ? kpiBlock(live, r.metric, r.facility, r.unit, undefined, "sm") : chartBlock(live, sideSpec(domain, r)))))).filter((b): b is KpiBlock | ChartBlock => Boolean(b));
    if (!added.length) return null;
    const canvas = finish([...base.blocks.filter((b) => b.kind !== "cards"), ...added, ...base.blocks.filter((b) => b.kind === "cards")]);
    return done("add", `Added ${added.map((b) => b.title.replace(/ — .*$| · .*$/, "")).join(" and ")}; the screen is now ${LAYOUT_SAY[canvas.layout]} with ${canvas.blocks.length} blocks.`, canvas, canvas.blocks.indexOf(added[added.length - 1]));
  }
  return null;
}

/** "Add a pie of …" / "make the second one a scatter of …": where an authored block goes. */
export function placement(domain: Domain, sessionId: string, question: string): { mode: "replace-all" } | { mode: "append" } | { mode: "replace"; index: number } {
  const q = norm(question);
  const current = canvasFor(domain, sessionId);
  if (!current?.blocks.length) return { mode: "replace-all" };
  if (TARGETED.test(q)) return { mode: "replace", index: target(q, current.blocks.length, focusOf(domain, sessionId)) ?? 0 };
  if (ADD.test(q)) return { mode: "append" };
  return { mode: "replace-all" };
}

/** Put one block on the canvas according to a placement. */
export function place(domain: Domain, sessionId: string, block: Block, where: ReturnType<typeof placement>, extra: Block[] = []): Canvas {
  const current = canvasFor(domain, sessionId);
  if (where.mode === "replace" && current) {
    const blocks = current.blocks.map((b, k) => (k === where.index ? { ...block, id: b.id } : b));
    return remember(domain, sessionId, { layout: current.layout, blocks }, where.index);
  }
  if (where.mode === "append" && current) {
    const canvas = finish([...current.blocks.filter((b) => b.kind !== "cards"), block, ...current.blocks.filter((b) => b.kind === "cards")]);
    return remember(domain, sessionId, canvas, canvas.blocks.indexOf(block));
  }
  const blocks = [...extra, block];
  return remember(domain, sessionId, finish(blocks), blocks.length - 1);
}

/** A metric chart answer (fast path / chart command): headline KPI + chart when it is one line. `kpi`: a KPI query already started in parallel. */
export async function metricCanvas(live: LiveMetrics, sessionId: string, chart: ChartBlock, ms = 0, kpi?: Promise<KpiBlock | null>): Promise<Canvas> {
  const domain = live.domain;
  const spec = chart.spec;
  const single = chart.chart && "series" in chart.chart ? (chart.chart as ChartPayload).series.length === 1 : true;
  const scope = spec ? { facility: spec.facilities.length === 1 ? spec.facilities[0] : null, unit: spec.unit } : null;
  const k = spec && single ? await (kpi ?? kpiBlock(live, spec.metric, scope!.facility, scope!.unit)) : null;
  const blocks: Block[] = k ? [k, chart] : [chart];
  return remember(domain, sessionId, finish(blocks), blocks.length - 1, ms);
}

/** Agent answer: insight sentence + the chart of the metric it named (or the chart already on screen). */
export function agentCanvas(live: LiveMetrics, sessionId: string, answerText: string, chart: ChartBlock | null, keepScreen = true): Canvas {
  const domain = live.domain;
  const current = canvasFor(domain, sessionId);
  const onScreen = current?.blocks[focusOf(domain, sessionId)];
  const keep = chart ?? (keepScreen && onScreen && onScreen.kind === "chart" ? { ...onScreen, src: onScreen.src } : null);
  // On its own (keepScreen off), the screen shows the agent's whole answer, not a one-line insight.
  const text = textBlock(keepScreen ? insight(answerText) : answerText.replace(/\s+/g, " ").trim());
  const blocks: Block[] = keep ? [text, keep] : [text];
  return remember(domain, sessionId, finish(blocks, "hero"), blocks.length - 1);
}

/** Action item: cards appended to the current canvas, as a board. */
export async function actionCanvas(live: LiveMetrics, sessionId: string, card: Card): Promise<Canvas> {
  const domain = live.domain;
  const current = await baseCanvas(live, canvasFor(domain, sessionId));
  const existing = current.blocks.find((b): b is CardsBlock => b.kind === "cards" && b.id === "cards-actions");
  const cards: CardsBlock = { kind: "cards", id: "cards-actions", title: "Action items", src: "ai_complete", describe: "", cards: [...(existing?.cards ?? []), card] };
  cards.describe = `${cards.cards.length} action item card${cards.cards.length === 1 ? "" : "s"}`;
  const others = current.blocks.filter((b) => b.kind !== "cards").slice(-3);
  return remember(domain, sessionId, finish([...others, cards], "board"));
}

/** Wrap-up: headline KPI, decisions, action items and a watch list. */
export async function wrapCanvas(live: LiveMetrics, sessionId: string, w: { summary: string; decisions: string[]; actionItems: { owner: string; item: string; due_date: string }[] }): Promise<Canvas> {
  const domain = live.domain;
  const stories = await storylineKpis(live);
  // Lead with what this meeting discussed: the headline tile on screen, else the first storyline.
  const discussed = canvasFor(domain, sessionId)?.blocks.find((b): b is KpiBlock => b.kind === "kpi");
  const lead = discussed ?? stories[0];
  const dueText = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" }) : iso);
  const blocks: Block[] = [];
  if (lead) blocks.push(lead);
  blocks.push({ kind: "cards", id: "cards-decisions", title: "Decisions", src: "ai_complete", describe: `${w.decisions.length} decisions`, cards: (w.decisions.length ? w.decisions : ["No decisions recorded."]).map((d) => ({ t: "", h: "Decision", b: d })) });
  blocks.push({ kind: "cards", id: "cards-actions", title: "Action items", src: "ai_complete", describe: `${w.actionItems.length} action items`, cards: w.actionItems.length ? w.actionItems.map((a) => ({ t: "act", h: `${a.owner} · due ${dueText(a.due_date)}`, b: a.item })) : [{ t: "", h: "None", b: "No action items assigned." }] });
  const watch = stories
    .filter((k) => k !== lead && k.title !== lead?.title && k.bad)
    .map((k) => ({ t: "watch" as const, h: k.title.replace(/ · (this week|QTD.*)$/, ""), b: `${k.priorDisplay} → ${k.display}` }));
  if (watch.length) blocks.push({ kind: "cards", id: "cards-watch", title: "Watch list", src: "sql", describe: `${watch.length} watch items`, cards: watch });
  return remember(domain, sessionId, { layout: "board", blocks });
}
