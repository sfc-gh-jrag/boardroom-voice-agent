// Snowy exec room: free-flow canvas (Snowy lays out the screen per request), with a
// compact transcript / action rail and a caption strip.
//
// Voice: openai-gpt-live-1 over WebRTC (POST /api/session). Its client
// delegations (session.delegation.created) go to /api/delegate, which tries the
// in-memory fast path, action items and wrap-up before the Cortex Agent:
//   progress -> session.thinking.append    (quiet context, not spoken)
//   answer   -> session.commentary.append  (the model says it in its own words)
// Typed fallback: /api/fast first (milliseconds), else /api/ask (agent).
import { archLocal, archNames, archQuestion, archSession, archTab } from "/arch.js";

const EVENTS = {
  outputDelta: "session.output_transcript.delta",
  inputDelta: "session.input_transcript.delta",
  delegationCreated: "session.delegation.created",
  thinkingAppend: "session.thinking.append",
  commentaryAppend: "session.commentary.append",
};
const TRANSCRIPT_IDLE_MS = 900;
const ICE_GATHER_MS = 2000;
// Anywhere in the turn; accepts common mis-transcriptions of "Snowy".
const WAKE = /\b(?:snowy|snowie|snowey|snowee|snoey|snowi|snow[\s-]?(?:e|y)|hey,?\s+snow)\b/i;
const wakeMatch = (text) => text.match(WAKE)?.[0] ?? null;
// A turn this soon after Snowy last spoke counts as a follow-up, no wake word needed.
const FOLLOW_UP_MS = 45_000;
// TODO(wake word): this is a transcript-text stub; it only works after the
// voice model has already heard the turn. For a real gate, run an on-device
// detector in an AudioWorklet and unmute the mic only after "Hey Snowy":
//   - openWakeWord: Apache-2.0 code, custom "hey snowy" model trainable, but
//     pretrained models are CC BY-NC-SA (non-commercial) - check before use.
//   - Picovoice Porcupine: Web SDK, custom keyword in minutes, needs an
//     AccessKey and a commercial licence beyond the free tier.

const $ = (id) => document.getElementById(id);
const ui = {
  status: $("status"),
  call: $("call"),
  ptt: $("ptt"),
  wake: $("wake"),
  handsfree: $("handsfree"),
  reset: $("reset"),
  resetDialog: $("reset-dialog"),
  refreshBtn: $("refresh-data"),
  refreshDialog: $("refresh-dialog"),
  dataStatus: $("data-status"),
  resetAll: $("reset-all"),
  theme: $("theme"),
  transcript: $("transcript"),
  answer: $("answer"),
  // Draw targets: swapped to the block being drawn by drawInto().
  chart: document.createElement("div"),
  chartTitle: document.createElement("span"),
  chartMeta: document.createElement("span"),
  canvas: $("canvas"),
  ctag: $("ctag"),
  ask: $("ask"),
  q: $("q"),
  speak: $("speak"),
  guide: $("guide"),
  actions: $("actions"),
  wrapup: $("wrapup"),
  decisionsWrap: $("decisions-wrap"),
  decisions: $("decisions"),
  summary: $("summary"),
  audio: $("remote-audio"),
};

let sessionId = "";
function newSession() {
  sessionId = crypto.randomUUID();
  $("session").textContent = `Session ${sessionId.slice(0, 8)}`;
  archSession(sessionId);
}
newSession();
// Provider (hospital ops room) or payer (health plan QBR); every request carries it.
let domain = localStorage.getItem("snowy-domain") === "payer" ? "payer" : "provider";
const DOMAIN_TEXT = {
  provider: {
    title: "Executive Operations Room",
    sub: "Executive operations room",
    placeholder: "Type a question, e.g. How's ED boarding at West campus this week?",
    actions: 'None yet. Try "Snowy, assign the CNO a falls huddle by Friday."',
    glance: "Operations at a glance",
  },
  payer: {
    title: "Health Plan Executive QBR",
    sub: "Cascadia Health Plan · Executive QBR",
    placeholder: "Type a question, e.g. What's Medicare Advantage MLR this quarter?",
    actions: 'None yet. Try "Snowy, assign the VP of Stars a breast screening outreach plan by Friday."',
    glance: "Plan performance at a glance",
  },
};
let config = { metrics: {} };
// Everyone in the room shares one mic: user turns are labeled "Room".
const speaker = "Room";
/** Conversation as the agent sees it (user / assistant). */
const turns = [];
let call = null;
let eventSeq = 0;
const nextEventId = (kind) => `snowy_${kind}_${Date.now().toString(36)}_${++eventSeq}`;

// ---------- theme (light default) ----------
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  ui.theme.textContent = theme === "dark" ? "Light" : "Dark";
  localStorage.setItem("snowy-theme", theme);
  window.dispatchEvent(new Event("snowy-theme"));
}
applyTheme(localStorage.getItem("snowy-theme") === "dark" ? "dark" : "light");
ui.theme.onclick = () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");

function setStatus(state, text) {
  document.body.dataset.state = state;
  ui.status.textContent = text;
  if (state === "thinking") {
    if (/Checking Snowflake/i.test(text)) document.body.dataset.deep = "1";
    setOrb("thinking");
  } else {
    delete document.body.dataset.deep;
    if (document.body.dataset.orb === "thinking") setOrb("idle");
  }
}

// ---------- Snowy penguin (bottom bar): idle | listening | thinking | composing | speaking | action | error ----------
// composing/action/error are short beats; a state requested during one waits for it to end.
let orbTimer = 0;
let beatUntil = 0;
let afterBeat = null;
const BEATS = { composing: 1200, action: 1500, error: 900 };
function setOrb(state, holdMs = 0) {
  if (!BEATS[state] && Date.now() < beatUntil) {
    afterBeat = [state, holdMs];
    return;
  }
  clearTimeout(orbTimer);
  document.body.dataset.orb = state;
  $("orb-label").textContent = state;
  if (BEATS[state]) {
    beatUntil = Date.now() + BEATS[state];
    afterBeat = null;
    orbTimer = setTimeout(() => {
      beatUntil = 0;
      const next = afterBeat;
      afterBeat = null;
      if (next) setOrb(...next);
      else setOrb(document.body.dataset.state === "thinking" ? "thinking" : "idle");
    }, BEATS[state]);
  } else if (holdMs) orbTimer = setTimeout(() => setOrb(document.body.dataset.state === "thinking" ? "thinking" : "idle"), holdMs);
}
// Debug hook: window.__setMascot("listening") / ("thinking", true) for the magnifier.
window.__setMascot = (state, deep) => {
  if (deep !== undefined) deep ? (document.body.dataset.deep = "1") : delete document.body.dataset.deep;
  setOrb(state);
};
function showYou(text) {
  $("cap-you-t").textContent = text;
}

// ---------- transcript ----------
function clearEmpty(list) {
  list.querySelector(".empty")?.remove();
}
function addLine(who, text, { cls = "", source = "" } = {}) {
  clearEmpty(ui.transcript);
  const div = document.createElement("div");
  div.className = `line ${who === "Snowy" ? "snowy" : ""} ${cls}`;
  const head = document.createElement("div");
  head.className = "who";
  head.textContent = who;
  if (source) {
    const s = document.createElement("span");
    s.className = "src";
    s.textContent = source;
    head.append(s);
  }
  const body = document.createElement("div");
  body.textContent = text;
  div.append(head, body);
  ui.transcript.append(div);
  ui.transcript.scrollTop = ui.transcript.scrollHeight;
  if (who && who !== "Snowy" && text) showYou(text);
  return div;
}
function note(text) {
  addLine("", text, { cls: "note" }).querySelector(".who").remove();
}
// ---------- client diagnostics -> POST /api/diag (server caps 1/s per session) ----------
const diagQueue = [];
let diagBusy = false;
function diag(kind, data) {
  if (diagQueue.length < 20) diagQueue.push({ kind, data });
  if (diagBusy) return;
  diagBusy = true;
  const pump = () => {
    const next = diagQueue.shift();
    if (!next) return void (diagBusy = false);
    postJson("/api/diag", { sessionId, ...next }).catch(() => undefined).finally(() => setTimeout(pump, 1100));
  };
  pump();
}
const snip = (t) => String(t ?? "").slice(0, 80);
let toastTimer;
function toast(text) {
  let el = document.querySelector(".wake-toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "wake-toast";
    el.setAttribute("role", "status");
    document.body.append(el);
  }
  el.textContent = text;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3500);
}

function persist(who, text) {
  postJson("/api/transcript", { sessionId, speaker: who, text }).catch((e) => console.warn("Transcript not saved", e));
}

async function postJson(url, body) {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domain, ...body }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || `${url} failed (${response.status})`), { status: response.status });
  return data;
}

