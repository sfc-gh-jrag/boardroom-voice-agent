import type { AgentChartResult, AgentRunResult } from "./agent.js";
import { fitSpec, toCells, type CustomChart, type CustomType } from "./author.js";
export { SPECIAL } from "./author.js";
import { autoLayout, customBlock, MAX_BLOCKS, textBlock, type Block, type Canvas, type Card, type KpiBlock, type Layout, type VegaBlock } from "./canvas.js";
import type { Domain } from "./domains.js";

/**
 * Agent-authored canvases. Agent runs ask the Cortex Agent to propose the room
 * screen after its spoken answer as a fenced ```canvas {json}``` block. The
 * block only references data (a system_execute_sql result or a Data to Chart
 * spec from the same run) plus small inline values; we validate it strictly
 * and bind the rows ourselves. Anything invalid means the app composes the
 * screen as before.
 */

export const CANVAS_ASK =
  "After your spoken answer, append on a new line a fenced block that starts with ```canvas and holds one JSON object proposing the room screen (it is not read aloud): " +
  '{"layout": "hero|split|grid-2x2|tiles+chart|table+chart|board", "blocks": [...]} with at most 4 blocks. Block kinds: ' +
  '{"kind": "text", "text": "one insight sentence"}; ' +
  '{"kind": "kpi", "title": "short label", "value": "display value like 412 h or 91.8%", "delta": "+18% vs last week", "bad": true}; ' +
  '{"kind": "cards", "title": "short title", "cards": [{"h": "heading", "b": "one sentence"}]}; ' +
  '{"kind": "chart", "sql_result": 0, "type": "line|bar|grouped|stacked|scatter|pie|heatmap|table", "x": "COLUMN", "y": "COLUMN", "series": "COLUMN (grouped/stacked/multi-line only)", "value": "COLUMN (heatmap only)", "title": "short title", "labels": false}; ' +
  '{"kind": "chart", "type": "vega", "chart_result": 0} for a chart you built with data_to_chart. ' +
  "sql_result is the 0-based index of your system_execute_sql calls in this answer and the columns must be exact column names from that result. " +
  "Never stack rates, percents or averages. Prefer a chart that shows the driver next to one text insight; use type table only for a result of at most 12 rows and never for a mixed list of metrics.";


const LAYOUTS: Layout[] = ["hero", "split", "grid-2x2", "tiles+chart", "table+chart", "board"];
const TYPES: Record<string, CustomType> = { line: "line", bar: "bar", grouped: "bar", stacked: "stacked_bar", stacked_bar: "stacked_bar", scatter: "scatter", pie: "pie", heatmap: "heatmap", table: "table" };
const MAX_ROWS = 500;
const MAX_VEGA_ROWS = 5000;
const MAX_VEGA_BYTES = 400_000;
let seq = 0;

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : null);
class Invalid extends Error {}
const need = <T>(v: T | null | undefined, why: string): T => {
  if (v === null || v === undefined) throw new Invalid(why);
  return v;
};

// ---------- Vega-Lite sanitizer ----------

const DROP = new Set(["usermeta", "href", "url", "bind", "on", "config", "autosize", "width", "height", "background", "padding", "$schema", "loader", "signals", "tooltip"]);

/** Inline data only, no links, bindings or event handlers, bounded size. Null when unsafe or empty. */
export function sanitizeVega(input: Record<string, unknown>): Record<string, unknown> | null {
  let rows = 0;
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 40) throw new Invalid("spec too deep");
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (!v || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (DROP.has(k)) continue;
      if (k === "values" && Array.isArray(x)) rows += x.length;
      out[k] = walk(x, depth + 1);
    }
    return out;
  };
  try {
    const spec = walk(input, 0) as Record<string, unknown>;
    if (!rows || rows > MAX_VEGA_ROWS || JSON.stringify(spec).length > MAX_VEGA_BYTES) return null;
    if (!spec.mark && !spec.layer && !spec.concat && !spec.hconcat && !spec.vconcat && !spec.facet && !spec.repeat) return null;
    return spec;
  } catch {
    return null;
  }
}

