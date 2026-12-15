import type { Config } from "./config.js";
import { errorText } from "./errors.js";

/** One Cortex Agents message. The API takes only user and assistant roles. */
export type AgentMessage = {
  role: "user" | "assistant";
  content: { type: "text"; text: string }[];
};

/** What the delegation layer needs to hear about a run as it streams. */
export type AgentRunCallbacks = {
  /** A response.status event: planning, executing_tools, proceeding_to_answer, … */
  onStatus?: (status: string, message?: string) => void;
  /** A response.tool_use event, by tool type (e.g. system_execute_sql). */
  onToolUse?: (toolType: string) => void;
  /** A system_execute_sql tool_result: the SQL the agent ran and its result set. */
  onSqlResult?: (result: AgentSqlResult) => void;
};

/**
 * One system_execute_sql tool_result. Observed shape: content[0].json holds
 * query_id, sql and result_set (SQL API jsonv2: data rows of strings plus
 * resultSetMetaData.rowType and numRows); status is "success" or an error.
 */
export type AgentSqlResult = {
  ok: boolean;
  sql?: string;
  queryId?: string;
  columns: { name: string; type: string }[];
  rows: (string | null)[][];
  /** Rows the query produced; more than rows.length when the stream truncated them. */
  numRows: number;
  error?: string;
};

export type AgentRunResult = {
  text: string;
  toolTypes: string[];
  totalMs: number;
  /** Persisted assistant message id, when the run was on a thread. */
  assistantMessageId?: number;
  /** system_execute_sql results, in stream order. */
  sqlResults: AgentSqlResult[];
  /** Data to Chart output: Vega-Lite specs, in stream order. */
  chartResults: AgentChartResult[];
  /** Passages from the document search tool that the answer cites, in stream order. */
  citations: { chunkId: string; title: string; text: string }[];
  /** The ```canvas {json}``` block the agent appended (already removed from text), parsed. */
  canvasRaw?: unknown;
  /** Why a canvas block was present but unparseable. */
  canvasError?: string;
};

/**
 * One Data to Chart chart. Observed shape: a `response.chart` event with
 * `chart_spec` (a Vega-Lite v5 spec as a JSON string, data inline in
 * data.values); the data_to_chart tool_result carries the same spec(s) in
 * content[0].json.charts[] (strings). We keep the response.chart one and only
 * fall back to the tool_result when no response.chart arrives.
 */
export type AgentChartResult = { spec: Record<string, unknown>; from: "response.chart" | "tool_result" };

/** Pull a trailing ```canvas {json}``` block out of the answer text. */
export function extractCanvas(text: string): { text: string; raw?: unknown; error?: string } {
  const m = text.match(/```\s*canvas\s*\n?([\s\S]*?)(```|$)/i);
  if (!m) return { text };
  const rest = (text.slice(0, m.index) + text.slice((m.index ?? 0) + m[0].length)).trim();
  try {
    return { text: rest, raw: JSON.parse(m[1].trim()) };
  } catch (error) {
    return { text: rest, error: `canvas JSON: ${errorText(error).slice(0, 120)}` };
  }
}

/** Where to continue a Cortex Agents thread: the last assistant message, or 0 to start it. */
export type AgentThread = { threadId: number; parentMessageId: number };

export class AgentError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AgentError";
  }
}

export type SseFrame = { event?: string; data: string };

/**
 * Split complete SSE frames off a growing buffer.
 *
 * Frames end at a blank line, `data:` may repeat and is joined with a newline,
 * and lines starting with ':' are keepalive comments.
 */
export function parseFrames(buffer: string): { frames: SseFrame[]; rest: string } {
  const chunks = buffer.replace(/\r\n/g, "\n").split("\n\n");
  const rest = chunks.pop() ?? "";
  const frames: SseFrame[] = [];
  for (const chunk of chunks) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of chunk.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trim());
    }
    if (data.length > 0) frames.push({ event, data: data.join("\n") });
  }
  return { frames, rest };
}

type RunState = { text: string; finalText?: string; toolTypes: string[]; textBlock?: unknown; assistantMessageId?: number; sqlResults?: AgentSqlResult[]; charts?: AgentChartResult[]; toolCharts?: AgentChartResult[]; citations?: { chunkId: string; title: string; text: string }[] };