// ---------- chart (plain SVG) ----------
const SVG = "http://www.w3.org/2000/svg";
function el(name, attrs = {}, text) {
  const node = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = text;
  return node;
}
function fmt(value, kind) {
  if (kind === "pct") return config.domain === "payer" ? `${value.toFixed(value >= 20 ? 0 : 1)}%` : `${Math.round(value)}%`;
  if (kind === "usd") return value >= 1e6 ? `$${(value / 1e6).toFixed(1)}M` : `$${Math.round(value / 1000)}K`;
  if (kind === "usd_unit") return `$${Math.round(value).toLocaleString()}`;
  if (kind === "members") return value >= 1e6 ? `${(value / 1e6).toFixed(2)}M` : `${Math.round(value / 1000)}K`;
  if (kind === "per1000" || kind === "score") return value.toFixed(1);
  if (kind === "seconds") return `${Math.round(value)} s`;
  if (kind === "hours") return `${value.toFixed(1)}h`;
  return String(Math.round(value));
}
// ---------- value labels ("add labels") ----------
let LBL = { on: false, mode: "all" };
const labelsFrom = (payload, block) => ({ on: Boolean(block?.labels ?? payload?.spec?.labels), mode: block?.labelMode ?? payload?.spec?.labelMode ?? "all", legend: block?.legend ?? payload?.spec?.legend });
/** Draws value labels, skipping any that would overlap one already placed. */
function labeller(svg) {
  const placed = [];
  return (x, y, text, { anchor = "middle", cls = "dl" } = {}) => {
    const w = String(text).length * 7.2 + 4;
    const x0 = anchor === "middle" ? x - w / 2 : anchor === "end" ? x - w : x;
    const b = { x0, x1: x0 + w, y0: y - 12, y1: y + 3 };
    if (placed.some((p) => b.x0 < p.x1 && b.x1 > p.x0 && b.y0 < p.y1 && b.y1 > p.y0)) return false;
    placed.push(b);
    svg.append(el("text", { class: `label value ${cls}`, x, y, "text-anchor": anchor }, text));
    return true;
  };
}
/** Which points get a label: all (up to 20 points), else last + max + min; "last"/"max" modes narrow it. */
function labelIdx(vals, mode) {
  const idx = vals.map((v, i) => (v === null || v === undefined ? -1 : i)).filter((i) => i >= 0);
  if (!idx.length) return new Set();
  if (mode === "all" && idx.length <= 20) return new Set(idx);
  const last = idx[idx.length - 1];
  if (mode === "last") return new Set([last]);
  const max = idx.reduce((a, i) => (vals[i] > vals[a] ? i : a), idx[0]);
  const min = idx.reduce((a, i) => (vals[i] < vals[a] ? i : a), idx[0]);
  return new Set(mode === "max" ? [max, min] : [last, max, min]);
}
/** Rates and averages don't add up: no stacked totals. */
const additiveY = (spec) => spec.unit !== "pct" && !/pct|rate|ratio|avg|average|percent|mean|per_?1000|pmpm/i.test(spec.y ?? "");
function mondayOf(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
/** Several lines or bar groups, from a chart command: {spec, title, subtitle, kind, series: [{label, points}]}. */
function drawMulti(chart) {
  const kind = chart.kind ?? config.metrics[chart.metric]?.kind ?? "count";
  const lines = chart.series.filter((s) => s.points.length);
  ui.chartTitle.textContent = chart.title;
  ui.chartMeta.textContent = `${chart.subtitle} · ${lines.length} series`;
  const dates = [...new Set(lines.flatMap((s) => s.points.map((p) => p.date)))].sort();
  if (!dates.length) return ui.chart.replaceChildren();
  const bar = chart.spec?.type === "bar";
  const box = ui.chart.getBoundingClientRect();
  const W = Math.max(240, box.width);
  const H = Math.max(160, box.height);
  const pad = { l: 88, r: 20, t: 44, b: 50 };
  const values = lines.flatMap((s) => s.points.map((p) => p.value));
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  // Payer rates (MLR 84-91%) would flatten on a zero baseline: zoom lines to the data.
  const zoom = !bar && (kind === "hours" || config.domain === "payer");
  if (!zoom) lo = Math.min(0, lo);
  if (hi === lo) hi = lo + 1;
  const span = hi - lo;
  if (zoom) lo = Math.max(0, lo - span * 0.1);
  hi += span * 0.1;
  const plotW = W - pad.l - pad.r;
  const slot = plotW / dates.length;
  const x = (i) => (bar ? pad.l + slot * (i + 0.5) : pad.l + (dates.length === 1 ? plotW / 2 : (i / (dates.length - 1)) * plotW));
  const y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `${chart.title}, ${chart.subtitle}` });
  // Nice ticks (1/2/5 x 10^n), skipping any whose rounded label repeats (small counts: 0, 1, 2).
  const raw = (hi - lo) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const tickStep = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  let lastTick = null;
  for (let v = Math.ceil(lo / tickStep) * tickStep; v <= hi + 1e-9; v += tickStep) {
    const text = fmt(v, kind);
    if (text === lastTick) continue;
    lastTick = text;
    svg.append(el("line", { class: "grid", x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v) }));
    svg.append(el("text", { class: "label", x: pad.l - 8, y: y(v) + 4, "text-anchor": "end" }, text));
  }
  svg.append(el("line", { class: "axis", x1: pad.l, x2: W - pad.r, y1: H - pad.b, y2: H - pad.b }));
  const yTitle = config.metrics[chart.metric]?.label ?? chart.metric;
  svg.append(el("text", { class: "label axis-title", x: 14, y: pad.t + (H - pad.t - pad.b) / 2, transform: `rotate(-90 14 ${pad.t + (H - pad.t - pad.b) / 2})`, "text-anchor": "middle" }, yTitle));
  svg.append(el("text", { class: "label axis-title", x: pad.l + plotW / 2, y: H - 4, "text-anchor": "middle" }, chart.spec?.grain === "month" ? "Month" : chart.spec?.grain === "week" ? "Week ending" : "Date"));
  const step = Math.max(1, Math.ceil(dates.length / Math.max(2, Math.floor(plotW / 70))));
  dates.forEach((d, i) => {
    if (i % step && i !== dates.length - 1) return;
    if (i !== dates.length - 1 && dates.length - 1 - i < step / 2) return;
    const label = new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", chart.spec?.grain === "month" ? { month: "short", year: "numeric", timeZone: "UTC" } : { month: "short", day: "numeric", timeZone: "UTC" });
    svg.append(el("text", { class: "label", x: x(i), y: H - pad.b + 20, "text-anchor": "middle" }, label));
  });
  const index = new Map(dates.map((d, i) => [d, i]));
  const n = lines.length;
  lines.forEach((s, k) => {
    const cls = `s${k % 6}`;
    if (bar) {
      const bw = Math.max(2, (slot * 0.8) / n);
      for (const p of s.points) {
        const bx = x(index.get(p.date)) - (slot * 0.8) / 2 + k * bw;
        const top = y(Math.max(0, p.value));
        svg.append(el("rect", { class: `bar ${cls}`, x: bx, y: top, width: Math.max(1, bw - 1), height: Math.max(1, y(Math.min(0, p.value)) - top) }, undefined));
      }
    } else {
      const d = s.points.map((p, i) => `${i ? "L" : "M"}${x(index.get(p.date)).toFixed(1)},${y(p.value).toFixed(1)}`).join("");
      svg.append(el("path", { class: `series ${cls}`, d }));
      const lastP = s.points[s.points.length - 1];
      svg.append(el("circle", { class: `dot-s ${cls}`, cx: x(index.get(lastP.date)), cy: y(lastP.value), r: 4 }));
    }
  });
  if (LBL.on) {
    const put = labeller(svg);
    // Latest values first so they win collisions.
    lines.forEach((s, k) => {
      const pick = labelIdx(s.points.map((p) => p.value), LBL.mode);
      const bw = Math.max(2, (slot * 0.8) / n);
      [...pick].sort((a, b) => b - a).forEach((j) => {
        const p = s.points[j];
        const i = index.get(p.date);
        const px = bar ? x(i) - (slot * 0.8) / 2 + k * bw + bw / 2 : x(i);
        if (!bar && pick.size < s.points.length) svg.append(el("circle", { class: `dot-s s${k % 6}`, cx: px, cy: y(p.value), r: 3.5 }));
        put(px, y(Math.max(bar ? 0 : -Infinity, p.value)) - 7, fmt(p.value, kind));
      });
    });
  }
  // Legend, with each series' latest value. legend true: always; false: never; unset: default.
  let lx = pad.l;
  const one = lines.length === 1;
  if (LBL.legend !== false) lines.forEach((s, k) => {
    const name = one && LBL.legend === true && !s.label.toLowerCase().includes(yTitle.toLowerCase()) ? `${s.label} · ${yTitle}` : s.label;
    const text = `${name} ${fmt(s.points[s.points.length - 1].value, kind)}`;
    svg.append(el("rect", { class: `swatch s${k % 6}`, x: lx, y: 12, width: 12, height: 12, rx: 2 }));
    svg.append(el("text", { class: "legend", x: lx + 17, y: 22 }, text));
    lx += 34 + text.length * 9;
  });
  ui.chart.replaceChildren(svg);
}
// ---------- custom (authored) charts: {kind: "custom", spec, columns, rows} ----------
function fmtU(value, unit) {
  const v = Number(value);
  if (!Number.isFinite(v)) return String(value ?? "");
  if (unit === "usd") return Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : Math.abs(v) >= 1e3 ? `$${Math.round(v / 1e3)}K` : `$${Math.round(v)}`;
  if (unit === "pct") return `${Math.round(v)}%`;
  if (unit === "hours") return `${v >= 100 ? Math.round(v).toLocaleString() : v.toFixed(1)}h`;
  if (unit === "count" || Number.isInteger(v)) return Math.round(v).toLocaleString();
  return Math.abs(v) >= 100 ? Math.round(v).toLocaleString() : v.toFixed(1);
}
const CUSTOM_LABEL = { line: "line chart", bar: "bar chart", stacked_bar: "stacked bar chart", scatter: "scatter plot", pie: "pie chart", heatmap: "heatmap", table: "table" };
const isNumCol = (c) => c && ["fixed", "real"].includes(c.type);
const unitOf = (name, spec) => (name === (spec.value ?? spec.y) ? spec.unit : /pct|percent/i.test(name) ? "pct" : /usd|spend|cost/i.test(name) ? "usd" : /hours/i.test(name) ? "hours" : "number");
function catLabel(v, max = 18) {
  if (v === null || v === undefined) return "(none)";
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
/** Fit a category label to a slot: one line, else two lines split at a space, else cut with an ellipsis. */
function fitLabel(s, maxChars) {
  const n = Math.max(4, maxChars);
  if (s.length <= n) return [s];
  const words = s.split(/\s+/);
  let first = "";
  let i = 0;
  while (i < words.length && (first ? `${first} ${words[i]}` : words[i]).length <= n) first = first ? `${first} ${words[i++]}` : words[i++];
  if (!first) first = words[i++].slice(0, n - 1) + "…";
  const rest = words.slice(i).join(" ");
  if (!rest) return [first];
  return [first, rest.length > n ? `${rest.slice(0, n - 1)}…` : rest];
}
function drawLegend(svg, names, x0, y0, maxW) {
  let lx = x0;
  let ly = y0;
  names.forEach((name, k) => {
    const text = catLabel(name);
    const w = 34 + text.length * 9;
    if (lx + w > maxW && lx > x0) { lx = x0; ly += 18; }
    svg.append(el("rect", { class: `swatch s${k % 6}`, x: lx, y: ly, width: 12, height: 12, rx: 2 }));
    svg.append(el("text", { class: "legend", x: lx + 17, y: ly + 10 }, text));
    lx += w;
  });
  return ly + 18;
}
function yAxis(svg, lo, hi, y, pad, W, unit) {
  for (let g = 0; g <= 4; g += 1) {
    const v = lo + ((hi - lo) * g) / 4;
    svg.append(el("line", { class: "grid", x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v) }));
    svg.append(el("text", { class: "label", x: pad.l - 8, y: y(v) + 4, "text-anchor": "end" }, fmtU(v, unit)));
  }
}
function axisTitles(svg, spec, pad, W, H) {
  const midY = pad.t + (H - pad.t - pad.b) / 2;
  svg.append(el("text", { class: "label axis-title", x: 14, y: midY, transform: `rotate(-90 14 ${midY})`, "text-anchor": "middle" }, spec.yLabel));
  svg.append(el("text", { class: "label axis-title", x: pad.l + (W - pad.l - pad.r) / 2, y: H - 4, "text-anchor": "middle" }, spec.xLabel));
}
function drawPie(svg, chart, W, H) {
  const { spec, columns, rows } = chart;
  const xi = columns.findIndex((c) => c.name === spec.x);
  const yi = columns.findIndex((c) => c.name === spec.y);
  const agg = new Map();
  for (const r of rows) agg.set(r[xi], (agg.get(r[xi]) ?? 0) + Number(r[yi] ?? 0));
  let slices = [...agg.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  if (slices.length > 8) slices = [...slices.slice(0, 7), ["Other", slices.slice(7).reduce((a, [, v]) => a + v, 0)]];
  const total = slices.reduce((a, [, v]) => a + v, 0) || 1;
  const legendW = Math.min(280, W * 0.4);
  const r0 = Math.max(60, Math.min((W - legendW) / 2, H / 2) - 20);
  const cx = (W - legendW) / 2;
  const cy = H / 2;
  const ri = r0 * 0.55;
  const p = (a, rr) => `${(cx + rr * Math.cos(a)).toFixed(1)},${(cy + rr * Math.sin(a)).toFixed(1)}`;
  let a0 = -Math.PI / 2;
  slices.forEach(([name, v], k) => {
    const a1 = a0 + (v / total) * Math.PI * 2;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const d = slices.length === 1
      ? `M${cx - r0},${cy}A${r0},${r0} 0 1 1 ${cx + r0},${cy}A${r0},${r0} 0 1 1 ${cx - r0},${cy}Z`
      : `M${p(a0, r0)}A${r0},${r0} 0 ${large} 1 ${p(a1, r0)}L${p(a1, ri)}A${ri},${ri} 0 ${large} 0 ${p(a0, ri)}Z`;
    const dim = k >= 6 ? 0.6 : 1;
    svg.append(el("path", { class: `bar slice s${k % 6}`, d, opacity: dim }));
    if (v / total > (LBL.on ? 0.025 : 0.06)) {
      const am = (a0 + a1) / 2;
      svg.append(el("text", { class: "pie-pct", x: cx + r0 * 0.78 * Math.cos(am), y: cy + r0 * 0.78 * Math.sin(am) + 4, "text-anchor": "middle" }, `${Math.round((v / total) * 100)}%`));
    }
    const ly = Math.max(20, cy - slices.length * 13) + k * 26;
    svg.append(el("rect", { class: `swatch s${k % 6}`, x: W - legendW, y: ly, width: 12, height: 12, rx: 2, opacity: dim }));
    svg.append(el("text", { class: "legend", x: W - legendW + 18, y: ly + 11 }, `${catLabel(name)}  ${fmtU(v, spec.unit)}`));
    a0 = a1;
  });
  svg.append(el("text", { class: "big", x: cx, y: cy + 6, "text-anchor": "middle" }, fmtU(total, spec.unit)));
  svg.append(el("text", { class: "label", x: cx, y: cy + 26, "text-anchor": "middle" }, "total"));
}
function drawHeatmap(svg, chart, W, H) {
  const { spec, columns, rows } = chart;
  const [xi, yi, vi] = [spec.x, spec.y, spec.value].map((n) => columns.findIndex((c) => c.name === n));
  const order = (a, b) => (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true }));
  const xs = [...new Set(rows.map((r) => r[xi]))].sort(order);
  const ys = [...new Set(rows.map((r) => r[yi]))].sort(order);
  const cell = new Map();
  for (const r of rows) cell.set(`${r[xi]}|${r[yi]}`, (cell.get(`${r[xi]}|${r[yi]}`) ?? 0) + Number(r[vi] ?? 0));
  const vals = [...cell.values()];
  const lo = Math.min(0, ...vals);
  const hi = Math.max(...vals, lo + 1);
  const pad = { l: 100, r: 16, t: 16, b: 46 };
  const cw = (W - pad.l - pad.r) / xs.length;
  const ch = (H - pad.t - pad.b) / ys.length;
  ys.forEach((yv, j) => {
    svg.append(el("text", { class: "label", x: pad.l - 8, y: pad.t + ch * (j + 0.5) + 4, "text-anchor": "end" }, catLabel(yv)));
    xs.forEach((xv, i) => {
      const v = cell.get(`${xv}|${yv}`);
      const t = v === undefined ? 0 : (v - lo) / (hi - lo);
      svg.append(el("rect", { class: "heat", x: pad.l + cw * i + 1, y: pad.t + ch * j + 1, width: Math.max(1, cw - 2), height: Math.max(1, ch - 2), rx: 3, "fill-opacity": v === undefined ? 0.04 : 0.08 + 0.92 * t }));
      if (cw > 28 && ch > 16 && v !== undefined) svg.append(el("text", { class: `heat-val${t > 0.55 ? " on-dark" : ""}`, x: pad.l + cw * (i + 0.5), y: pad.t + ch * (j + 0.5) + 4, "text-anchor": "middle" }, fmtU(v, spec.unit)));
    });
  });
  const step = Math.max(1, Math.ceil(xs.length / Math.max(2, Math.floor((W - pad.l - pad.r) / 60))));
  xs.forEach((xv, i) => i % step === 0 && svg.append(el("text", { class: "label", x: pad.l + cw * (i + 0.5), y: H - pad.b + 20, "text-anchor": "middle" }, catLabel(xv))));
  const valueName = (spec.value ?? "").toLowerCase().replace(/_/g, " ");
  svg.append(el("text", { class: "label axis-title", x: pad.l + (W - pad.l - pad.r) / 2, y: H - 6, "text-anchor": "middle" }, `${spec.xLabel} · shade = ${valueName} (${fmtU(lo, spec.unit)} to ${fmtU(hi, spec.unit)})`));
}
function drawCustom(chart) {
  const { spec, columns, rows } = chart;
  const idx = (n) => columns.findIndex((c) => c.name === n);
  const xi = idx(spec.x);
  const yi = idx(spec.y);
  const si = spec.series ? idx(spec.series) : -1;
  ui.chartTitle.textContent = spec.title;
  ui.chartMeta.textContent = `${CUSTOM_LABEL[spec.type] ?? spec.type} · ${rows.length} rows · Cortex Agent SQL`;
  if (spec.type === "table") return drawTable(chart);
  const box = ui.chart.getBoundingClientRect();
  const W = Math.max(240, box.width);
  const H = Math.max(160, box.height);
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `${spec.title}, ${CUSTOM_LABEL[spec.type]}` });
  const num = (r, i) => Number(r[i] ?? 0);
  if (spec.type === "pie") { drawPie(svg, chart, W, H); return ui.chart.replaceChildren(svg); }
  if (spec.type === "heatmap") { drawHeatmap(svg, chart, W, H); return ui.chart.replaceChildren(svg); }

  // Series split (line, bar, stacked_bar, scatter).
  const seriesNames = si >= 0 ? [...new Set(rows.map((r) => r[si]))] : [spec.yLabel];
  const seriesTitle = (spec.series ?? "").toLowerCase().replace(/_/g, " ").replace(/^is /, "").replace(/\b\w/g, (m) => m.toUpperCase());
  const legendNames = seriesNames.map((v) => (v === "true" ? seriesTitle : v === "false" ? `Not ${seriesTitle.toLowerCase()}` : v));
  const showLegend = LBL.legend === true || (LBL.legend !== false && si >= 0);
  const legendBottom = showLegend ? drawLegend(svg, legendNames, 88, 8, W - 20) : 8;
  const longCats = spec.type !== "scatter" && rows.some((r) => { const s = String(r[xi] ?? ""); return s.length > 10 && !/^\d{4}-\d{2}-\d{2}$/.test(s); });
  const pad = { l: 88, r: 20, t: legendBottom + 12, b: longCats ? 72 : 52 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const sOf = (r) => (si >= 0 ? seriesNames.indexOf(r[si]) : 0);

  if (spec.type === "scatter") {
    const xsN = rows.map((r) => num(r, xi));
    const ysN = rows.map((r) => num(r, yi));
    const ext = (a) => { const lo = Math.min(...a); let hi = Math.max(...a); if (hi === lo) hi = lo + 1; const s = hi - lo; return [lo - s * 0.08, hi + s * 0.08]; };
    const [x0, x1] = ext(xsN);
    const [y0, y1] = ext(ysN);
    const x = (v) => pad.l + ((v - x0) / (x1 - x0)) * plotW;
    const y = (v) => pad.t + (1 - (v - y0) / (y1 - y0)) * plotH;
    yAxis(svg, y0, y1, y, pad, W, spec.unit);
    const xUnit = unitOf(spec.x, { ...spec, y: "", value: "" });
    for (let g = 0; g <= 4; g += 1) {
      const v = x0 + ((x1 - x0) * g) / 4;
      svg.append(el("text", { class: "label", x: x(v), y: H - pad.b + 20, "text-anchor": "middle" }, fmtU(v, xUnit)));
    }
    svg.append(el("line", { class: "axis", x1: pad.l, x2: W - pad.r, y1: H - pad.b, y2: H - pad.b }));
    rows.forEach((r, i) => svg.append(el("circle", { class: `dot-s s${sOf(r) % 6}`, cx: x(xsN[i]), cy: y(ysN[i]), r: 4.5, "fill-opacity": 0.75 })));
    axisTitles(svg, spec, pad, W, H);
    return ui.chart.replaceChildren(svg);
  }

  // Categorical or ordered x.
  const xs = [...new Set(rows.map((r) => r[xi]))];
  const ordered = columns[xi] && ["fixed", "real", "date"].includes(columns[xi].type);
  if (spec.type === "line" || ordered || spec.sort === "x") xs.sort((a, b) => (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true })));
  else if (spec.sort === "y_desc" || spec.sort === "y_asc") {
    const tot = new Map();
    for (const r of rows) tot.set(r[xi], (tot.get(r[xi]) ?? 0) + num(r, yi));
    xs.sort((a, b) => (spec.sort === "y_desc" ? tot.get(b) - tot.get(a) : tot.get(a) - tot.get(b)));
  }
  const xIndex = new Map(xs.map((v, i) => [v, i]));
  const grid = seriesNames.map(() => new Array(xs.length).fill(null));
  for (const r of rows) {
    const k = sOf(r);
    const i = xIndex.get(r[xi]);
    grid[k][i] = (grid[k][i] ?? 0) + num(r, yi);
  }
  const stacked = spec.type === "stacked_bar";
  const tops = xs.map((_, i) => grid.reduce((a, g) => a + Math.max(0, g[i] ?? 0), 0));
  const all = stacked ? tops : grid.flat().filter((v) => v !== null);
  let lo = Math.min(0, ...all);
  let hi = Math.max(...all, lo + 1);
  hi += (hi - lo) * 0.08;
  if (spec.type === "line" && Math.min(...all) > 0 && Math.min(...all) > hi * 0.5) lo = Math.min(...all) - (hi - Math.min(...all)) * 0.2;
  const slot = plotW / xs.length;
  const bar = spec.type !== "line";
  const x = (i) => (bar ? pad.l + slot * (i + 0.5) : pad.l + (xs.length === 1 ? plotW / 2 : (i / (xs.length - 1)) * plotW));
  const y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * plotH;
  yAxis(svg, lo, hi, y, pad, W, spec.unit);
  svg.append(el("line", { class: "axis", x1: pad.l, x2: W - pad.r, y1: H - pad.b, y2: H - pad.b }));
  const step = Math.max(1, Math.ceil(xs.length / Math.max(2, Math.floor(plotW / 64))));
  xs.forEach((v, i) => {
    if (i % step && i !== xs.length - 1) return;
    const lines = fitLabel(catLabel(v, 200), Math.floor((slot * step) / 8.6));
    const t = el("text", { class: "label", x: x(i), y: H - pad.b + 20, "text-anchor": "middle" });
    lines.forEach((ln, k) => t.append(el("tspan", { x: x(i), dy: k ? 17 : 0 }, ln)));
    t.append(el("title", {}, String(v ?? "")));
    svg.append(t);
  });
  const n = seriesNames.length;
  const base = xs.map(() => 0);
  grid.forEach((g, k) => {
    const cls = `s${k % 6}`;
    if (spec.type === "line") {
      const pts = g.map((v, i) => (v === null ? null : [x(i), y(v)])).filter(Boolean);
      if (!pts.length) return;
      svg.append(el("path", { class: `series ${cls}`, d: pts.map(([a, b], i) => `${i ? "L" : "M"}${a.toFixed(1)},${b.toFixed(1)}`).join("") }));
      if (pts.length <= 40) pts.forEach(([a, b]) => svg.append(el("circle", { class: `dot-s ${cls}`, cx: a, cy: b, r: 3 })));
      return;
    }
    g.forEach((v, i) => {
      if (v === null) return;
      if (stacked) {
        const top = y(base[i] + Math.max(0, v));
        svg.append(el("rect", { class: `bar ${cls}`, x: x(i) - slot * 0.35, y: top, width: Math.max(1, slot * 0.7), height: Math.max(0, y(base[i]) - top) }));
        base[i] += Math.max(0, v);
      } else {
        const bw = Math.max(2, (slot * 0.8) / n);
        const top = y(Math.max(0, v));
        svg.append(el("rect", { class: `bar ${cls}`, x: x(i) - (slot * 0.8) / 2 + k * bw, y: top, width: Math.max(1, bw - 1), height: Math.max(1, y(Math.min(0, v)) - top) }));
      }
    });
  });
  if (LBL.on) {
    const put = labeller(svg);
    if (spec.type === "line") {
      grid.forEach((g, k) => [...labelIdx(g, LBL.mode)].sort((a, b) => b - a).forEach((i) => put(x(i), y(g[i]) - 8, fmtU(g[i], spec.unit))));
    } else if (stacked) {
      // Segment values where the segment is tall enough, then the total on top.
      const acc = xs.map(() => 0);
      grid.forEach((g) => g.forEach((v, i) => {
        if (v === null) return;
        const y0 = y(acc[i]);
        const y1 = y(acc[i] + Math.max(0, v));
        acc[i] += Math.max(0, v);
        if (y0 - y1 >= 16 && slot * 0.7 >= String(fmtU(v, spec.unit)).length * 7) put(x(i), (y0 + y1) / 2 + 4, fmtU(v, spec.unit), { cls: "inseg" });
      }));
      if (additiveY(spec)) xs.forEach((_, i) => put(x(i), y(tops[i]) - 6, fmtU(tops[i], spec.unit)));
    } else {
      const bw = Math.max(2, (slot * 0.8) / n);
      grid.forEach((g, k) => {
        const pick = labelIdx(g, xs.length <= 20 ? "all" : LBL.mode);
        g.forEach((v, i) => v !== null && pick.has(i) && put(x(i) - (slot * 0.8) / 2 + k * bw + bw / 2, y(Math.max(0, v)) - 6, fmtU(v, spec.unit)));
      });
    }
  }
  // Totals over bars when there is room (stacked: only for measures that add up).
  if (!LBL.on && bar && ((stacked && additiveY(spec)) || n === 1) && slot > 34 && xs.length <= 16) {
    xs.forEach((_, i) => {
      const v = stacked ? tops[i] : grid[0][i] ?? 0;
      svg.append(el("text", { class: "label value", x: x(i), y: y(v) - 6, "text-anchor": "middle" }, fmtU(v, spec.unit)));
    });
  }
  axisTitles(svg, spec, pad, W, H);
  ui.chart.replaceChildren(svg);
}
function drawTable(chart) {
  const { spec, columns, rows } = chart;
  const yi = columns.findIndex((c) => c.name === spec.y);
  let shown = [...rows];
  if ((spec.sort === "y_desc" || spec.sort === "y_asc") && isNumCol(columns[yi])) shown.sort((a, b) => (spec.sort === "y_desc" ? b[yi] - a[yi] : a[yi] - b[yi]));
  shown = shown.slice(0, 50);
  const table = document.createElement("table");
  table.className = "custom-table";
  const head = table.createTHead().insertRow();
  for (const c of columns) {
    const th = document.createElement("th");
    th.textContent = c.name.toLowerCase().replace(/_/g, " ");
    if (isNumCol(c)) th.className = "num";
    head.append(th);
  }
  const body = table.createTBody();
  for (const r of shown) {
    const tr = body.insertRow();
    r.forEach((v, i) => {
      const td = tr.insertCell();
      const numeric = isNumCol(columns[i]);
      td.textContent = v === null ? "" : numeric ? fmtU(v, unitOf(columns[i].name, spec)) : String(v);
      if (numeric) td.className = "num";
    });
  }
  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  wrap.append(table);
  if (rows.length > 50) {
    const more = document.createElement("p");
    more.className = "sub";
    more.textContent = `Showing 50 of ${rows.length} rows.`;
    wrap.append(more);
  }
  ui.chart.replaceChildren(wrap);
}
function drawChart(series, lbl) {
  LBL = lbl ?? labelsFrom(series);
  if (series?.kind === "custom") return drawCustom(series);
  if (series?.series) return drawMulti(series);
  const points = series?.points ?? [];
  const kind = config.metrics[series?.metric]?.kind ?? "count";
  const where = [series?.unit, series?.facility ? (config.domain === "payer" ? `${series.facility} region` : `${series.facility} campus`) : config.domain === "payer" ? "All regions" : "All campuses"].filter(Boolean).join(" · ");
  ui.chartTitle.textContent = series ? `${series.label} — ${where}` : DOMAIN_TEXT[domain].glance;
  ui.chartMeta.textContent = points.length ? `${points.length} days · daily` : "";
  if (points.length < 2) {
    ui.chart.replaceChildren();
    return;
  }
  const box = ui.chart.getBoundingClientRect();
  const W = Math.max(240, box.width);
  const H = Math.max(160, box.height);
  const pad = { l: 72, r: 20, t: 50, b: 34 };
  const values = points.map((p) => p.value);
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (hi === lo) hi = lo + 1;
  const span = hi - lo;
  lo = Math.max(kind === "pct" || kind === "count" || kind === "usd" ? 0 : -Infinity, lo - span * 0.1);
  hi += span * 0.1;
  const x = (i) => pad.l + (i / (points.length - 1)) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": ui.chartTitle.textContent });

  for (let g = 0; g <= 4; g += 1) {
    const v = lo + ((hi - lo) * g) / 4;
    svg.append(el("line", { class: "grid", x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v) }));
    svg.append(el("text", { class: "label", x: pad.l - 8, y: y(v) + 4, "text-anchor": "end" }, fmt(v, kind)));
  }
  // This week highlighted.
  const last = points[points.length - 1].date;
  const weekStart = points.findIndex((p) => p.date >= mondayOf(last));
  if (weekStart >= 0) {
    const x0 = weekStart === 0 ? pad.l : (x(weekStart - 1) + x(weekStart)) / 2;
    svg.append(el("rect", { class: "week", x: x0, y: pad.t, width: W - pad.r - x0, height: H - pad.t - pad.b }));
    svg.append(el("text", { class: "label", x: W - pad.r - 4, y: pad.t + 14, "text-anchor": "end" }, "This week"));
  }
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join("");
  svg.append(el("path", { class: "area", d: `${d}L${x(points.length - 1)},${H - pad.b}L${pad.l},${H - pad.b}Z` }));
  svg.append(el("path", { class: "line-path", d }));
  svg.append(el("circle", { class: "dot", cx: x(points.length - 1), cy: y(values[values.length - 1]), r: 5 }));
  if (LBL.on) {
    const put = labeller(svg);
    [...labelIdx(values, LBL.mode)].sort((a, b) => b - a).forEach((i) => {
      svg.append(el("circle", { class: "dot", cx: x(i), cy: y(values[i]), r: 3.5 }));
      put(x(i), y(values[i]) - 9, fmt(values[i], kind), { anchor: i === points.length - 1 ? "end" : i === 0 ? "start" : "middle" });
    });
  }
  svg.append(el("line", { class: "axis", x1: pad.l, x2: W - pad.r, y1: H - pad.b, y2: H - pad.b }));
  for (const i of [0, Math.floor((points.length - 1) / 2), points.length - 1]) {
    const label = new Date(`${points[i].date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    svg.append(el("text", { class: "label", x: x(i), y: H - 8, "text-anchor": i === 0 ? "start" : i === points.length - 1 ? "end" : "middle" }, label));
  }
  svg.append(el("text", { class: "big", x: pad.l, y: 32 }, fmt(values[values.length - 1], kind)));
  svg.append(el("text", { class: "label", x: pad.l + 90, y: 30 }, `latest (${last})`));
  ui.chart.replaceChildren(svg);
}
// ---------- free-flow canvas: {layout, blocks: [kpi | chart | table | cards | text]} ----------
const LETTERS = "abcdef";
/** Grid columns, rows and areas per layout and block count. */
function gridFor(layout, n) {
  const row = (k, from = 0) => LETTERS.slice(from, from + k).split("").join(" ");
  if (n <= 1) return { c: "minmax(0,1fr)", r: "minmax(0,1fr)", a: ["a"] };
  switch (layout) {
    case "hero":
      return { c: "minmax(0,1fr) minmax(0,1.9fr)", r: "minmax(0,1fr)", a: ["a b"] };
    case "split":
      return n === 2 ? { c: "minmax(0,1fr) minmax(0,1fr)", r: "minmax(0,1fr)", a: ["a b"] } : { c: "minmax(0,1.5fr) minmax(0,1fr)", r: "minmax(0,1fr) minmax(0,1fr)", a: ["a b", "a c"] };
    case "grid-2x2":
      return { c: "minmax(0,1fr) minmax(0,1fr)", r: "minmax(0,1fr) minmax(0,1fr)", a: n === 3 ? ["a b", "c c"] : ["a b", "c d"] };
    case "tiles+chart": {
      const t = n - 1;
      return { c: `repeat(${t},minmax(0,1fr))`, r: "minmax(0,1fr) minmax(0,1.3fr)", a: [row(t), Array(t).fill(LETTERS[t]).join(" ")] };
    }
    case "table+chart":
      return n === 2 ? { c: "minmax(0,1fr) minmax(0,1.2fr)", r: "minmax(0,1fr)", a: ["a b"] } : { c: "minmax(0,1fr) minmax(0,1.2fr)", r: "minmax(0,1fr) minmax(0,1fr)", a: ["a b", "a c"] };
    default: {
      const boards = { 2: ["a b"], 3: ["a b c"], 4: ["a b b", "a c d"], 5: ["a b c", "a d e"], 6: ["a b c", "d e f"] };
      const a = boards[Math.min(6, n)];
      return { c: `repeat(${a[0].split(" ").length},minmax(0,1fr))`, r: `repeat(${a.length},minmax(0,1fr))`, a };
    }
  }
}
const SRC_LABEL = { sql: "live SQL", cache: "live SQL", analyst: "analyst", agent: "agent", ai_complete: "ai_complete", data_to_chart: "Data to Chart · Cortex Agent" };
function h(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function blockHead(b) {
  const head = h("h3", "bh");
  head.append(h("span", "bt", b.title ?? ""), h("span", "bm"), h("span", "bsrc", SRC_LABEL[b.src] ?? b.src));
  return head;
}
function sparkSvg(values, bad) {
  const W = 300;
  const H = 60;
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", class: "spark" });
  if (values.length < 2) return svg;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * W).toFixed(1)},${(H - 5 - ((v - lo) / (hi - lo || 1)) * (H - 10)).toFixed(1)}`).join(" ");
  svg.append(el("polyline", { points: pts, class: bad ? "sp bad" : "sp", "vector-effect": "non-scaling-stroke" }));
  return svg;
}
function blockBody(b, node) {
  switch (b.kind) {
    case "kpi": {
      node.append(blockHead(b), h("div", "num", b.display), h("div", `delta ${b.bad ? "bad" : b.dir === "fl" ? "fl" : "good"}`, b.deltaText));
      if ((b.spark ?? []).length > 1) node.append(sparkSvg(b.spark, b.bad), h("div", "spark-l", "last 8 weeks"));
      return;
    }
    case "vega":
    case "chart": {
      node.append(blockHead(b), h("div", "chart bchart"));
      return;
    }
    case "text":
      node.append(h("p", "", b.text));
      return;
    case "welcome":
      node.append(h("p", "welcome", b.text));
      return;
    case "table": {
      node.append(blockHead(b));
      const t = h("table", "rank");
      // Close values (MLR 85-89%): scale bars to the spread so the gap shows.
      const lo = Math.min(...b.rows.map((r) => r.value));
      const zoom = lo > 0.6 * b.max;
      b.rows.forEach((r, i) => {
        const tr = t.insertRow();
        tr.insertCell().append(h("span", "rk", String(i + 1)));
        tr.insertCell().textContent = r.label;
        const bar = h("div", `rbar${i ? "" : " top"}`);
        bar.style.width = `${Math.max(3, zoom ? 30 + (70 * (r.value - lo)) / (b.max - lo || 1) : (r.value / (b.max || 1)) * 100)}%`;
        const c = tr.insertCell();
        c.className = "rb";
        c.append(bar);
        const v = tr.insertCell();
        v.className = "rv";
        v.append(h("b", "", r.display), h("small", r.bad ? "bad" : r.dir === "fl" ? "fl" : "good", r.deltaText));
      });
      node.append(t);
      return;
    }
    case "cards": {
      node.append(blockHead(b));
      const list = h("div", "cards");
      for (const c of b.cards) {
        const card = h("div", `card ${c.t}`);
        card.append(h("small", "", c.h), document.createTextNode(c.b));
        list.append(card);
      }
      node.append(list);
    }
  }
}
/** Draw a chart payload into one block with the existing SVG renderers. */
function drawInto(node, payload, block) {
  const target = node.querySelector(".bchart");
  if (!target) return;
  // Measure the empty cell: the previous SVG would hold the old aspect ratio.
  target.replaceChildren();
  const saved = [ui.chart, ui.chartTitle, ui.chartMeta];
  ui.chart = target;
  ui.chartTitle = node.querySelector(".bt");
  ui.chartMeta = node.querySelector(".bm");
  try {
    drawChart(payload, labelsFrom(payload, block));
  } finally {
    [ui.chart, ui.chartTitle, ui.chartMeta] = saved;
  }
}
let current = null;