const titleOf = (spec: Record<string, unknown>): string => {
  const t = spec.title as unknown;
  const s = typeof t === "string" ? t : t && typeof t === "object" ? String((t as { text?: unknown }).text ?? "") : "";
  return s.slice(0, 120);
};

export function vegaBlock(chart: AgentChartResult, title?: string): VegaBlock | null {
  const spec = sanitizeVega(chart.spec);
  if (!spec) return null;
  const t = title || titleOf(spec) || "Agent chart";
  const mark = typeof spec.mark === "string" ? spec.mark : (spec.mark as { type?: string } | undefined)?.type ?? "layered";
  return { kind: "vega", id: `v-${++seq}`, title: t, src: "data_to_chart", describe: `Data to Chart ${mark} "${t}"`, spec };
}

// ---------- the agent's canvas ----------

function kpi(b: Record<string, unknown>): KpiBlock {
  const delta = str(b.delta, 60) ?? "";
  const dir = /^\s*[+▲↑]|\bup\b/i.test(delta) ? "up" : /^\s*[-−▼↓]|\bdown\b/i.test(delta) ? "dn" : "fl";
  return {
    kind: "kpi", id: `k-${++seq}`, title: need(str(b.title, 80), "kpi title"), src: "agent", describe: `kpi "${str(b.title, 80)}"`,
    metric: "", facility: null, unit: null, value: 0, prior: null, delta: null,
    display: need(str(b.value, 24), "kpi value"), priorDisplay: "", deltaText: delta, dir, bad: b.bad === true, spark: [],
  };
}

function chart(b: Record<string, unknown>, run: AgentRunResult, domain: Domain, question: string): Block {
  if (b.type === "vega" || b.chart_result !== undefined) {
    const i = Number(b.chart_result ?? 0);
    const c = need(Number.isInteger(i) ? run.chartResults[i] : undefined, `chart_result ${b.chart_result} not in this run`);
    return need(vegaBlock(c, str(b.title, 120) ?? undefined), "vega spec rejected by sanitizer");
  }
  const type = need(TYPES[String(b.kind === "table" ? "table" : b.type)], `chart type ${String(b.type)}`);
  // The agent's index can count tool calls differently: if its result lacks the
  // named columns, bind the run's (last) result that has all of them.
  const named = ["x", "y", "series", "value"].map((k) => b[k]).filter((v): v is string => typeof v === "string" && v !== "").map((v) => v.toLowerCase());
  const fits = (r: AgentRunResult["sqlResults"][number] | undefined) => Boolean(r?.ok && r.rows.length && named.every((n) => r.columns.some((c) => c.name.toLowerCase() === n)));
  const asked = Number(b.sql_result);
  const i = fits(run.sqlResults[asked]) ? asked : run.sqlResults.map((r, k) => (fits(r) ? k : -1)).filter((k) => k >= 0).pop() ?? asked;
  const r = need(Number.isInteger(i) ? run.sqlResults[i] : undefined, `sql_result ${String(b.sql_result)} not in this run`);
  if (!r.ok || !r.columns.length || !r.rows.length) throw new Invalid(`sql_result ${i} has no rows`);
  const names = r.columns.map((c) => c.name);
  const col = (k: string, required: boolean): string | undefined => {
    if (b[k] === undefined || b[k] === null || b[k] === "") {
      if (required) throw new Invalid(`${k} missing`);
      return undefined;
    }
    return need(names.find((n) => n.toLowerCase() === String(b[k]).toLowerCase()), `column ${String(b[k])} not in sql_result ${i}`);
  };
  const table = type === "table";
  const x = col("x", !table);
  const y = col("y", !table);
  const series = col("series", type === "stacked_bar" || b.type === "grouped");
  const value = col("value", type === "heatmap");
  const rows = toCells(r.columns, r.rows.slice(0, MAX_ROWS));
  if (table && rows.length > 12) throw new Invalid(`table of ${rows.length} rows is too long for the room screen`);
  // fitSpec checks the types and turns stacked rates into side-by-side bars.
  const spec = fitSpec({ type, x, y, series, value, title: str(b.title, 120) ?? question, labels: b.labels === true }, r.columns, rows, question, domain);
  if (!table && spec.type === "table") throw new Invalid(`columns don't fit a ${String(b.type)} chart`);
  const custom: CustomChart = { kind: "custom", spec, columns: r.columns, rows };
  return customBlock(custom, question, "agent");
}

