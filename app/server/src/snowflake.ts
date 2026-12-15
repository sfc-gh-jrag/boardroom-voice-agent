import type { Config } from "./config.js";
import { errorText } from "./errors.js";
import { span } from "./trace.js";

/** Architecture-view node and label for a statement (room procedure, room table write, or a warehouse query). */
function sqlNode(statement: string): { node: string; label: string } {
  const s = statement.trim();
  const proc = /^CALL\s+([\w.$"]+)/i.exec(s);
  if (proc) return { node: "roomdb", label: `CALL ${proc[1].split(".").pop()}` };
  const write = /^(INSERT\s+INTO|DELETE\s+FROM|UPDATE|MERGE\s+INTO)\s+([\w.$"]+)/i.exec(s);
  if (write) return { node: "roomdb", label: `${write[1].split(/\s+/)[0].toUpperCase()} ${write[2].split(".").pop()}` };
  if (/\bROOM_(TRANSCRIPT|DECISIONS)\b|\bACTION_ITEMS\b/i.test(s)) return { node: "roomdb", label: "Read room tables" };
  return { node: "warehouse", label: "SQL on warehouse" };
}

export type AuthFn = () => Record<string, string>;
export type Binding = { type: "TEXT" | "FIXED" | "DATE" | "TIMESTAMP_NTZ"; value: string };
export type Rows = (string | null)[][];

/** Text bindings for the SQL API, numbered from 1. */
export function binds(...values: (string | null)[]): Record<string, Binding> {
  const out: Record<string, Binding> = {};
  values.forEach((value, i) => (out[String(i + 1)] = { type: "TEXT", value: value ?? "" }));
  return out;
}

async function sqlFetch(config: Config, auth: AuthFn, url: string, init: RequestInit = {}): Promise<any> {
  const response = await fetch(url, {
    ...init,
    headers: { ...auth(), "Content-Type": "application/json", Accept: "application/json" },
    signal: init.signal ?? AbortSignal.timeout(60_000),
  });
  const body: any = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 202) {
    throw new Error(`SQL API ${response.status}: ${String(body?.message ?? "").slice(0, 300)}`);
  }
  return { status: response.status, body };
}

/**
 * Run one statement through the SQL API (/api/v2/statements) and return every
 * row, across result partitions. Values come back as strings (or null).
 */
export async function runSql(
  config: Config,
  auth: AuthFn,
  statement: string,
  bindings?: Record<string, Binding>,
): Promise<Rows> {
  return (await querySql(config, auth, statement, bindings)).rows;
}

export type Column = { name: string; type: string };

/** runSql plus the result columns (name and SQL API type), with a statement timeout in seconds. */
export async function querySql(
  config: Config,
  auth: AuthFn,
  statement: string,
  bindings?: Record<string, Binding>,
  timeoutSec = 60,
  label?: string,
): Promise<{ columns: Column[]; rows: Rows; queryId?: string }> {
  const where = sqlNode(statement);
  const step = span(where.node, label ?? where.label, { warehouse: config.warehouse, role: config.role, sql: statement.replace(/\s+/g, " ") });
  try {
    const out = await runStatement(config, auth, statement, bindings, timeoutSec);
    step.end("ok", { rows: out.rows.length, queryId: out.queryId });
    return out;
  } catch (error) {
    step.end("error", { error: errorText(error).slice(0, 160) });
    throw error;
  }
}

async function runStatement(
  config: Config,
  auth: AuthFn,
  statement: string,
  bindings: Record<string, Binding> | undefined,
  timeoutSec: number,
): Promise<{ columns: Column[]; rows: Rows; queryId?: string }> {
  const base = `${config.snowflakeUrl}/api/v2/statements`;
  let { status, body } = await sqlFetch(config, auth, base, {
    method: "POST",
    body: JSON.stringify({
      statement,
      ...(bindings ? { bindings } : {}),
      ...(config.warehouse ? { warehouse: config.warehouse } : {}),
      ...(config.role ? { role: config.role } : {}),
      timeout: timeoutSec,
    }),
  });
  const handle: string = body.statementHandle;
  // 202: still running. Poll until it is done.
  for (let i = 0; status === 202 && i < timeoutSec * 2; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    ({ status, body } = await sqlFetch(config, auth, `${base}/${handle}`));
  }
  const rows: Rows = [...(body.data ?? [])];
  const partitions: unknown[] = body.resultSetMetaData?.partitionInfo ?? [];
  for (let p = 1; p < partitions.length; p += 1) {
    const next = await sqlFetch(config, auth, `${base}/${handle}?partition=${p}`);
    rows.push(...(next.body.data ?? []));
  }
  const columns: Column[] = (body.resultSetMetaData?.rowType ?? []).map((c: any) => ({ name: String(c.name), type: String(c.type).toLowerCase() }));
  return { columns, rows, queryId: handle };
}

/** One non-streaming Cortex REST complete call; returns the text. */
export async function complete(config: Config, auth: AuthFn, system: string, user: string, maxTokens = 1024): Promise<string> {
  const step = span("llm", `Cortex COMPLETE · ${config.noteModel}`, { model: config.noteModel, api: "/api/v2/cortex/inference:complete" });
  try {
    const text = await completeOnce(config, auth, system, user, maxTokens);
    step.end("ok", { replyChars: text.length });
    return text;
  } catch (error) {
    step.end("error", { error: errorText(error).slice(0, 160) });
    throw error;
  }
}

async function completeOnce(config: Config, auth: AuthFn, system: string, user: string, maxTokens: number): Promise<string> {
  const url = `${config.snowflakeUrl}/api/v2/cortex/inference:complete`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { ...auth(), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        model: config.noteModel,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        max_tokens: maxTokens,
        temperature: 0,
        stream: false,
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`Cortex complete: no response (${errorText(error)})`);
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`Cortex complete ${response.status}: ${text.slice(0, 300)}`);
  // JSON body, or an SSE stream of deltas if the service streams anyway.
  try {
    const body = JSON.parse(text);
    return String(body.choices?.[0]?.message?.content ?? body.choices?.[0]?.messages ?? "");
  } catch {
    let out = "";
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        const frame = JSON.parse(line.slice(5));
        out += frame.choices?.[0]?.delta?.content ?? frame.choices?.[0]?.delta?.text ?? "";
      } catch {
        // keepalive or [DONE]
      }
    }
    return out;
  }
}

/** The first {...} or [...] JSON value in a model reply (it may wrap it in prose or fences). */
export function extractJson(text: string): any {
  const start = text.search(/[{[]/);
  if (start === -1) throw new Error("No JSON in model reply.");
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  const end = text.lastIndexOf(close);
  return JSON.parse(text.slice(start, end + 1));
}