// ---------- Data to Chart (Vega-Lite, vendored, CSP-safe interpreter) ----------
const VEGA_DROP = new Set(["usermeta", "href", "url", "bind", "on", "config", "autosize", "width", "height", "background", "padding", "$schema", "loader", "signals", "title", "tooltip"]);
const VEGA_MAX_ROWS = 5000;
/** Inline values only, no links, bindings or handlers; null when unsafe. Title shows in the block head. */
function cleanVega(input) {
  let rows = 0;
  const walk = (v, depth, top) => {
    if (depth > 40) throw new Error("deep");
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1, false));
    if (!v || typeof v !== "object") return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (VEGA_DROP.has(k) && (k !== "title" || top)) continue;
      if (k === "values" && Array.isArray(x)) rows += x.length;
      out[k] = walk(x, depth + 1, false);
    }
    return out;
  };
  try {
    const spec = walk(input, 0, true);
    return rows && rows <= VEGA_MAX_ROWS ? spec : null;
  } catch {
    return null;
  }
}
function vegaConfig() {
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const font = getComputedStyle(document.body).fontFamily;
  const ink = css("--ink");
  const muted = css("--muted");
  const line = css("--line");
  const series = [0, 1, 2, 3, 4, 5].map((i) => css(`--s${i}`));
  const axis = { labelFontSize: 18, titleFontSize: 19, labelColor: muted, titleColor: ink, gridColor: line, domainColor: line, tickColor: line, labelFont: font, titleFont: font, titleFontWeight: 600 };
  return {
    background: "transparent",
    font,
    view: { stroke: null },
    axis,
    legend: { labelFontSize: 17, titleFontSize: 17, labelColor: ink, titleColor: muted, labelFont: font, titleFont: font, symbolSize: 160 },
    header: { labelFontSize: 18, titleFontSize: 18, labelColor: ink, titleColor: muted },
    text: { fontSize: 17, color: ink, font },
    mark: { color: series[0] },
    bar: { color: series[0], minBandSize: 5 },
    area: { color: series[0], opacity: 0.85 },
    line: { color: series[0], strokeWidth: 3 },
    point: { color: series[0], size: 80 },
    rule: { color: muted },
    boxplot: { box: { color: series[0] }, median: { color: ink }, rule: { color: muted }, outliers: { color: series[1] } },
    range: { category: series },
  };
}
const vegaViews = new WeakMap();
async function drawVega(node, b) {
  const target = node.querySelector(".bchart");
  if (!target) return;
  vegaViews.get(target)?.finalize?.();
  target.replaceChildren();
  const spec = cleanVega(b.spec);
  if (!spec || !window.vegaEmbed || !window.vega?.expressionInterpreter) {
    target.append(h("p", "vega-off", spec ? "Chart renderer unavailable." : "Chart spec rejected."));
    return;
  }
  const full = { ...spec, width: "container", height: "container", autosize: { type: "fit", contains: "padding" } };
  if (b.legend !== undefined) full.config = { legend: { disable: !b.legend } };
  try {
    const res = await window.vegaEmbed(target, full, { actions: false, renderer: "svg", config: vegaConfig(), defaultStyle: false, tooltip: false, ast: true, expr: window.vega.expressionInterpreter });
    vegaViews.set(target, res);
  } catch (error) {
    target.replaceChildren(h("p", "vega-off", `Chart failed: ${String(error?.message ?? error).slice(0, 120)}`));
  }
}
window.addEventListener("snowy-theme", () => drawCharts());
function drawCharts() {
  if (!current) return;
  for (const b of current.blocks) {
    if (b.kind !== "chart" && b.kind !== "vega") continue;
    const node = ui.canvas.querySelector(`[data-id="${CSS.escape(b.id)}"]`);
    if (node && b.kind === "vega") drawVega(node, b);
    else if (node) drawInto(node, b.chart, b);
  }
}
/** Recompose the canvas: kept blocks glide to their new cells, new ones rise in, gone ones fade (~600 ms). */
function showCanvas(canvas) {
  if (!canvas?.blocks) return;
  const cv = ui.canvas;
  const old = {};
  const rects = {};
  for (const n of [...cv.children]) {
    if (!n.dataset.id) continue;
    old[n.dataset.id] = n;
    rects[n.dataset.id] = n.getBoundingClientRect();
  }
  const cr = cv.getBoundingClientRect();
  const keep = new Set(canvas.blocks.map((b) => b.id));
  for (const id in old) {
    if (keep.has(id)) continue;
    const n = old[id];
    const r = rects[id];
    Object.assign(n.style, { position: "absolute", left: `${r.left - cr.left}px`, top: `${r.top - cr.top}px`, width: `${r.width}px`, height: `${r.height}px`, transition: "opacity .4s, transform .4s", opacity: 0, transform: "scale(.92)", gridArea: "auto" });
    n.dataset.id = "";
    setTimeout(() => n.remove(), 450);
  }
  const g = gridFor(canvas.layout, canvas.blocks.length);
  cv.style.gridTemplateColumns = g.c;
  cv.style.gridTemplateRows = g.r;
  cv.style.gridTemplateAreas = g.a.map((x) => `"${x}"`).join(" ");
  const fresh = new Set();
  const sameLayout = current?.layout === canvas.layout;
  canvas.blocks.forEach((b, i) => {
    let n = old[b.id];
    const sig = JSON.stringify(b);
    if (!n) {
      n = h("div");
      n.dataset.id = b.id;
      fresh.add(n);
    } else if (n.dataset.sig !== sig && sameLayout) {
      n.classList.remove("flash");
      void n.offsetWidth;
      setTimeout(() => n.classList.add("flash"), 0);
    }
    if (n.dataset.sig !== sig) {
      n.replaceChildren();
      blockBody(b, n);
      n.dataset.sig = sig;
    }
    n.className = `blk ${b.kind}${b.size ? ` ${b.size}` : ""}`;
    n.style.gridArea = LETTERS[i];
    cv.append(n);
  });
  current = canvas;
  drawCharts();
  // Redraw once the glide has settled, so every chart fills its final cell.
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(drawCharts, 700);
  for (const b of canvas.blocks) {
    const n = cv.querySelector(`[data-id="${CSS.escape(b.id)}"]`);
    if (fresh.has(n)) {
      n.animate([{ opacity: 0, transform: "translateY(24px) scale(.95)" }, { opacity: 1, transform: "none" }], { duration: 600, easing: "cubic-bezier(.2,.8,.2,1)", delay: 120, fill: "backwards" });
      continue;
    }
    const o = rects[b.id];
    const r = n.getBoundingClientRect();
    if (!o || !r.width) continue;
    n.animate([{ transform: `translate(${o.left - r.left}px,${o.top - r.top}px) scale(${o.width / r.width},${o.height / r.height})`, transformOrigin: "0 0" }, { transform: "none", transformOrigin: "0 0" }], { duration: 600, easing: "cubic-bezier(.2,.8,.2,1)" });
  }
  ui.ctag.innerHTML = "";
  ui.ctag.append("authored by Snowy · layout: ", h("b", "", canvas.layout), ` · ${canvas.blocks.length} block${canvas.blocks.length === 1 ? "" : "s"}`);
  archLocal("screen", "Canvas recomposed", { layout: canvas.layout, blocks: canvas.blocks.length });
}
/** What the room screen shows, sent with each lookup so "this" and "the second one" resolve. */
const screenText = () => {
  if (!current?.blocks.length) return `chart "${DOMAIN_TEXT[domain].glance}" (${config.windowMax ?? 90} days, daily, ending ${config.today ?? "2026-12-04"})`;
  const parts = current.blocks.map((b, i) => `${i + 1}) ${b.kind}: ${b.describe || b.title}`);
  return `canvas layout ${current.layout}, ${current.blocks.length} blocks, data ending ${config.today ?? "2026-12-04"}: ${parts.join("; ")}`.slice(0, 590);
};
/** A bare chart payload (voice preview, default chart) as a one-block canvas. */
function showChart(series) {
  showCanvas({ layout: "hero", blocks: [{ kind: "chart", id: "c-main", title: "", src: "sql", describe: series?.label ?? series?.title ?? "chart", chart: series }] });
}
let resizeTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(drawCharts, 120);
});