function parseSpec(value: unknown): Record<string, unknown> | null {
  try {
    const spec = typeof value === "string" ? JSON.parse(value) : value;
    return spec && typeof spec === "object" && !Array.isArray(spec) ? (spec as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function sqlResultFrom(payload: Record<string, unknown>): AgentSqlResult {
  const content = (payload.content as { json?: any }[] | undefined) ?? [];
  const json = content.find((c) => c?.json)?.json ?? {};
  const set = json.result_set ?? {};
  const meta = set.resultSetMetaData ?? {};
  const rows: (string | null)[][] = Array.isArray(set.data) ? set.data : [];
  const ok = String(payload.status ?? "") === "success" && Boolean(json.result_set);
  return {
    ok,
    sql: typeof json.sql === "string" ? json.sql : undefined,
    queryId: json.query_id ?? set.statementHandle,
    columns: (meta.rowType ?? []).map((c: any) => ({ name: String(c.name), type: String(c.type).toLowerCase() })),
    rows,
    numRows: Number(meta.numRows ?? rows.length),
    ...(ok ? {} : { error: String(json.error ?? json.message ?? payload.status ?? "no result set").slice(0, 300) }),
  };
}

/**
 * Apply one Agents API frame. Unknown event types are ignored: the stream
 * carries many (thinking, tables, charts, annotations) that a voice answer does
 * not use, and new ones appear without notice.
 */
export function applyFrame(frame: SseFrame, state: RunState, callbacks: AgentRunCallbacks): void {
  if (frame.data === "[DONE]") return;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(frame.data);
  } catch {
    return;
  }
  const type = frame.event || (typeof payload.type === "string" ? payload.type : "");

  switch (type) {
    case "response.text.delta": {
      // Text blocks with no tool call between them are one answer: keep both,
      // with a space between.
      const block = payload.content_index;
      if (state.text && block !== undefined && block !== state.textBlock) state.text += " ";
      state.textBlock = block;
      state.text += String(payload.text ?? payload.delta ?? "");
      break;
    }
    case "response.text":
      // Some runs send the whole answer once instead of, or as well as, deltas.
      if (typeof payload.text === "string") state.finalText = payload.text;
      break;
    case "response.status": {
      const status = String(payload.status ?? "");
      if (status) callbacks.onStatus?.(status, payload.message != null ? String(payload.message) : undefined);
      break;
    }
    case "response.tool_use": {
      // Text written before a tool call is the agent thinking aloud ("No name
      // given, so use the next meeting's prescriber."), not the answer: the
      // answer is the text after the last tool call.
      state.text = "";
      state.finalText = undefined;
      const toolUse = payload.tool_use as Record<string, unknown> | undefined;
      const toolType = String(payload.tool_type ?? toolUse?.type ?? payload.type ?? "tool");
      if (!state.toolTypes.includes(toolType)) state.toolTypes.push(toolType);
      callbacks.onToolUse?.(toolType);
      break;
    }
    case "response.text.annotation": {
      const a = payload.annotation as { type?: unknown; doc_id?: unknown; doc_title?: unknown; text?: unknown } | undefined;
      if (a?.type === "cortex_search_citation" && typeof a.doc_id === "string") (state.citations ??= []).push({ chunkId: a.doc_id, title: String(a.doc_title ?? ""), text: String(a.text ?? "") });
      break;
    }
    case "response.chart": {
      const spec = parseSpec(payload.chart_spec);
      if (spec) (state.charts ??= []).push({ spec, from: "response.chart" });
      break;
    }
    case "response.tool_result": {
      if (payload.type === "data_to_chart") {
        const json = ((payload.content as { json?: any }[] | undefined) ?? []).find((c) => c?.json)?.json;
        for (const c of Array.isArray(json?.charts) ? json.charts : []) {
          const spec = parseSpec(c);
          if (spec) (state.toolCharts ??= []).push({ spec, from: "tool_result" });
        }
        break;
      }
      if (payload.type !== "system_execute_sql") break;
      const result = sqlResultFrom(payload);
      (state.sqlResults ??= []).push(result);
      callbacks.onSqlResult?.(result);
      break;
    }
    case "metadata": {
      // Thread runs persist both messages; the assistant id is the next parent.
      const meta = payload.metadata as { role?: unknown; message_id?: unknown } | undefined;
      if (meta?.role === "assistant" && meta.message_id != null) state.assistantMessageId = Number(meta.message_id);
      break;
    }
    case "error": {
      const nested = payload.error as { message?: unknown } | undefined;
      throw new AgentError(`Cortex Agent error: ${String(payload.message ?? nested?.message ?? frame.data)}`);
    }
    default:
      break;
  }
}

export function agentRunUrl(config: Config): string {
  return (
    `${config.snowflakeUrl}/api/v2/databases/${encodeURIComponent(config.agentDatabase)}` +
    `/schemas/${encodeURIComponent(config.agentSchema)}` +
    `/agents/${encodeURIComponent(config.agentName)}:run`
  );
}

function describeHttpError(status: number, body: string, config: Config): string {
  const target = `${config.agentDatabase}.${config.agentSchema}.${config.agentName}`;
  const detail = body.slice(0, 300);
  if (status === 401) return `Cortex Agents refused the token (401). ${detail}`;
  if (status === 403) return `The role may not use agent ${target} (403). Check the grants in setup.sql. ${detail}`;
  if (status === 404) return `Agent ${target} not found (404). Run snowflake/setup.sql or check AGENT_*. ${detail}`;
  return `Cortex Agents request failed (${status}). ${detail}`;
}

/** Create a Cortex Agents thread, one per room session. */
export async function createThread(config: Config, authHeaders: Record<string, string>, name: string, fetchImpl: typeof fetch = fetch): Promise<number> {
  const response = await fetchImpl(`${config.snowflakeUrl}/api/v2/cortex/threads`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ origin_application: "snowy_exec_room", thread_name: name.slice(0, 100) }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) throw new AgentError(`Create thread failed (${response.status}). ${text.slice(0, 200)}`, response.status);
  const body = JSON.parse(text) as { thread_id?: unknown } | number;
  const id = typeof body === "object" ? Number(body.thread_id) : Number(body);
  if (!Number.isFinite(id)) throw new AgentError(`Create thread returned no thread_id: ${text.slice(0, 200)}`);
  return id;
}

/** Run the agent once, streaming, and return its final text. */
export async function runAgent(
  config: Config,
  messages: AgentMessage[],
  authHeaders: Record<string, string>,
  callbacks: AgentRunCallbacks = {},
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  thread?: AgentThread,
): Promise<AgentRunResult> {
  const startedAt = Date.now();
  const timeout = AbortSignal.timeout(config.agentTimeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  const url = agentRunUrl(config);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(
        thread ? { thread_id: thread.threadId, parent_message_id: thread.parentMessageId, messages, stream: true } : { messages, stream: true },
      ),
      signal: combined,
    });
  } catch (error) {
    throw new AgentError(`Cortex Agents run: no response from ${new URL(url).host} (${errorText(error)}).`, undefined, {
      cause: error,
    });
  }
  if (!response.ok) {
    throw new AgentError(describeHttpError(response.status, await response.text().catch(() => ""), config), response.status);
  }
  if (!response.body) throw new AgentError("Cortex Agents returned no body.");

  const state: RunState = { text: "", toolTypes: [] };
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parsed = parseFrames(buffer);
    buffer = parsed.rest;
    for (const frame of parsed.frames) applyFrame(frame, state, callbacks);
  }
  for (const frame of parseFrames(`${buffer}\n\n`).frames) applyFrame(frame, state, callbacks);

  const canvas = extractCanvas((state.text || state.finalText || "").trim());
  return {
    text: canvas.text,
    canvasRaw: canvas.raw,
    canvasError: canvas.error,
    chartResults: state.charts?.length ? state.charts : state.toolCharts ?? [],
    toolTypes: state.toolTypes,
    totalMs: Date.now() - startedAt,
    assistantMessageId: state.assistantMessageId,
    sqlResults: state.sqlResults ?? [],
    citations: state.citations ?? [],
  };
}