/** The agent's canvas, bound to this run's data; or why it was rejected. */
export function authoredCanvas(run: AgentRunResult, domain: Domain, question: string): { canvas: Canvas } | { error: string } {
  if (run.canvasError) return { error: run.canvasError };
  const raw = run.canvasRaw as { layout?: unknown; blocks?: unknown } | undefined;
  if (!raw) return { error: "no canvas block" };
  try {
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.blocks)) throw new Invalid("not {layout, blocks}");
    const layout = need(LAYOUTS.find((l) => l === raw.layout), `layout ${String(raw.layout)}`);
    if (!raw.blocks.length || raw.blocks.length > MAX_BLOCKS) throw new Invalid(`${raw.blocks.length} blocks`);
    const blocks: Block[] = raw.blocks.map((x): Block => {
      const b = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
      switch (b.kind) {
        case "text":
          return textBlock(need(str(b.text, 400), "text"), "agent");
        case "kpi":
          return kpi(b);
        case "cards": {
          const cards = Array.isArray(b.cards) ? b.cards.slice(0, 6) : [];
          const list: Card[] = cards.map((c: any) => ({ t: "", h: need(str(c?.h, 80), "card h"), b: need(str(c?.b, 240), "card b") }));
          if (!list.length) throw new Invalid("no cards");
          return { kind: "cards", id: `cards-${++seq}`, title: need(str(b.title, 80), "cards title"), src: "agent", describe: `${list.length} cards`, cards: list };
        }
        case "chart":
        case "table":
          return chart(b, run, domain, question);
        default:
          throw new Invalid(`block kind ${String(b.kind)}`);
      }
    });
    // A layout that needs a chart or table it doesn't have reads wrong: use the app's.
    const has = (k: Block["kind"]) => blocks.some((b) => b.kind === k);
    const fits = layout === "tiles+chart" ? has("kpi") && (has("chart") || has("vega")) : layout === "table+chart" ? blocks.length >= 2 : layout === "hero" ? blocks.length <= 2 : true;
    // Hero gives the second cell the wide side: the chart goes there, the insight first.
    if (layout === "hero" && blocks.length === 2 && blocks[1].kind === "text") blocks.reverse();
    // tiles+chart gives the last cell the full-width row: that is the chart's.
    const ci = blocks.findIndex((b) => b.kind === "chart" || b.kind === "vega");
    if (layout === "tiles+chart" && ci >= 0 && ci !== blocks.length - 1) blocks.push(...blocks.splice(ci, 1));
    return { canvas: { layout: fits ? layout : autoLayout(blocks), blocks } };
  } catch (error) {
    if (error instanceof Invalid) return { error: error.message };
    throw error;
  }
}

/** Fallback for a Data to Chart answer with no usable canvas block: insight + the agent's chart. */
export function vegaCanvas(run: AgentRunResult, text: string): Canvas | null {
  const v = run.chartResults.length ? vegaBlock(run.chartResults[run.chartResults.length - 1]) : null;
  if (!v) return null;
  const m = text.match(/^(.{20,240}?[.!?])(\s|$)/);
  const blocks: Block[] = text ? [textBlock((m ? m[1] : text.slice(0, 240)).trim(), "agent"), v] : [v];
  return { layout: "hero", blocks };
}