// ---------- action items / wrap-up ----------
function addActionItem(a, proposed = false) {
  clearEmpty(ui.actions);
  const li = document.createElement("li");
  if (proposed) li.className = "proposed";
  const owner = document.createElement("div");
  owner.className = "owner";
  owner.textContent = a.owner;
  const item = document.createElement("div");
  item.textContent = a.item;
  const due = document.createElement("div");
  due.className = "due";
  due.textContent = `Due ${a.dueDate ?? a.due_date}${proposed ? " · from wrap-up" : a.actionId ? ` · #${a.actionId}` : ""}`;
  li.append(owner, item, due);
  ui.actions.append(li);
  syncBadge(true);
}
function syncBadge(flash = false) {
  const badge = $("act-badge");
  const n = ui.actions.querySelectorAll("li:not(.empty)").length;
  badge.textContent = String(n);
  badge.hidden = !n;
  if (flash && n) {
    badge.classList.remove("flash");
    void badge.offsetWidth;
    badge.classList.add("flash");
  }
}
function showWrapup(w) {
  ui.decisionsWrap.hidden = false;
  ui.decisions.replaceChildren(
    ...(w.decisions.length ? w.decisions : ["No decisions recorded."]).map((t) => {
      const li = document.createElement("li");
      li.textContent = t;
      return li;
    }),
  );
  ui.summary.textContent = w.summary ?? "";
  const known = new Set([...ui.actions.querySelectorAll("li:not(.empty) div:nth-child(2)")].map((n) => n.textContent.toLowerCase()));
  for (const a of w.actionItems ?? []) if (!known.has(String(a.item).toLowerCase())) addActionItem(a, true);
}

