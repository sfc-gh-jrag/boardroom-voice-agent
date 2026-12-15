// "How did Snowy do that?" tab: pipeline lanes driven by real request traces.
// Server steps arrive on /api/trace/stream (one trace per request); the browser
// adds its own steps (mic, wake gate, WebRTC, voice model events) through
// archLocal(). Each step becomes a hop between lane nodes; a pulse travels the
// hops as the events arrive. Chips replay any of the last 20 traces.

const SVG = "http://www.w3.org/2000/svg";
const $ = (id) => document.getElementById(id);
const BASE_W = 1200;
let W = BASE_W; // viewBox width follows the panel's aspect (node x positions stretch)
const TOP = 6;
const LH = 104;
const H = TOP + LH * 5 + 46;
const NW = 158;
const NH = 54;
const KEEP = 20;

const LANES = [
  { id: "room", title: "Room", sub: "mic · speakers · screen" },
  { id: "browser", title: "Browser", sub: "wake gate · WebRTC" },
  { id: "gw", title: "AI Gateway", sub: "voice session" },
  { id: "app", title: "Snowy app", sub: "on App Runtime" },
  { id: "sf", title: "Snowflake", sub: "Agent · semantic SQL · WH · AI" },
];
const laneIndex = Object.fromEntries(LANES.map((l, i) => [l.id, i]));

const short = (fqn) => String(fqn || "").split(".").slice(-2).join(".");
const clipText = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

/** Node layout; titles and subtitles come from the domain's real object names. */
function nodeDefs(n) {
  return {
    mic: { lane: "room", x: 300, title: "Room mic", sub: "shared · hands-free" },
    speakers: { lane: "room", x: 560, title: "Speakers", sub: "Snowy's voice" },
    screen: { lane: "room", x: 1060, title: "Room screen", sub: "chart · action items" },
    webrtc: { lane: "browser", x: 300, title: "WebRTC", sub: "audio + event channel" },
    wake: { lane: "browser", x: 820, title: "Wake gate", sub: "“Hey Snowy” · local" },
    ui: { lane: "browser", x: 1060, title: "Room UI", sub: "typed box · renders" },
    gateway: { lane: "gw", x: 300, title: "AI Gateway", sub: `gateway “${n.gateway}”` },
    model: { lane: "gw", x: 560, title: n.liveModel, sub: "realtime voice" },
    router: { lane: "app", x: 560, title: "Snowy router", sub: `runs as ${n.role}` },
    metrics: { lane: "app", x: 820, title: "Live metrics", sub: `Live SQL on semantic view · ${n.warehouse}` },
    chart: { lane: "app", x: 1060, title: "Chart engine", sub: "live SQL · aggregated in Snowflake" },
    agent: { lane: "sf", x: 246, title: "Cortex Agent", sub: short(n.agent) },
    analyst: { lane: "sf", x: 419, title: "Agent SQL generation", sub: `semantic view · ${short(n.semanticView)}` },
    warehouse: { lane: "sf", x: 592, title: "Warehouse", sub: n.warehouse },
    brief: { lane: "sf", x: 765, title: "Briefing view", sub: short(n.briefView) },
    llm: { lane: "sf", x: 938, title: "AI_COMPLETE", sub: n.noteModel },
    roomdb: { lane: "sf", x: 1111, title: "Room tables", sub: "ROOM_* · procedures" },
  };
}
const nodeY = (d) => TOP + laneIndex[d.lane] * LH + LH / 2;

// Short tag shown on the edge label for a hop into each node.
const TAG = { metrics: "live SQL", chart: "chart", brief: "briefing", analyst: "text→SQL", warehouse: "SQL", agent: "agent", llm: "COMPLETE", roomdb: "CALL", gateway: "session", model: "SDP", ui: "answer", screen: "render", router: "request", wake: "transcript", webrtc: "mic audio", speakers: "speech" };
const EDGE_TAG = { "webrtc>model": "audio", "ui>model": "answer text", "model>router": "delegation", "screen>ui": "typed", "agent>warehouse": "execute_sql", "agent>analyst": "semantic ctx" };
const SF_LANE = new Set(["agent", "analyst", "warehouse", "brief", "llm", "roomdb"]);
const AGENT_PHASE = /^Agent( tool)?:/;

