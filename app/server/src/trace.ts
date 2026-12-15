import { AsyncLocalStorage } from "node:async_hooks";
import type http from "node:http";

/**
 * Request tracing for the architecture view. One trace per request; stages
 * anywhere below the route call span()/mark() and land on the request's trace
 * through AsyncLocalStorage. Steps carry object names and timings only: never
 * tokens, bindings or result rows (SQL text is cut to 300 characters).
 */

export type StepStatus = "running" | "ok" | "error" | "info";
export type Step = { i: number; node: string; label: string; detail: Record<string, unknown>; startMs: number; ms: number; status: StepStatus };
export type Trace = {
  id: string;
  sessionId: string;
  domain: string;
  kind: string;
  startedAt: string;
  status: "running" | "ok" | "error";
  source?: string;
  totalMs?: number;
  steps: Step[];
};

const KEEP_PER_SESSION = 20;
const MAX_SESSIONS = 300;
export const MAX_STREAMS_PER_SESSION = 4;

type Live = { trace: Trace; t0: number; key: string };
const als = new AsyncLocalStorage<Live>();
const store = new Map<string, Trace[]>();
const streams = new Map<string, Set<http.ServerResponse>>();
let seq = 0;

/** Traces are keyed by signed-in user and room session, so one user cannot watch another's. */
export const traceKey = (user: string, sessionId: string) => `${user}|${sessionId}`;

function publish(key: string, event: string, data: unknown): void {
  const set = streams.get(key);
  if (!set) return;
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set) if (!res.writableEnded) res.write(frame);
}

const clip = (v: unknown, max = 300) => (typeof v === "string" && v.length > max ? `${v.slice(0, max)}…` : v);
function clean(detail: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) if (v !== undefined && v !== null && v !== "") out[k] = clip(v);
  return out;
}

/** Run `fn` with a new trace as the current one. No sessionId: no trace. */
export async function withTrace<T>(user: string, sessionId: string, domain: string, kind: string, fn: () => Promise<T>): Promise<T> {
  if (!sessionId) return fn();
  const key = traceKey(user, sessionId);
  const trace: Trace = { id: `t${Date.now().toString(36)}${(++seq).toString(36)}`, sessionId, domain, kind, startedAt: new Date().toISOString(), status: "running", steps: [] };
  const list = store.get(key) ?? [];
  list.push(trace);
  if (list.length > KEEP_PER_SESSION) list.splice(0, list.length - KEEP_PER_SESSION);
  store.delete(key);
  store.set(key, list);
  if (store.size > MAX_SESSIONS) store.delete(store.keys().next().value as string);
  const live: Live = { trace, t0: performance.now(), key };
  publish(key, "start", { ...trace, steps: [] });
  try {
    const result = await als.run(live, fn);
    finish(live, "ok");
    return result;
  } catch (error) {
    finish(live, "error");
    throw error;
  }
}

function finish(live: Live, status: "ok" | "error"): void {
  const t = live.trace;
  if (t.status !== "running") return;
  t.status = status;
  t.totalMs = Math.round(performance.now() - live.t0);
  for (const s of t.steps) if (s.status === "running") s.status = status;
  publish(live.key, "trace", t);
}

/** Record which path answered (fast, chart, agent, ...) on the current trace. */
export function setSource(source: string): void {
  const live = als.getStore();
  if (live) live.trace.source = source;
}

export type Span = { end: (status?: StepStatus, detail?: Record<string, unknown>) => void };
const NOOP: Span = { end: () => undefined };

/** Start a timed step on the current trace; call end() when the stage is done. */
export function span(node: string, label: string, detail?: Record<string, unknown>): Span {
  const live = als.getStore();
  if (!live) return NOOP;
  const started = performance.now();
  const step: Step = { i: live.trace.steps.length, node, label, detail: clean(detail), startMs: Math.round(started - live.t0), ms: 0, status: "running" };
  live.trace.steps.push(step);
  publish(live.key, "step", { traceId: live.trace.id, step });
  let done = false;
  return {
    end(status = "ok", more) {
      if (done) return;
      done = true;
      step.ms = Math.round(performance.now() - started);
      step.status = status;
      if (more) Object.assign(step.detail, clean(more));
      publish(live.key, "step", { traceId: live.trace.id, step });
    },
  };
}

/** An instant step (a decision or an event), optionally with a known duration. */
export function mark(node: string, label: string, detail?: Record<string, unknown>, ms = 0): void {
  const live = als.getStore();
  if (!live) return;
  const now = Math.round(performance.now() - live.t0);
  const step: Step = { i: live.trace.steps.length, node, label, detail: clean(detail), startMs: Math.max(0, now - ms), ms, status: "info" };
  live.trace.steps.push(step);
  publish(live.key, "step", { traceId: live.trace.id, step });
}

/** Time an async stage as one step. */
export async function traced<T>(node: string, label: string, detail: Record<string, unknown>, fn: () => Promise<T>, after?: (value: T) => Record<string, unknown>): Promise<T> {
  const s = span(node, label, detail);
  try {
    const value = await fn();
    s.end("ok", after?.(value));
    return value;
  } catch (error) {
    s.end("error", { error: String((error as Error)?.message ?? error).slice(0, 160) });
    throw error;
  }
}

export function tracesFor(user: string, sessionId: string): Trace[] {
  return store.get(traceKey(user, sessionId)) ?? [];
}

/** Attach an SSE response to a session's trace stream. False: too many streams already. */
export function subscribe(user: string, sessionId: string, res: http.ServerResponse): boolean {
  const key = traceKey(user, sessionId);
  const set = streams.get(key) ?? new Set();
  if (set.size >= MAX_STREAMS_PER_SESSION) return false;
  set.add(res);
  streams.set(key, set);
  res.on("close", () => {
    set.delete(res);
    if (!set.size) streams.delete(key);
  });
  return true;
}