/** Show whatever an answer carries on the room screen. */
function render(answer) {
  ui.answer.classList.remove("thinking");
  ui.answer.textContent = answer.text;
  showSources(answer.citations);
  if (answer.action) setOrb("action");
  else if (answer.canvas || answer.chart) setOrb("composing");
  if (answer.canvas) showCanvas(answer.canvas);
  else if (answer.chart) showChart(answer.chart);
  if (answer.action) addActionItem(answer.action);
  // The agent logged action items with its own tool: add any the panel doesn't show yet.
  if (answer.actions?.length) {
    const known = new Set([...ui.actions.querySelectorAll("li:not(.empty) div:nth-child(2)")].map((n) => n.textContent.toLowerCase()));
    for (const a of answer.actions) if (!known.has(String(a.item).toLowerCase())) addActionItem(a);
  }
  if (answer.wrapup) showWrapup(answer.wrapup);
  // "Open the contract" / "page two" / "close it": Snowy drives the page viewer. Any other answer closes it,
  // so the room sees the new screen.
  if (answer.openDoc && !answer.openDoc.close && openSources[answer.openDoc.index]) openDoc(openSources[answer.openDoc.index], answer.openDoc.page);
  else if ($("doc-dialog").open) $("doc-dialog").close();
}

// ---------- Snowy points: she glides beside the block she is talking about ----------
const guide = (() => {
  const STOP = new Set("the and for that this with from are was were has have had our your their its into over than then they them what which when where will would about there here just more most also only been being very each such these those".split(" "));
  const words = (t) => String(t).toLowerCase().match(/[a-z][a-z-]{2,}|\d[\d,.]*%?/g) ?? [];
  const num = (w) => (/^\d/.test(w) ? w.replace(/,/g, "").replace(/[.,]$/, "").replace(/\.0+(?=%?$)/, "") : null);
  let home = null;
  let done = 0;
  let timers = [];
  /** The block a sentence is about: numbers count 3, words 1; it needs a number or two words. */
  function match(sentence) {
    const said = words(sentence).filter((w) => !STOP.has(w));
    if (!said.length) return null;
    let best = null;
    let bestScore = 0;
    for (const n of ui.canvas.querySelectorAll(".blk[data-id]")) {
      if (!n.dataset.id || n.classList.contains("welcome")) continue;
      const have = new Set(words(n.textContent).map((w) => num(w) ?? w));
      let score = 0;
      for (const w of new Set(said)) if (have.has(num(w) ?? w)) score += num(w) ? 3 : 1;
      if (score > bestScore) [best, bestScore] = [n, score];
    }
    return bestScore >= 2 ? best : null;
  }
  function moveTo(n) {
    const m = $("mascot");
    if (!m || !ui.guide.checked || m.classList.contains("dragging")) return;
    for (const p of ui.canvas.querySelectorAll(".blk.pointed")) if (p !== n) p.classList.remove("pointed");
    n.classList.add("pointed");
    // Measure from home (guide offset removed), then stand at the block's lower-right corner, on screen.
    const gx = parseFloat(m.style.getPropertyValue("--gx")) || 0;
    const gy = parseFloat(m.style.getPropertyValue("--gy")) || 0;
    const r = m.getBoundingClientRect();
    const left = r.left - gx;
    const top = r.top - gy;
    const b = n.getBoundingClientRect();
    const x = Math.min(Math.max(b.right - r.width * 0.75, 0), window.innerWidth - r.width) - left;
    const y = Math.min(Math.max(b.bottom - r.height * 0.85, 0), window.innerHeight - r.height) - top;
    m.style.setProperty("--gx", `${Math.round(x)}px`);
    m.style.setProperty("--gy", `${Math.round(y)}px`);
    clearTimeout(home);
  }
  function goHome(afterMs = 0) {
    clearTimeout(home);
    home = setTimeout(() => {
      const m = $("mascot");
      m?.style.setProperty("--gx", "0px");
      m?.style.setProperty("--gy", "0px");
      for (const p of ui.canvas.querySelectorAll(".blk.pointed")) p.classList.remove("pointed");
    }, afterMs);
  }
  const sentences = (t) => String(t).match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)/g) ?? [];
  return {
    /** A whole answer (typed): step through its sentences at roughly speaking pace. */
    walk(text) {
      timers.forEach(clearTimeout);
      timers = [];
      if (!ui.guide.checked) return;
      let at = 300;
      for (const s of sentences(text)) {
        timers.push(setTimeout(() => { const n = match(s); if (n) moveTo(n); }, at));
        at += 400 + s.length * 55;
      }
      timers.push(setTimeout(() => goHome(), at + 2500));
    },
    /** Streaming speech (voice): point on each sentence as it completes. */
    stream(buffer) {
      if (!ui.guide.checked) return;
      const all = sentences(buffer);
      const complete = /[.!?]\s*$/.test(buffer) ? all.length : all.length - 1;
      if (complete < done) done = 0;
      for (; done < complete; done++) { const n = match(all[done]); if (n) moveTo(n); }
      goHome(5000);
    },
    reset() { done = 0; },
    goHome,
  };
})();
ui.guide.checked = localStorage.getItem("snowy-guide") !== "off";
ui.guide.addEventListener("change", () => {
  localStorage.setItem("snowy-guide", ui.guide.checked ? "on" : "off");
  if (!ui.guide.checked) guide.goHome();
});