const state = {
  names: { gateway: "snowflake", liveModel: "openai-gpt-live-1", role: "VOICE_ROOM_ROLE", schema: "VOICE_EXEC_ROOM.OPS", briefView: "", semanticView: "", warehouse: "VOICE_ROOM_WH", agent: "", noteModel: "claude-haiku-4-5", title: "", rows: 0 },
  nodes: {},
  sessionId: "",
  traces: [], // oldest first
  selected: null, // trace id being shown
  liveId: null, // trace currently running on the server
  pendingLocal: [], // browser steps that precede the server trace (typed box, wake gate)
  pendingQ: null,
  tab: "stage",
};

// ---------- trace bookkeeping ----------
function newTrace(meta) {
  const t = { id: meta.id, kind: meta.kind, source: meta.source, status: meta.status ?? "running", totalMs: meta.totalMs, q: meta.q ?? "", t0: meta.t0 ?? Date.now(), events: [], steps: new Map() };
  state.traces.push(t);
  while (state.traces.length > KEEP) state.traces.shift();
  return t;
}
const traceById = (id) => state.traces.find((t) => t.id === id);
const shown = () => traceById(state.selected);

// ---------- svg helpers ----------
function el(name, attrs = {}, text) {
  const node = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}
let svg, edgeG, nodeG, lblG, pulseDot;