// ---------- typed fallback ----------
function speakAloud(text) {
  if (!ui.speak.checked || !("speechSynthesis" in window)) return;
  speechSynthesis.cancel();
  speechSynthesis.speak(new SpeechSynthesisUtterance(text));
}

async function askTyped(q) {
  addLine(speaker, q);
  persist(speaker, q);
  archQuestion(q);
  archLocal("ui", "Typed question sent", { chars: q.length });
  turns.push({ role: "user", text: q });
  const started = performance.now();
  setStatus("thinking", "Thinking…");
  try {
    let answer = null;
    // Chart commands and fast answers come back from /api/ask in milliseconds;
    // show a filler only if it is going to the agent.
    const pending = postJson("/api/ask", { q, sessionId, turns: turns.slice(-12, -1), screen: screenText() });
    const quick = await Promise.race([pending, new Promise((r) => setTimeout(() => r(null), 400))]);
    if (quick) answer = quick;
    else {
      const filler = /assign|action item/i.test(q) ? "Recording that…" : /wrap/i.test(q) ? "Pulling the meeting together…" : "Pulling that from Snowflake now…";
      ui.answer.textContent = filler;
      ui.answer.classList.add("thinking");
      if (!/assign|action item|wrap/i.test(q)) document.body.dataset.deep = "1";
      speakAloud(filler);
      answer = await pending;
    }
    const ms = Math.round(performance.now() - started);
    render(answer);
    setOrb("speaking", Math.min(6000, 1200 + answer.text.length * 35));
    addLine("Snowy", answer.text, { source: `${answer.source} · ${ms} ms` });
    persist("Snowy", answer.text);
    turns.push({ role: "assistant", text: answer.text });
    speakAloud(answer.text);
    guide.walk(answer.text);
  } catch (error) {
    ui.answer.classList.remove("thinking");
    ui.answer.textContent = "Sorry, I couldn't reach the data just now.";
    setOrb("error");
    note(String(error.message ?? error));
  } finally {
    setStatus(call ? "live" : "idle", call ? "Live" : "Ready");
  }
}
ui.ask.onsubmit = (event) => {
  event.preventDefault();
  const q = ui.q.value.trim();
  if (!q) return;
  ui.q.value = "";
  if (event.currentTarget === ui.ask) toggleAsk(false);
  askTyped(q);
};
ui.wrapup.onclick = () => askTyped("Snowy, wrap up.");
$("arch-ask").onsubmit = (event) => {
  event.preventDefault();
  const q = $("arch-q").value.trim();
  if (!q) return;
  $("arch-q").value = "";
  askTyped(q);
};
$("tab-stage").onclick = () => archTab("stage");
$("tab-how").onclick = () => archTab("how");

// ---------- sample questions (questions.json): click one to ask it ----------
let bank = null;
function renderSamples() {
  const root = $("sample-groups");
  root.replaceChildren();
  const groups = bank?.[domain] ?? (domain === "provider" ? bank?.groups : null);
  for (const g of groups ?? []) {
    const wrap = document.createElement("div");
    const h = document.createElement("h4");
    h.textContent = g.name;
    const path = document.createElement("span");
    path.className = "path";
    path.textContent = ` · ${g.path}`;
    h.append(path);
    wrap.append(h);
    for (const item of g.questions) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "q";
      b.textContent = item.q;
      b.title = item.expect ?? "";
      b.onclick = () => {
        openDrawer(null);
        askTyped(item.q);
      };
      wrap.append(b);
    }
    root.append(wrap);
  }
}
fetch("/questions.json")
  .then((r) => (r.ok ? r.json() : null))
  .then((b) => {
    bank = b;
    renderSamples();
  })
  .catch(() => undefined);

// ---------- presenter window: the sample questions in their own window, off the shared screen ----------
const presenter = new BroadcastChannel("snowy-presenter");
const announceRoom = () => presenter.postMessage({ type: "room", domain, theme: document.documentElement.dataset.theme });
presenter.onmessage = (e) => {
  const m = e.data || {};
  if (m.type === "hello") announceRoom();
  // A question clicked in the presenter window is asked here, in the room it was listed for.
  if (m.type === "ask" && typeof m.q === "string" && m.q.length <= 500 && (!m.domain || m.domain === domain)) askTyped(m.q);
};
window.addEventListener("snowy-theme", announceRoom);
$("q-popout").onclick = () => {
  openDrawer(null);
  window.open(`/questions.html?domain=${domain}`, "snowy-presenter", "popup,width=520,height=760");
};

// ---------- voice ----------
function iceGatheringComplete(pc) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ICE_GATHER_MS);
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

async function* readEvents(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop();
    for (const frame of frames) {
      const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
      if (data) yield JSON.parse(data);
    }
  }
}

class VoiceCall {
  constructor() {
    this.pc = null;
    this.channel = null;
    this.mic = null;
    this.closed = false;
    this.buffer = { user: "", assistant: "" };
    this.partials = { user: null, assistant: null };
    this.timers = { user: null, assistant: null };
    this.lastUserAddressed = true;
    this.handled = new Set();
    // Diagnostics: event-type ring buffer, per-interval counts, mic peak.
    this.eventRing = [];
    this.eventCounts = {};
    this.peak = 0;
    this.lastUserSnippet = "";
  }

  /** WebAudio level meter on the mic stream + 5 s diag reports. */
  startMeter() {
    const box = $("micdiag");
    const bar = $("mic-level");
    const track = this.mic.getAudioTracks()[0];
    $("mic-device").textContent = track?.label || "(unknown mic)";
    if (box) box.hidden = false;
    try {
      this.audioCtx = new AudioContext();
      this.audioCtx.resume().catch(() => undefined);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 512;
      // Clone so the meter keeps reading even while the sent track is disabled.
      this.meterTrack = track?.clone();
      this.audioCtx.createMediaStreamSource(new MediaStream(this.meterTrack ? [this.meterTrack] : [])).connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      const tick = () => {
        if (this.closed) return;
        analyser.getByteTimeDomainData(data);
        let max = 0;
        for (const v of data) max = Math.max(max, Math.abs(v - 128));
        const level = max / 128;
        this.peak = Math.max(this.peak, level);
        if (bar) bar.style.width = `${Math.min(100, Math.round(level * 140))}%`;
        this.raf = requestAnimationFrame(tick);
      };
      tick();
    } catch (error) {
      console.warn("Mic meter unavailable", error);
    }
    this.diagTimer = setInterval(() => {
      diag("tick", { peak: Math.round(this.peak * 100) / 100, events: this.eventCounts, lastUser: this.lastUserSnippet, trackEnabled: track?.enabled, trackMuted: track?.muted, readyState: track?.readyState, muted, ctx: this.audioCtx?.state, pc: this.pc?.connectionState });
      this.peak = 0;
      this.eventCounts = {};
    }, 5000);
  }

  diagConnect() {
    const track = this.mic?.getAudioTracks()[0];
    diag("connect", { device: snip(track?.label), trackEnabled: track?.enabled, trackMuted: track?.muted, readyState: track?.readyState, handsfree: ui.handsfree.checked, wake: ui.wake.checked, muted, sampleRate: track?.getSettings?.().sampleRate ?? this.audioCtx?.sampleRate, channel: this.channel?.label });
  }

  async start() {
    setStatus("connecting", "Mic…");
    this.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    this.setTalking(micWanted());
    this.startMeter();
    setStatus("connecting", "Connecting…");
    this.pc = new RTCPeerConnection();
    this.pc.ontrack = (event) => (ui.audio.srcObject = event.streams[0] ?? new MediaStream([event.track]));
    this.pc.onconnectionstatechange = () => {
      const state = this.pc?.connectionState;
      archLocal("webrtc", `WebRTC ${state}`, { state });
      if (state === "connected") this.setTalking(micWanted());
      if (state === "failed") this.stop("The voice connection failed.");
    };
    this.mic.getAudioTracks().forEach((t) => this.pc.addTrack(t, this.mic));
    this.attach(this.pc.createDataChannel("oai-events"));
    this.pc.ondatachannel = (event) => this.attach(event.channel);
    await this.pc.setLocalDescription(await this.pc.createOffer());
    const iceStarted = performance.now();
    await iceGatheringComplete(this.pc);
    archLocal("webrtc", "SDP offer ready (ICE gathered)", {}, Math.round(performance.now() - iceStarted));
    const body = await postJson("/api/session", { sdp: this.pc.localDescription.sdp, sessionId });
    if (this.closed) return;
    await this.pc.setRemoteDescription({ type: "answer", sdp: body.sdp });
    note(body.briefed ? "Voice connected. Today's brief is loaded." : "Voice connected (no brief: every question goes to Snowflake).");
    this.diagConnect();
  }

  /**
   * Hands-free: the mic is on unless muted; the wake-word gate decides what
   * Snowy answers. Otherwise push-to-talk: on only while held.
   */
  setTalking(on) {
    this.mic?.getAudioTracks().forEach((t) => (t.enabled = on));
    if (this.micOn !== on) archLocal("mic", on ? (ui.handsfree.checked ? "Mic live (hands-free)" : "Mic live (push-to-talk)") : "Mic muted", { state: ui.handsfree.checked ? "hands-free" : "push-to-talk" });
    this.micOn = on;
    const badge = $("mic-badge");
    if (badge) badge.hidden = !(ui.handsfree.checked && !on);
    syncPtt(on);
    if (!this.closed && this.pc) setStatus(on ? "listening" : "live", liveText(on));
  }

  attach(channel) {
    this.channel = channel;
    channel.onmessage = (m) => {
      try {
        this.onEvent(JSON.parse(m.data));
      } catch (error) {
        console.warn("Bad frame", error);
      }
    };
    channel.onclose = () => !this.closed && this.stop("The voice service ended the session.");
  }

  send(event) {
    if (this.channel?.readyState === "open") this.channel.send(JSON.stringify(event));
  }

  onEvent(event) {
    const type = String(event?.type ?? "?");
    this.eventRing.push(type);
    if (this.eventRing.length > 200) this.eventRing.shift();
    this.eventCounts[type] = (this.eventCounts[type] ?? 0) + 1;
    switch (event.type) {
      case EVENTS.inputDelta:
        setOrb("listening", 1800);
        return this.delta("user", event.delta);
      case EVENTS.outputDelta:
        if (!this.buffer.assistant) archLocal("speakers", "Snowy speaking (model audio)");
        setOrb("speaking", 1800);
        this.delta("assistant", event.delta);
        return guide.stream(this.buffer.assistant);
      case EVENTS.delegationCreated:
        archLocal("model", "Delegation created", { delegationId: event.delegation?.id });
        return void this.onDelegation(event.delegation ?? {});
      case "error":
        console.error("Voice service error", event);
        return;
      default:
        if (/speech_started$/.test(event.type ?? "")) {
          archLocal("model", "Speech started (model VAD)");
          setOrb("listening", 4000);
        }
        else if (/speech_stopped$/.test(event.type ?? "")) archLocal("model", "Speech stopped (model VAD)");
    }
  }

  delta(side, text) {
    if (!text) return;
    this.buffer[side] += text;
    const who = side === "user" ? speaker : "Snowy";
    if (!this.partials[side]) this.partials[side] = addLine(who, "", { cls: "partial" });
    this.partials[side].lastChild.textContent = this.buffer[side];
    if (side === "user") showYou(this.buffer[side]);
    clearTimeout(this.timers[side]);
    this.timers[side] = setTimeout(() => this.flush(side), TRANSCRIPT_IDLE_MS);
  }