function draw() {
  const box = $("how-lanes");
  const aspect = box.clientWidth > 0 && box.clientHeight > 0 ? box.clientWidth / box.clientHeight : BASE_W / H;
  W = Math.round(Math.min(2000, Math.max(BASE_W, H * aspect)));
  const k = (W - 190) / (BASE_W - 190);
  state.nodes = Object.fromEntries(Object.entries(nodeDefs(state.names)).map(([id, d]) => [id, { ...d, x: 150 + (d.x - 150) * k }]));
  svg = el("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "xMidYMid meet", role: "img", "aria-label": "Pipeline lanes" });
  const defs = el("defs");
  const f = el("filter", { id: "how-glow", x: "-50%", y: "-50%", width: "200%", height: "200%" });
  f.append(el("feGaussianBlur", { stdDeviation: 5, result: "b" }));
  const m = el("feMerge");
  m.append(el("feMergeNode", { in: "b" }), el("feMergeNode", { in: "SourceGraphic" }));
  f.append(m);
  defs.append(f);
  svg.append(defs);
  LANES.forEach((l, i) => {
    const y = TOP + i * LH;
    svg.append(el("rect", { class: `hl-lane ${i % 2 ? "alt" : ""} lane-${l.id}`, x: 0, y, width: W, height: LH - 4, rx: 10 }));
    if (l.id === "sf") svg.append(el("rect", { class: "hl-sfbox", x: 2, y: y + 2, width: W - 4, height: LH - 8, rx: 9 }));
    svg.append(el("text", { class: "lane-l", x: 14, y: y + LH / 2 - 4 }, l.title));
    svg.append(el("text", { class: "lane-s", x: 14, y: y + LH / 2 + 14 }, l.id === "room" && state.names.title ? clipText(state.names.title, 20) : l.sub));
  });
  edgeG = el("g");
  nodeG = el("g");
  lblG = el("g");
  svg.append(edgeG, nodeG);
  for (const [id, d] of Object.entries(state.nodes)) {
    const y = nodeY(d);
    const g = el("g", { class: `hnode lane-${d.lane}`, id: `hn-${id}` });
    g.append(el("rect", { x: d.x - NW / 2, y: y - NH / 2, width: NW, height: NH, rx: 12 }));
    g.append(el("text", { class: "nt", x: d.x, y: y - 4, "text-anchor": "middle" }, clipText(d.title, 19)));
    g.append(el("text", { class: "ns", x: d.x, y: y + 14, "text-anchor": "middle" }, clipText(d.sub || "—", 25)));
    const title = el("title", {}, `${d.title} · ${d.sub}`);
    g.append(title);
    nodeG.append(g);
  }
  pulseDot = el("circle", { r: 9, class: "hpulse", opacity: 0, filter: "url(#how-glow)" });
  svg.append(lblG, pulseDot);
  $("how-lanes").replaceChildren(svg);
}

function pathD(a, b) {
  const A = state.nodes[a];
  const B = state.nodes[b];
  const x1 = A.x;
  const x2 = B.x;
  const y1 = nodeY(A);
  const y2 = nodeY(B);
  if (A.lane === B.lane) {
    // Same lane: arc above (below for the Snowflake lane, which has room at the bottom).
    const dir = A.lane === "sf" ? 1 : -1;
    const a = y1 + (dir * NH) / 2;
    const c = a + dir * (26 + Math.abs(x2 - x1) * 0.06);
    const s = Math.sign(x2 - x1);
    return `M${x1 + s * 30},${a} C${x1 + s * 30},${c} ${x2 - s * 30},${c} ${x2 - s * 30},${a}`;
  }
  const down = y2 > y1;
  const ya = y1 + ((down ? 1 : -1) * NH) / 2;
  const yb = y2 - ((down ? 1 : -1) * NH) / 2;
  const my = (ya + yb) / 2;
  return `M${x1},${ya} C${x1},${my} ${x2},${my} ${x2},${yb}`;
}

// ---------- hop mapping: a step to a (from, to) edge ----------
function hopForStep(step, t) {
  const { node, label } = step;
  if (node === "router") {
    if (/^POST \/api\/(ask|session)/.test(label)) return ["ui", "router"];
    if (/^POST \/api\/delegate/.test(label)) return ["model", "router"];
    if (/Answer streamed/.test(label)) return ["router", "ui"];
    return null; // routing decisions: logged, no hop
  }
  if (node === "model") return ["gateway", "model"];
  if (node === "agent" && AGENT_PHASE.test(label)) {
    const tool = String(step.detail?.toolType ?? "");
    if (/^Agent tool:/.test(label)) {
      if (/sql/i.test(tool)) return ["agent", "warehouse"];
      if (/analyst|semantic/i.test(tool)) return ["agent", "analyst"];
    }
    return ["router", "agent", "phase"];
  }
  if (node === "warehouse" && /from agent/.test(label)) return ["agent", "warehouse"];
  if (node === "warehouse" && t.cursor === "analyst") return ["analyst", "warehouse"];
  if (state.nodes[node] && node !== "router") return ["router", node];
  return null;
}
const LOCAL_HOP = {
  mic: () => ["mic", "webrtc"],
  webrtc: () => ["webrtc", "model"],
  wake: () => ["model", "wake"],
  speakers: () => ["model", "speakers"],
  screen: () => ["ui", "screen"],
  ui: (label) => (/Typed/.test(label) ? ["screen", "ui"] : ["router", "ui"]),
  model: (label) => (/Answer appended/.test(label) ? ["ui", "model"] : /Delegation/.test(label) ? null : ["webrtc", "model"]),
};

// ---------- rendering state for the trace on screen ----------
let view = null; // { id, edges: Map, order: [] }
function resetView(t) {
  view = { id: t?.id ?? null, edges: new Map(), cursor: null, hopByStep: new Map() };
  queue.length = 0;
  pulseDot?.setAttribute("opacity", 0);
  edgeG?.replaceChildren();
  lblG?.replaceChildren();
  svg?.querySelectorAll(".hnode").forEach((g) => g.classList.remove("used", "hot", "err", "run"));
  $("how-cur").textContent = t ? chipName(t, state.traces.indexOf(t)) + (t.q ? ` · “${clipText(t.q, 70)}”` : "") : "—";
}

function edgeFor(a, b) {
  const key = `${a}>${b}`;
  let e = view.edges.get(key);
  if (e) return e;
  const d = pathD(a, b);
  const path = el("path", { d, class: "hedge" });
  edgeG.append(path);
  const g = el("g", { class: "hlbl" });
  const rect = el("rect", { rx: 7, height: 22 });
  const text = el("text", { y: 15 });
  const bg = el("g", { class: "hbadge" });
  bg.append(el("rect", { rx: 9, height: 18 }), el("text", { y: 13, "text-anchor": "middle" }));
  g.append(rect, text, bg);
  lblG.append(g);
  e = { key, a, b, path, g, rect, text, badge: bg, count: 0, phases: 0, ms: 0, running: 0, tag: EDGE_TAG[key] ?? TAG[b] ?? "" };
  view.edges.set(key, e);
  return e;
}

const fmt = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`);
const fmtRel = (ms) => `${ms < 0 ? "−" : "+"}${(Math.abs(ms) / 1000).toFixed(1)} s`;

function setLabel(e) {
  const timing = e.running > 0 && !e.ms ? "…" : e.ms > 0 ? fmt(e.ms) : "";
  const txt = [e.tag, timing].filter(Boolean).join(" ") || "·";
  e.text.textContent = txt;
  e.g.classList.toggle("soft", !e.ms);
  const n = e.phases || (e.count > 1 ? e.count : 0);
  e.badge.style.display = n ? "" : "none";
  e.badge.querySelector("text").textContent = e.phases ? `${e.phases} phases` : `×${n}`;
  e.g.querySelector("title")?.remove();
  e.g.append(el("title", {}, `${state.nodes[e.a].title} → ${state.nodes[e.b].title}: ${txt}${e.phases ? ` · ${e.phases} agent status phases (see log / waterfall)` : ""}`));
  relayout();
}

// Label placement: try the edge midpoint, then slide along the edge and offset
// perpendicular until the label's box clears nodes and labels already placed.
function measure(e) {
  let w = 0;
  try {
    w = e.text.getComputedTextLength();
  } catch {
    w = 0;
  }
  if (!w) w = e.text.textContent.length * 7.6;
  const bw = e.badge.style.display === "none" ? 0 : Math.max(26, e.badge.querySelector("text").textContent.length * 6.4 + 12);
  return { tw: w, bw, w: w + 16 + (bw ? bw + 4 : 0), h: 22 };
}
const hit = (r, s) => r.x < s.x + s.w && r.x + r.w > s.x && r.y < s.y + s.h && r.y + r.h > s.y;
function overlap(r, s) {
  const x = Math.min(r.x + r.w, s.x + s.w) - Math.max(r.x, s.x);
  const y = Math.min(r.y + r.h, s.y + s.h) - Math.max(r.y, s.y);
  return x > 0 && y > 0 ? x * y : 0;
}
function relayout() {
  if (!view) return;
  const pad = 3;
  const obstacles = Object.values(state.nodes).map((d) => ({ x: d.x - NW / 2 - pad, y: nodeY(d) - NH / 2 - pad, w: NW + 2 * pad, h: NH + 2 * pad }));
  const placed = [];
  const ts = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82];
  const offs = [0, -16, 16, -30, 30, -44, 44, -62, 62, -80, 80, -100, 100];
  for (const e of view.edges.values()) {
    const m = measure(e);
    const len = e.path.getTotalLength();
    let best = null;
    let bestCost = Infinity;
    outer: for (const off of offs) {
      for (const t of ts) {
        const p = e.path.getPointAtLength(len * t);
        const q = e.path.getPointAtLength(Math.min(len, len * t + 1));
        let nx = -(q.y - p.y);
        let ny = q.x - p.x;
        const nl = Math.hypot(nx, ny) || 1;
        nx /= nl;
        ny /= nl;
        const cx = p.x + nx * off;
        const cy = p.y + ny * off;
        const r = { x: cx - m.w / 2, y: cy - m.h / 2, w: m.w, h: m.h };
        if (r.x < 2 || r.x + r.w > W - 2 || r.y < 2 || r.y + r.h > H - 2) continue;
        let cost = 0;
        for (const o of obstacles) cost += overlap(r, o) * 2;
        for (const o of placed) cost += overlap(r, o) * 3;
        if (!cost) {
          best = r;
          break outer;
        }
        cost += Math.abs(off) + Math.abs(t - 0.5) * 40;
        if (cost < bestCost) {
          bestCost = cost;
          best = r;
        }
      }
    }
    if (!best) {
      const p = e.path.getPointAtLength(len / 2);
      best = { x: p.x - m.w / 2, y: p.y - m.h / 2, w: m.w, h: m.h };
    }
    placed.push({ x: best.x - 2, y: best.y - 2, w: best.w + 4, h: best.h + 4 });
    e.g.setAttribute("transform", `translate(${best.x.toFixed(1)},${best.y.toFixed(1)})`);
    e.rect.setAttribute("width", m.w);
    e.text.setAttribute("x", 8);
    if (m.bw) {
      e.badge.setAttribute("transform", `translate(${8 + m.tw + 4},2)`);
      e.badge.querySelector("rect").setAttribute("width", m.bw);
      e.badge.querySelector("text").setAttribute("x", m.bw / 2);
    }
  }
}
/** For the verifier: overlapping pairs among hop labels and nodes (empty = clean). */
export function archLabelOverlaps() {
  if (!view) return [];
  const boxes = [...view.edges.values()].map((e) => {
    const [x, y] = (e.g.getAttribute("transform") || "translate(0,0)").match(/-?[\d.]+/g).map(Number);
    return { x, y, w: Number(e.rect.getAttribute("width")), h: 22 };
  });
  const keys = [...view.edges.keys()];
  const ids = Object.keys(state.nodes);
  const nodes = Object.values(state.nodes).map((d) => ({ x: d.x - NW / 2, y: nodeY(d) - NH / 2, w: NW, h: NH }));
  const hits = [];
  boxes.forEach((b, i) => {
    for (let j = i + 1; j < boxes.length; j++) if (hit(b, boxes[j])) hits.push(`${keys[i]} x ${keys[j]}`);
    nodes.forEach((o, j) => hit(b, o) && hits.push(`${keys[i]} x node ${ids[j]}`));
  });
  for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) if (hit(nodes[i], nodes[j])) hits.push(`node ${ids[i]} x node ${ids[j]}`);
  return hits;
}

// ---------- pulse: hops play in arrival order; a backlog plays faster ----------
const queue = [];
let animating = false;
let quiet = false; // redraws (resize, theme) replay without pulses
function enqueuePulse(e) {
  if (quiet) {
    e.path.classList.add("done");
    return;
  }
  queue.push(e);
  if (!animating) nextPulse();
}
function nextPulse() {
  const e = queue.shift();
  if (!e || !view || !view.edges.has(e.key)) {
    animating = false;
    pulseDot?.setAttribute("opacity", 0);
    svg?.querySelectorAll(".hnode.hot").forEach((g) => g.classList.remove("hot"));
    return;
  }
  animating = true;
  const len = e.path.getTotalLength();
  const dur = Math.max(160, 620 / Math.max(1, queue.length / 2));
  const t0 = performance.now();
  e.path.classList.add("live");
  const frame = (now) => {
    if (!view || !view.edges.has(e.key)) return nextPulse();
    const k = Math.min(1, (now - t0) / dur);
    const p = e.path.getPointAtLength(len * k);
    pulseDot.setAttribute("cx", p.x);
    pulseDot.setAttribute("cy", p.y);
    pulseDot.setAttribute("opacity", 1);
    svg.querySelectorAll(".hnode.hot").forEach((g) => g.classList.remove("hot"));
    $(`hn-${k < 0.5 ? e.a : e.b}`)?.classList.add("hot");
    if (k < 1) requestAnimationFrame(frame);
    else {
      e.path.classList.remove("live");
      e.path.classList.add("done");
      nextPulse();
    }
  };
  requestAnimationFrame(frame);
}

function useNode(id, status) {
  const g = $(`hn-${id}`);
  if (!g) return;
  g.classList.add("used");
  g.classList.toggle("run", status === "running");
  if (status === "error") g.classList.add("err");
}

/** Apply one recorded event to the diagram (live or replay). */
function apply(t, ev) {
  if (!view || view.id !== t.id) return;
  let hop = null;
  let status = "info";
  let ms = 0;
  if (ev.type === "step") {
    const s = ev.step;
    status = s.status;
    ms = s.ms;
    // A span's start and end land on the same edge.
    hop = view.hopByStep.has(s.i) ? view.hopByStep.get(s.i) : hopForStep(s, view);
    view.hopByStep.set(s.i, hop);
    useNode(s.node, s.status);
    if (SF_LANE.has(s.node) && s.node !== "agent") view.cursor = s.node;
  } else if (ev.type === "local") {
    hop = LOCAL_HOP[ev.node]?.(ev.label) ?? null;
    useNode(ev.node, "ok");
    ms = ev.ms;
  } else if (ev.type === "done") {
    hop = ["ui", "screen"];
    useNode("screen", "ok");
  }
  if (!hop) return null;
  const [a, b, phase] = hop;
  if (!phase && ev.type === "step" && ev.step.node === "agent" && AGENT_PHASE.test(ev.step.label)) {
    const run = edgeFor("router", "agent");
    run.phases++;
    setLabel(run);
  }
  useNode(a, "ok");
  useNode(b, status);
  const e = edgeFor(a, b);
  const fresh = ev.type !== "step" || status === "running" || status === "info";
  if (phase) e.phases++;
  else if (fresh) e.count++;
  if (status === "running") e.running++;
  else if (ev.type === "step" && ev.step.status !== "info") e.running = Math.max(0, e.running - 1);
  if (ms > 0 && !phase) e.ms = b === "agent" ? Math.max(e.ms, ms) : e.ms + ms;
  if (status === "error") e.g.classList.add("err");
  setLabel(e);
  if (fresh) enqueuePulse(e);
  return hop;
}

// ---------- event log (live, newest first) ----------
function logEvent(t, title, desc, rel, cls = "") {
  const list = $("how-log");
  list.querySelector(".empty")?.remove();
  const row = document.createElement("div");
  row.className = `ev ${cls}`;
  const a = document.createElement("div");
  a.className = "t";
  a.textContent = rel;
  const d = document.createElement("div");
  d.className = "d";
  const s = document.createElement("span");
  s.textContent = title;
  const small = document.createElement("small");
  small.textContent = desc;
  d.append(s, small);
  row.append(a, d);
  list.prepend(row);
  while (list.children.length > 150) list.lastElementChild.remove();
  $("how-logcount").textContent = `${state.traces.length} request${state.traces.length === 1 ? "" : "s"}`;
}
const DETAIL_KEYS = ["why", "semanticView", "agent", "threadId", "toolType", "model", "gateway", "warehouse", "rows", "queryId", "procedure", "view", "metric", "type", "delegationId", "state", "actionId", "message", "error"];
const detailText = (detail = {}) => DETAIL_KEYS.filter((k) => detail[k] !== undefined && detail[k] !== "").map((k) => `${k}: ${detail[k]}`).join(" · ");
function hopTitle(hop, node) {
  if (hop) return `${state.nodes[hop[0]]?.title} → ${state.nodes[hop[1]]?.title}`;
  return state.nodes[node]?.title ?? node;
}

// ---------- waterfall: agent status phases grouped under "Cortex Agent run" ----------
function waterfall(t) {
  const box = $("how-wf");
  box.replaceChildren();
  if (!t) {
    $("how-wftot").textContent = "";
    return;
  }
  const steps = [...t.steps.values()].sort((a, b) => a.startMs - b.startMs || a.i - b.i);
  const total = Math.max(1, t.totalMs ?? Math.max(...steps.map((s) => s.startMs + s.ms), 1));
  $("how-wftot").textContent = `${chipName(t, state.traces.indexOf(t))} · ${t.source ?? t.kind} · ${t.status === "running" ? "running…" : `measured total ${fmt(t.totalMs ?? total)}`}`;
  const run = steps.find((s) => s.node === "agent" && s.label === "Cortex Agent run");
  const isChild = (s) => run && s !== run && ((s.node === "agent" && AGENT_PHASE.test(s.label)) || /Answer streamed/.test(s.label));
  const children = steps.filter(isChild);
  const runEnd = run ? run.startMs + (run.ms || total - run.startMs) : 0;
  children.forEach((c, i) => {
    if (c.ms > 0 || /Answer streamed/.test(c.label)) return;
    const next = children.slice(i + 1).find((n) => !/Answer streamed/.test(n.label));
    c._dur = Math.max(0, (next ? next.startMs : runEnd) - c.startMs);
  });
  const row = (s, cls, name, dur) => {
    const r = document.createElement("div");
    r.className = `wf-row lane-${state.nodes[s.node]?.lane ?? "app"} ${s.status} ${cls}`;
    const n = document.createElement("span");
    n.className = "wf-name";
    n.textContent = name;
    n.title = `${state.nodes[s.node]?.title ?? s.node}: ${s.label}${detailText(s.detail) ? ` · ${detailText(s.detail)}` : ""}`;
    const track = document.createElement("span");
    track.className = "wf-track";
    const bar = document.createElement("span");
    bar.className = dur > 0 ? "wf-bar" : "wf-tick";
    bar.style.left = `${Math.min(99.4, (s.startMs / total) * 100)}%`;
    if (dur > 0) bar.style.width = `${Math.max(0.5, Math.min(100 - (s.startMs / total) * 100, (dur / total) * 100))}%`;
    track.append(bar);
    const ms = document.createElement("span");
    ms.className = "wf-ms";
    ms.textContent = s.status === "running" ? "…" : dur > 0 ? fmt(dur) : `@${fmt(s.startMs)}`;
    r.append(n, track, ms);
    return r;
  };
  for (const s of steps) {
    if (isChild(s)) continue;
    const r = row(s, s === run ? "parent" : "", s === run ? `Cortex Agent run · ${children.filter((c) => AGENT_PHASE.test(c.label)).length} phases` : s.label, s.ms);
    box.append(r);
    if (s === run) {
      const kids = document.createElement("div");
      kids.className = "wf-kids";
      for (const c of children) kids.append(row(c, "child", c.label.replace(/^Agent:\s*/, "").replace(/^Agent tool:\s*/, "tool · "), c.ms || c._dur || 0));
      box.append(kids);
      r.querySelector(".wf-name").onclick = () => kids.classList.toggle("collapsed");
      r.querySelector(".wf-name").classList.add("toggle");
    }
  }
  if (!steps.length) box.textContent = "No measured steps yet.";
}

// ---------- question chips ----------
function chipName(t, i) {
  if (!t) return "";
  if (t.kind === "typed" || t.kind === "voice") {
    const n = state.traces.slice(0, i + 1).filter((x) => x.kind === "typed" || x.kind === "voice").length;
    return `Q${n}`;
  }
  return { session: "Voice setup", action: "Action", wrapup: "Wrap-up" }[t.kind] ?? t.kind;
}
function chips() {
  const box = $("how-chips");
  box.replaceChildren();
  state.traces.forEach((t, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `chip${t.id === state.selected ? " on" : ""}${t.status === "running" ? " running" : ""}${t.status === "error" ? " error" : ""}`;
    const what = t.q ? clipText(t.q, 26) : t.source ?? t.kind;
    b.textContent = `${chipName(t, i)} · ${what}`;
    b.title = `${t.q ? `“${t.q}” · ` : ""}${t.kind} · ${t.source ?? "—"} · ${t.totalMs != null ? fmt(t.totalMs) : "running"} — click to replay`;
    b.onclick = () => select(t.id, true);
    box.append(b);
  });
}

function select(id, replay) {
  const t = traceById(id);
  if (!t) return;
  state.selected = id;
  resetView(t);
  chips();
  waterfall(t);
  if (replay) for (const ev of t.events) apply(t, ev);
}

// ---------- live stream ----------
let source = null;
function connect() {
  source?.close();
  if (!state.sessionId) return;
  source = new EventSource(`/api/trace/stream?sessionId=${encodeURIComponent(state.sessionId)}`);
  source.addEventListener("start", (e) => {
    const meta = JSON.parse(e.data);
    const asks = meta.kind === "typed" || meta.kind === "voice";
    const q = asks && state.pendingQ && Date.now() - state.pendingQ.at < 20000 ? state.pendingQ.text : "";
    if (q) state.pendingQ = null;
    const t = newTrace({ ...meta, q, t0: Date.now() });
    state.liveId = t.id;
    select(t.id, false);
    logEvent(t, `${chipName(t, state.traces.indexOf(t))} · ${t.kind}`, q ? `“${q}”` : `request ${t.id}`, chipName(t, state.traces.indexOf(t)), "q");
    // Browser steps just before the request belong to it (typed box, wake gate).
    const pre = state.pendingLocal.filter((p) => Date.now() - p.at < 6000);
    state.pendingLocal = [];
    for (const p of pre) {
      const ev = { type: "local", node: p.node, label: p.label, detail: p.detail, ms: p.ms, rel: p.at - t.t0 };
      t.events.push(ev);
      apply(t, ev);
    }
  });
  source.addEventListener("step", (e) => {
    const { traceId, step } = JSON.parse(e.data);
    const t = traceById(traceId);
    if (!t) return;
    t.steps.set(step.i, step);
    const ev = { type: "step", step: { ...step, detail: { ...step.detail } } };
    t.events.push(ev);
    const applied = apply(t, ev);
    if (step.status !== "running") {
      const hop = applied ?? hopForStep(step, {});
      logEvent(t, hopTitle(hop, step.node), [step.label, step.ms > 0 ? fmt(step.ms) : "", detailText(step.detail)].filter(Boolean).join(" · "), fmtRel(step.startMs + step.ms), step.status === "error" ? "error" : "");
    }
    if (view?.id === t.id) waterfall(t);
  });
  source.addEventListener("trace", (e) => {
    const done = JSON.parse(e.data);
    const t = traceById(done.id);
    if (!t) return;
    Object.assign(t, { status: done.status, source: done.source, totalMs: done.totalMs });
    for (const s of done.steps) t.steps.set(s.i, s);
    const ev = { type: "done" };
    t.events.push(ev);
    apply(t, ev);
    if (state.liveId === t.id) state.liveId = null;
    logEvent(t, `Done · ${t.source ?? t.kind}`, `${t.status} · measured total ${fmt(t.totalMs ?? 0)}`, fmtRel(t.totalMs ?? 0), `done ${t.status}`);
    chips();
    if (view?.id === t.id) waterfall(t);
  });
}

/** Build replayable events from a finished server trace (from /api/trace). */
function eventsFrom(trace) {
  const evs = [];
  for (const s of [...trace.steps].sort((a, b) => a.startMs - b.startMs || a.i - b.i)) {
    if (s.status !== "info" && s.ms > 0) evs.push({ at: s.startMs, i: s.i, ev: { type: "step", step: { ...s, ms: 0, status: "running" } } });
    evs.push({ at: s.startMs + (s.status === "info" ? 0 : s.ms), i: s.i, ev: { type: "step", step: s } });
  }
  evs.sort((a, b) => a.at - b.at || a.i - b.i);
  return [...evs.map((x) => x.ev), { type: "done" }];
}

// ---------- public API ----------
/** Browser-side step: a hop between browser/room nodes plus a log line. */
export function archLocal(node, label, detail = {}, ms = 0) {
  const t = state.liveId ? traceById(state.liveId) : null;
  const last = state.traces[state.traces.length - 1];
  const target = t ?? (last && last.status !== "running" && Date.now() - last.t0 < (last.totalMs ?? 0) + 15000 && !/Typed|Wake|Follow-up|Turn ignored/.test(label) ? last : null);
  const hop = LOCAL_HOP[node]?.(label) ?? null;
  if (target) {
    const ev = { type: "local", node, label, detail, ms, rel: Date.now() - target.t0 };
    target.events.push(ev);
    apply(target, ev);
    logEvent(target, hopTitle(hop, node), [label, ms > 0 ? fmt(ms) : "", detailText(detail), "browser"].filter(Boolean).join(" · "), fmtRel(ev.rel), "local");
  } else {
    state.pendingLocal.push({ node, label, detail, ms, at: Date.now() });
    if (state.pendingLocal.length > 20) state.pendingLocal.shift();
    logEvent(null, hopTitle(hop, node), [label, ms > 0 ? fmt(ms) : "", detailText(detail), "browser"].filter(Boolean).join(" · "), "·", "local");
  }
}

/** The question text the next typed/voice trace answers (shown on its chip). */
export function archQuestion(text) {
  state.pendingQ = { text: String(text ?? "").trim(), at: Date.now() };
}

export function archSession(id) {
  state.sessionId = id;
  state.traces = [];
  state.selected = null;
  state.liveId = null;
  resetView(null);
  chips();
  waterfall(null);
  $("how-log").innerHTML = '<p class="empty">Ask a question to see each hop, newest first.</p>';
  $("how-logcount").textContent = "";
  connect();
  fetch(`/api/trace?sessionId=${encodeURIComponent(id)}`)
    .then((r) => (r.ok ? r.json() : []))
    .then((list) => {
      if (state.sessionId !== id || !list.length) return;
      const known = new Set(state.traces.map((t) => t.id));
      const old = list.filter((x) => !known.has(x.id)).map((x) => {
        const t = { id: x.id, kind: x.kind, source: x.source, status: x.status, totalMs: x.totalMs, q: "", t0: Date.parse(x.startedAt) || Date.now(), events: eventsFrom(x), steps: new Map(x.steps.map((s) => [s.i, s])) };
        return t;
      });
      state.traces = [...old, ...state.traces].slice(-KEEP);
      if (!state.selected && state.traces.length) select(state.traces[state.traces.length - 1].id, true);
      else chips();
    })
    .catch(() => undefined);
}

export function archNames(names) {
  Object.assign(state.names, Object.fromEntries(Object.entries(names ?? {}).filter(([, v]) => v)));
  draw();
  const t = shown();
  if (t) select(t.id, true);
  else resetView(null);
  $("how-domain").textContent = state.names.domainLabel ? `${state.names.domainLabel}${state.names.title ? ` · ${state.names.title}` : ""}` : state.names.title;
  $("how-gov").textContent =
    `Runs as ${state.names.role} · SQL, Cortex Agent (semantic-view SQL via system_execute_sql) and AI_COMPLETE stay inside Snowflake · ` +
    `Only room audio, today's briefing and Snowy's answer text reach the voice model provider (session set up via AI Gateway; audio flows browser ↔ provider over WebRTC) — no tables or raw rows`;
}

/** Switch header tabs: "stage" | "how" (no argument toggles). */
export function archTab(name) {
  const next = name ?? (state.tab === "how" ? "stage" : "how");
  state.tab = next;
  const how = next === "how";
  $("view-stage").classList.toggle("off", how);
  $("view-how").classList.toggle("off", !how);
  $("view-stage").setAttribute("aria-hidden", String(how));
  $("view-how").setAttribute("aria-hidden", String(!how));
  $("tab-stage").setAttribute("aria-selected", String(!how));
  $("tab-how").setAttribute("aria-selected", String(how));
  if (how) requestAnimationFrame(() => redraw());
}

function redraw() {
  const box = $("how-lanes");
  if (!box.clientWidth) return;
  draw();
  const t = shown();
  quiet = true;
  try {
    if (t) select(t.id, true);
    else resetView(null);
  } finally {
    quiet = false;
  }
}
let resizeT = 0;
new ResizeObserver(() => {
  clearTimeout(resizeT);
  resizeT = setTimeout(() => state.tab === "how" && redraw(), 120);
}).observe($("how-lanes"));

draw();
resetView(null);