  flush(side) {
    clearTimeout(this.timers[side]);
    const text = this.buffer[side].trim();
    this.buffer[side] = "";
    if (side === "assistant") guide.reset();
    const line = this.partials[side];
    this.partials[side] = null;
    if (!text) return line?.remove();
    line?.classList.remove("partial");
    const who = side === "user" ? speaker : "Snowy";
    persist(who, text);
    if (side === "user") {
      // Wake-word gate (stub): a turn without "Snowy" is room conversation,
      // unless it follows Snowy's last answer closely (persona allows follow-ups).
      const followUp = Date.now() - (this.lastAssistantAt ?? 0) < FOLLOW_UP_MS;
      const wake = wakeMatch(text);
      this.lastUserAddressed = !ui.wake.checked || !!wake || followUp;
      archLocal("wake", !ui.wake.checked ? "Wake gate off: turn sent" : wake ? "Wake word detected" : followUp ? "Follow-up (no wake word needed)" : "Turn ignored (no wake word)", { chars: text.length });
      this.lastUserSnippet = snip(text);
      diag("turn", { addressed: this.lastUserAddressed, wake, followUp, gate: ui.wake.checked, snippet: snip(text) });
      if (!this.lastUserAddressed) toast(`Heard: '${snip(text)}' — say 'Hey Snowy' first`);
      if (this.lastUserAddressed) archQuestion(text);
      if (!this.lastUserAddressed) line?.classList.add("ignored");
      turns.push({ role: "user", text: `${speaker}: ${text}` });
      // "Open it", "page two", "close it": the voice model sometimes says "opening it" without
      // delegating, so the page viewer acts on the words directly whenever a document is cited.
      if (this.lastUserAddressed) docVoiceCommand(text);
      // One writer per turn: the early preview may fill the wait, but never lands after the turn's answer.
      const gen = (this.turnGen = (this.turnGen ?? 0) + 1);
      if (this.lastUserAddressed) {
        fetch(`/api/fast?q=${encodeURIComponent(text)}&domain=${domain}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((fast) => {
            if (!fast || gen !== this.turnGen || this.answeredGen === gen) return;
            fast.canvas ? showCanvas(fast.canvas) : showChart(fast.chart);
          })
          .catch(() => undefined);
      }
    } else {
      turns.push({ role: "assistant", text });
      this.lastAssistantAt = Date.now();
      ui.answer.classList.remove("thinking");
      ui.answer.textContent = text;
    }
  }

  say(id, content) {
    archLocal("model", "Answer appended to voice model", { delegationId: id, chars: content.length });
    this.send({ type: EVENTS.commentaryAppend, event_id: nextEventId("answer"), delegation_id: id, content });
  }

  async onDelegation({ id, target }) {
    if (!id || target !== "client" || this.handled.has(id)) return;
    this.handled.add(id);
    // The question's last words may still be buffered.
    this.flush("user");
    if (!this.lastUserAddressed) return this.say(id, "Nobody addressed Snowy; this was room conversation. Say nothing.");
    setStatus("thinking", "Checking Snowflake…");
    ui.answer.textContent = "Pulling that from Snowflake now…";
    ui.answer.classList.add("thinking");
    let settled = false;
    try {
      const response = await fetch("/api/delegate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delegationId: id, sessionId, domain, turns: turns.slice(-12), screen: screenText() }),
      });
      if (!response.ok) throw new Error(`Delegation failed (${response.status})`);
      for await (const event of readEvents(response)) {
        if (event.type === "progress") {
          this.send({ type: EVENTS.thinkingAppend, event_id: nextEventId("progress"), delegation_id: id, content: event.text });
          continue;
        }
        this.say(id, event.text);
        settled = true;
        if (event.type === "answer") {
          this.answeredGen = this.turnGen;
          render(event);
          note(`Answered from ${event.source ?? "agent"} in ${event.totalMs} ms.`);
        } else {
          setOrb("error");
          note(event.detail ?? "Lookup failed.");
        }
        break;
      }
      if (!settled) throw new Error("The lookup ended without an answer.");
    } catch (error) {
      setOrb("error");
      if (!settled) this.say(id, "The lookup failed. Say briefly that you couldn't reach the data and offer to try again.");
      note(String(error.message ?? error));
    } finally {
      if (!this.closed) setStatus("live", liveText(micWanted()));
    }
  }

  stop(reason) {
    if (this.closed) return;
    this.closed = true;
    this.flush("user");
    this.flush("assistant");
    this.channel?.close();
    this.pc?.close();
    this.mic?.getTracks().forEach((t) => t.stop());
    this.meterTrack?.stop();
    clearInterval(this.diagTimer);
    cancelAnimationFrame(this.raf);
    this.audioCtx?.close().catch(() => undefined);
    const box = $("micdiag");
    if (box) box.hidden = true;
    diag("stop", { reason: snip(reason), lastEvents: this.eventRing.slice(-15) });
    if (reason) note(reason);
    call = null;
    ui.call.textContent = "Start voice";
    ui.ptt.disabled = true;
    syncPtt(false);
    setStatus("idle", "Ready");
  }
}

ui.call.onclick = async () => {
  if (call) return call.stop("Voice ended.");
  call = new VoiceCall();
  // A mute left over from the previous call must not silence this one.
  muted = false;
  held = false;
  ui.call.textContent = "End voice";
  try {
    await call.start();
    ui.ptt.disabled = false;
  } catch (error) {
    call?.stop();
    // 400 / 5xx from session create are often transient at the gateway: offer a retry.
    const transient = error.status === 400 || error.status >= 500;
    note(`Voice unavailable: ${error.message ?? error}. The typed box still works.`);
    if (transient) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "link retry";
      retry.textContent = "Try again";
      retry.onclick = () => {
        retry.remove();
        if (!call) ui.call.click();
      };
      ui.transcript.lastElementChild?.append(" ", retry);
    }
  }
};

// ---------- mic modes: hands-free (default) or hold-to-talk ----------
let muted = false;
let held = false;
const micWanted = () => (ui.handsfree.checked ? !muted : held);
function liveText(on) {
  if (ui.handsfree.checked) return on ? "Live · listening for “Snowy”" : "Live · muted";
  return on ? "Listening…" : "Live · hold to talk";
}
function syncPtt(on) {
  ui.ptt.classList.toggle("held", on);
  if (ui.handsfree.checked) {
    ui.ptt.textContent = muted ? "Unmute" : "Mute";
    ui.ptt.title = "Mute the room mic (or press M)";
    ui.ptt.setAttribute("aria-pressed", String(muted));
  } else {
    ui.ptt.textContent = on ? "Listening…" : "Hold to talk";
    ui.ptt.title = "Hold to talk (or hold Space)";
    ui.ptt.removeAttribute("aria-pressed");
  }
}
const applyMic = () => (call ? call.setTalking(micWanted()) : syncPtt(false));
const hold = (on) => {
  if (ui.handsfree.checked || !call || ui.ptt.disabled) return;
  held = on;
  applyMic();
};
const toggleMute = () => {
  if (!ui.handsfree.checked || !call || ui.ptt.disabled) return;
  muted = !muted;
  applyMic();
};
ui.handsfree.onchange = () => {
  muted = false;
  held = false;
  applyMic();
};
ui.ptt.addEventListener("click", toggleMute);
ui.ptt.addEventListener("pointerdown", () => hold(true));
for (const e of ["pointerup", "pointerleave", "pointercancel"]) ui.ptt.addEventListener(e, () => hold(false));
const typing = () => ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName) || document.activeElement?.isContentEditable;

// ---------- drawers (Transcript | Actions | Questions), settings, typed ask ----------
const scrim = $("scrim");
let openDrawerName = null;
function openDrawer(name) {
  if (openDrawerName === name) name = null;
  if (name && $("view-stage").classList.contains("off")) archTab("stage");
  openDrawerName = name;
  for (const d of document.querySelectorAll(".drawer")) {
    const on = d.id === `drawer-${name}`;
    d.classList.toggle("open", on);
    d.setAttribute("aria-hidden", String(!on));
  }
  for (const b of document.querySelectorAll("[data-drawer]")) b.setAttribute("aria-pressed", String(b.dataset.drawer === name));
  scrim.hidden = !name;
  if (name === "transcript") ui.transcript.scrollTop = ui.transcript.scrollHeight;
}
for (const b of document.querySelectorAll("[data-drawer]")) b.onclick = () => openDrawer(b.dataset.drawer);
for (const b of document.querySelectorAll(".dclose")) b.onclick = () => openDrawer(null);
scrim.onclick = () => openDrawer(null);
const settingsBtn = $("settings-btn");
const settingsPop = $("settings-pop");
function toggleSettings(on = settingsPop.hidden) {
  settingsPop.hidden = !on;
  settingsBtn.setAttribute("aria-expanded", String(on));
}
settingsBtn.onclick = (e) => {
  e.stopPropagation();
  toggleSettings();
};
document.addEventListener("click", (e) => {
  if (!settingsPop.hidden && !e.target.closest(".settings")) toggleSettings(false);
});
const askToggle = $("ask-toggle");
function toggleAsk(on = ui.ask.hidden) {
  ui.ask.hidden = !on;
  $("cap-you").hidden = on;
  askToggle.setAttribute("aria-expanded", String(on));
  if (on) ui.q.focus();
}
askToggle.onclick = () => toggleAsk();
ui.q.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.stopPropagation();
    toggleAsk(false);
  }
});
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!settingsPop.hidden) toggleSettings(false);
    else if (openDrawerName) openDrawer(null);
    return;
  }
  if (typing() || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  const name = { KeyR: "transcript", KeyI: "actions", KeyQ: "questions" }[e.code];
  if (name) openDrawer(name);
});
window.addEventListener("keydown", (e) => {
  if (typing() || e.repeat) return;
  if ((e.code === "KeyT" || e.code === "KeyA") && !e.metaKey && !e.ctrlKey && !e.altKey) archTab();
  if (e.code === "Space" && !ui.handsfree.checked) {
    e.preventDefault();
    hold(true);
  }
  if (e.code === "KeyM" && !e.metaKey && !e.ctrlKey && !e.altKey) toggleMute();
});
window.addEventListener("keyup", (e) => e.code === "Space" && !typing() && hold(false));
syncPtt(false);

// ---------- demo reset ----------
const EMPTY_TRANSCRIPT = ui.transcript.innerHTML;
const emptyActions = () => {
  const li = document.createElement("li");
  li.className = "empty";
  li.textContent = DOMAIN_TEXT[domain].actions;
  return li;
};
/** Clear the room screen for a new session. */
function clearRoom() {
  call?.stop();
  showSources([]);
  newSession();
  turns.length = 0;
  ui.transcript.innerHTML = EMPTY_TRANSCRIPT;
  ui.actions.replaceChildren(emptyActions());
  ui.decisions.replaceChildren();
  ui.summary.textContent = "";
  ui.decisionsWrap.hidden = true;
  ui.answer.classList.remove("thinking");
  ui.answer.textContent = "";
  showYou("");
  syncBadge();
  setOrb("idle");
  muted = false;
  held = false;
  syncPtt(false);
}
async function defaultChart() {
  // The room opens on a question, not a chart: the first thing someone asks builds the screen.
  showCanvas({ layout: "hero", blocks: [{ kind: "welcome", id: "w-open", title: "", src: "app", describe: "opening screen, no chart yet", text: "Good morning. What do you want to know?" }] });
}
async function resetDemo(all) {
  const old = sessionId;
  clearRoom();
  try {
    await postJson("/api/reset", { sessionId: old, all });
    note(all ? "Demo reset. All demo history cleared." : "Demo reset. New session started.");
  } catch (error) {
    note(`Reset: screen cleared, but Snowflake rows were not deleted (${error.message ?? error}).`);
  }
  await defaultChart();
}
ui.reset.onclick = () => {
  toggleSettings(false);
  ui.resetAll.checked = false;
  ui.resetDialog.showModal();
};
ui.resetDialog.addEventListener("close", () => {
  if (ui.resetDialog.returnValue === "ok") resetDemo(ui.resetAll.checked);
});
// ---------- sources: cited document passages, opened as the real page with the lines highlighted ----------
let openSources = [];
function showSources(list) {
  openSources = Array.isArray(list) ? list : [];
  const box = $("sources");
  box.replaceChildren();
  box.hidden = !openSources.length;
  if (!openSources.length) return;
  const label = document.createElement("div");
  label.className = "label";
  label.textContent = "Sources";
  box.append(label);
  openSources.forEach((c, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "source-chip";
    const n = document.createElement("span");
    n.className = "n";
    n.textContent = String(i + 1);
    const t = document.createElement("span");
    t.textContent = c.title;
    const pg = document.createElement("span");
    pg.className = "pg";
    pg.textContent = `p. ${c.page}`;
    b.append(n, t, pg);
    b.onclick = () => openDoc(c);
    box.append(b);
  });
}
let docView = null;
function openDoc(c, page = c.page) {
  docView = { c, page };
  $("doc-title").textContent = c.title;
  $("doc-meta").textContent = `${c.docId} · page ${page} of ${c.pageCount}`;
  const holder = $("doc-page");
  holder.replaceChildren();
  const img = document.createElement("img");
  img.alt = `${c.title}, page ${page}`;
  img.src = `/api/doc/page?doc=${encodeURIComponent(c.docId)}&page=${page}`;
  holder.append(img);
  // Every cited passage on this page is highlighted, not only the one that was clicked.
  for (const s of openSources) {
    if (s.docId !== c.docId || s.page !== page) continue;
    for (const h of s.highlights) {
      const d = document.createElement("div");
      d.className = "hl";
      d.style.cssText = `left:${h.x * 100}%;top:${h.y * 100}%;width:${h.w * 100}%;height:${h.h * 100}%`;
      holder.append(d);
    }
  }
  const here = openSources.filter((s) => s.docId === c.docId && s.page === page);
  $("doc-snippet").textContent = here.length ? here.map((s) => s.snippet).join("\n\n") : "No passage was cited on this page.";
  $("doc-prev").disabled = page <= 1;
  $("doc-next").disabled = page >= c.pageCount;
  if (!$("doc-dialog").open) $("doc-dialog").showModal();
}
$("doc-prev").onclick = () => docView && openDoc(docView.c, docView.page - 1);
$("doc-next").onclick = () => docView && openDoc(docView.c, docView.page + 1);
$("doc-close").onclick = () => $("doc-dialog").close();

// A document word with an open verb ("open the policy", "show me the page"), or a short "open it" / "pull that up".
const DOC_OPEN = /\b(open|pull up|bring up|show me|show us|go to|turn to|flip to|take me to)\b.*\b(document|doc|source|citation|page|contract|policy|playbook|agreement|exhibit|procedure)\b/;
const DOC_OPEN_IT = /\b(open|pull up|bring up) (it|that|this)\b|\b(pull|bring) (it|that) up\b/;
const DOC_CLOSE = /\b(close|hide|dismiss|put away)\b.*\b(it|that|this|document|doc|source|page|viewer|contract|policy|playbook|agreement)\b/;
const PAGE_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
/** Voice commands for the page viewer, run in the browser (only once a document is cited). */
function docVoiceCommand(text) {
  if (!openSources.length) return false;
  const q = text.toLowerCase();
  const open = $("doc-dialog").open;
  if (DOC_CLOSE.test(q)) {
    if (open) $("doc-dialog").close();
    return open;
  }
  const pageM = /\bpage (\d+|one|two|three|four|five|six)\b/.exec(q);
  const step = /\bnext page\b/.test(q) ? 1 : /\b(previous|prior|last) page\b/.test(q) ? -1 : 0;
  if (step && open && docView) {
    const p = docView.page + step;
    if (p >= 1 && p <= docView.c.pageCount) openDoc(docView.c, p);
    return true;
  }
  const openIt = DOC_OPEN_IT.test(q) && q.split(/\s+/).length <= 8;
  if (!DOC_OPEN.test(q) && !openIt && !pageM) return false;
  // Which cited document: one named by a word in its title ("the contract"), else the first.
  const named = openSources.find((s) => s.title.toLowerCase().split(/\W+/).some((w) => w.length > 5 && q.includes(w)));
  const c = named ?? (open && docView ? docView.c : openSources[0]);
  const page = pageM ? (/^\d+$/.test(pageM[1]) ? Number(pageM[1]) : PAGE_WORDS[pageM[1]]) : c.page;
  openDoc(c, Math.min(Math.max(1, page), c.pageCount));
  return true;
}
$("doc-dialog").addEventListener("click", (e) => e.target === $("doc-dialog") && $("doc-dialog").close());

// ---------- refresh data: roll the demo data forward so the latest day is today ----------
const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const daysBehind = () => Math.round((Date.parse(`${localToday()}T12:00:00Z`) - Date.parse(`${config.today ?? localToday()}T12:00:00Z`)) / 86_400_000);
const longDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
function showDataStatus() {
  if (!config.today) return;
  // Low-cost deployments turn data refresh off: keep the status, hide the action.
  ui.refreshBtn.hidden = config.dataRefresh === false;
  const behind = daysBehind();
  ui.dataStatus.classList.toggle("stale", behind > 0);
  ui.dataStatus.textContent = behind > 0 ? `Data through ${longDate(config.today)}: ${behind} day${behind === 1 ? "" : "s"} behind today.` : `Data through ${longDate(config.today)}: current.`;
  ui.refreshBtn.textContent = behind > 0 ? "Refresh data" : "Refresh data (already current)";
}
ui.refreshBtn.onclick = () => {
  toggleSettings(false);
  $("refresh-text").textContent = daysBehind() > 0
    ? `Moves every date in the demo data forward ${daysBehind()} day${daysBehind() === 1 ? "" : "s"}, so the latest day is ${longDate(localToday())}. All numbers and stories stay the same.`
    : "The data already runs through today. Refreshing again changes nothing.";
  ui.refreshDialog.showModal();
};
ui.refreshDialog.addEventListener("close", () => {
  if (ui.refreshDialog.returnValue === "ok") refreshData();
});
async function refreshData() {
  const overlay = document.createElement("div");
  overlay.className = "refreshing-overlay";
  overlay.textContent = "Refreshing the demo data...";
  document.body.append(overlay);
  call?.stop();
  try {
    await postJson("/api/refresh-data", { date: localToday() });
    const started = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, 2000));
      const s = await fetch("/api/refresh-status").then((r) => r.json());
      overlay.textContent = `Refreshing the demo data... ${Math.round((Date.now() - started) / 1000)} s`;
      if (s.state === "done") break;
      if (s.state === "error") throw new Error(s.message || "Refresh failed.");
      if (Date.now() - started > 15 * 60_000) throw new Error("Refresh is taking too long.");
    }
    overlay.textContent = "Done. Reloading...";
    setTimeout(() => location.reload(), 600);
  } catch (error) {
    overlay.remove();
    note(`Refresh failed: ${error.message ?? error}`);
  }
}

window.addEventListener("pagehide", () => call?.stop());

// ---------- boot / domain (Provider | Payer) ----------
function applyDomainText() {
  const t = DOMAIN_TEXT[domain];
  document.title = `Snowy · ${t.title}`;
  $("subtitle").textContent = t.sub;
  ui.q.placeholder = t.placeholder;
  for (const b of document.querySelectorAll("#domain button")) b.setAttribute("aria-pressed", String(b.dataset.domain === domain));
  document.body.dataset.domain = domain;
}
async function loadDomain() {
  applyDomainText();
  renderSamples();
  try {
    const c = await (await fetch(`/api/config?domain=${domain}`)).json();
    config = { metrics: {}, ...c };
    showDataStatus();
    archNames({ ...c.arch, title: c.title, domainLabel: domain === "payer" ? "Payer" : "Provider" });
    $("today").textContent = new Date(`${c.today}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
    if (!c.liveMetrics) note("Live metrics are still connecting to Snowflake; typed questions go to the agent until then.");
  } catch {
    // the room still works through the agent
  }
  await defaultChart();
}
async function switchDomain(next) {
  if (next === domain) return;
  domain = next;
  localStorage.setItem("snowy-domain", domain);
  announceRoom();
  // A domain switch is a new meeting: end the call and start a fresh session.
  clearRoom();
  await loadDomain();
  note(`Switched to ${DOMAIN_TEXT[domain].title}. New session started.`);
}
for (const b of document.querySelectorAll("#domain button")) b.onclick = () => switchDomain(b.dataset.domain);
ui.actions.replaceChildren(emptyActions());
loadDomain();

// ---------- drag Snowy anywhere (double-click puts him back) ----------
(function draggableMascot() {
  const m = document.getElementById("mascot");
  if (!m) return;
  let off = { x: 0, y: 0 };
  try {
    off = { x: 0, y: 0, ...JSON.parse(localStorage.getItem("snowy-mascot-pos") || "{}") };
  } catch {}
  const apply = () => {
    // Keep him on screen after a resize: clamp the offset to the viewport.
    m.style.transform = "";
    const r = m.getBoundingClientRect();
    off.x = Math.min(Math.max(off.x, -r.left), window.innerWidth - r.right);
    off.y = Math.min(Math.max(off.y, -r.top), window.innerHeight - r.bottom);
    m.style.transform = off.x || off.y ? `translate(${off.x}px, ${off.y}px)` : "";
  };
  let start = null;
  m.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    m.style.setProperty("--gx", "0px");
    m.style.setProperty("--gy", "0px");
    start = { px: e.clientX, py: e.clientY, x: off.x, y: off.y };
    m.setPointerCapture(e.pointerId);
    m.classList.add("dragging");
    e.preventDefault();
  });
  m.addEventListener("pointermove", (e) => {
    if (!start) return;
    off.x = start.x + e.clientX - start.px;
    off.y = start.y + e.clientY - start.py;
    apply();
  });
  const end = () => {
    if (!start) return;
    start = null;
    m.classList.remove("dragging");
    localStorage.setItem("snowy-mascot-pos", JSON.stringify({ x: off.x, y: off.y }));
  };
  m.addEventListener("pointerup", end);
  m.addEventListener("pointercancel", end);
  m.addEventListener("dblclick", () => {
    off = { x: 0, y: 0 };
    apply();
    localStorage.removeItem("snowy-mascot-pos");
  });
  m.title = "Drag Snowy anywhere; double-click to put him back";
  window.addEventListener("resize", apply);
  requestAnimationFrame(apply);
})();
