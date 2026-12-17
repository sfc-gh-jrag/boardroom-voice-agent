import type { Config } from "./config.js";
import { PROVIDER, type Domain } from "./domains.js";
import { binds, complete, extractJson, runSql, type AuthFn } from "./snowflake.js";
import { clock } from "./demoClock.js";

/** Write-back and note-taking for one exec-room session. */

/** Transcript speakers. The UI no longer picks a speaker: user turns are "Room". */
export const SPEAKERS = ["Room", "You", "CEO", "CFO", "CMO", "CNO", "COO", "VP Stars", "VP Network", "Presenter", "Snowy"] as const;
export const DEFAULT_SPEAKER = "Room";

/** Any known speaker label, else "Room". */
export function speakerOf(value: unknown): string {
  const s = typeof value === "string" ? value.trim() : "";
  return (SPEAKERS as readonly string[]).find((k) => k.toLowerCase() === s.toLowerCase()) ?? DEFAULT_SPEAKER;
}

export type Turn = { ts: string; speaker: string; text: string };
export type ActionItem = { actionId: string | null; owner: string; item: string; dueDate: string };

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "Friday" -> its date, for the extraction prompt. A weekday means the next one after today. */
export function dateTable(today: string): string {
  const base = new Date(`${today}T00:00:00Z`);
  const lines = [`today = ${WEEKDAYS[base.getUTCDay()]} ${today}`, `tomorrow = ${iso(base, 1)}`];
  for (let n = 1; n <= 7; n += 1) {
    const d = new Date(base);
    d.setUTCDate(d.getUTCDate() + n);
    lines.push(`${WEEKDAYS[d.getUTCDay()]} (next) = ${iso(d, 0)}`);
  }
  lines.push(`end of week = ${iso(base, (5 - base.getUTCDay() + 7) % 7 || 7)}`, `end of month = ${today.slice(0, 8)}31`);
  return lines.join("\n");
}

function iso(d: Date, plus: number): string {
  const c = new Date(d);
  c.setUTCDate(c.getUTCDate() + plus);
  return c.toISOString().slice(0, 10);
}

const ACTION_SYSTEM = (today: string, domain: Domain = PROVIDER) => `You extract one action item from ${domain.id === "provider" ? "a hospital executive meeting" : "a health plan executive QBR"} utterance.
Reply with JSON only: {"owner": string, "item": string, "due_date": "YYYY-MM-DD"}.
owner: ${domain.owners}
item: a short imperative task, e.g. "${domain.ownerExample}".
due_date: resolve relative dates with this table. A bare weekday ("by Friday") means the next one after today, never today. No date given: one week from today.
${dateTable(today)}`;

const WRAPUP_SYSTEM = (today: string, domain: Domain = PROVIDER) => `You are the note-taker for ${domain.id === "provider" ? "a hospital executive operations meeting" : "a health plan executive quarterly business review"} held ${today}.
From the transcript, list the decisions made and the action items agreed. Only include what was actually said; do not invent. Requests to change the room screen (show, chart, tiles, side by side, rank in a table, make it a bar, add or remove a block) are not decisions; leave them out.
In action_items list only items NOT already recorded (same owner and same task counts as recorded, even if worded differently).
A decision is a conclusion or direction the room settled on, such as the confirmed root cause or the lever chosen, stated in plain words from what Snowy reported and the room acted on. Never restate an action item as a decision. If the room only assigned tasks, return an empty decisions list.
Reply with JSON only: {"summary": string (two sentences max), "decisions": [string], "action_items": [{"owner": string, "item": string, "due_date": "YYYY-MM-DD"}]}.
Resolve relative dates with this table:
${dateTable(today)}`;

export class Room {
  /** In memory too, so the UI and the wrap-up work even if a write fails. */
  private transcripts = new Map<string, Turn[]>();
  private actions = new Map<string, ActionItem[]>();
  private started = new Set<string>();

  constructor(
    private readonly config: Config,
    private readonly auth: AuthFn,
    private readonly log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void,
  ) {}

  private get s(): string {
    return this.config.opsSchema;
  }

  actionsFor(sessionId: string): ActionItem[] {
    return this.actions.get(sessionId) ?? [];
  }

  /** Reload a session's action items from ACTION_ITEMS, e.g. after the agent logged one with its tool. */
  async syncActions(sessionId: string): Promise<ActionItem[]> {
    const rows = await runSql(this.config, this.auth, `SELECT ACTION_ID, OWNER, ITEM, TO_VARCHAR(DUE_DATE, 'YYYY-MM-DD') FROM ${this.s}.ACTION_ITEMS WHERE SESSION_ID = ? ORDER BY CREATED_AT`, binds(sessionId));
    const list: ActionItem[] = rows.map((r) => ({ actionId: r[0] ?? null, owner: String(r[1] ?? ""), item: String(r[2] ?? ""), dueDate: String(r[3] ?? "") }));
    this.actions.set(sessionId, list);
    return list;
  }

  transcriptFor(sessionId: string): Turn[] {
    return this.transcripts.get(sessionId) ?? [];
  }

  /** First time a session is seen: a ROOM_SESSIONS row, best effort. */
  private async ensureSession(sessionId: string, domain: Domain): Promise<void> {
    if (this.started.has(sessionId)) return;
    this.started.add(sessionId);
    try {
      await runSql(
        this.config,
        this.auth,
        `INSERT INTO ${this.s}.ROOM_SESSIONS (SESSION_ID, STARTED_AT, TITLE) SELECT ?, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ, ? WHERE NOT EXISTS (SELECT 1 FROM ${this.s}.ROOM_SESSIONS WHERE SESSION_ID = ?)`,
        binds(sessionId, `${domain.id}: ${domain.title}`, sessionId),
      );
    } catch (error) {
      this.log("warn", "ROOM_SESSIONS insert failed", { error: String(error) });
    }
  }

  async addTurn(sessionId: string, speaker: string, text: string, domain: Domain = PROVIDER): Promise<void> {
    const turn = { ts: new Date().toISOString(), speaker, text };
    const list = this.transcripts.get(sessionId) ?? [];
    list.push(turn);
    this.transcripts.set(sessionId, list.slice(-500));
    await this.ensureSession(sessionId, domain);
    await runSql(
      this.config,
      this.auth,
      `INSERT INTO ${this.s}.ROOM_TRANSCRIPT (SESSION_ID, TS, SPEAKER, TEXT) SELECT ?, CURRENT_TIMESTAMP(), ?, ?`,
      binds(sessionId, speaker, text),
    );
  }

  /** Haiku parses owner / item / due date; the procedure writes the row. */
  async createAction(sessionId: string, utterance: string, domain: Domain = PROVIDER): Promise<ActionItem> {
    const reply = await complete(this.config, this.auth, ACTION_SYSTEM(clock.today, domain), utterance);
    const parsed = extractJson(reply) as { owner?: unknown; item?: unknown; due_date?: unknown };
    const owner = String(parsed.owner ?? "").trim();
    const item = String(parsed.item ?? "").trim();
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.due_date)) ? String(parsed.due_date) : iso(new Date(`${clock.today}T00:00:00Z`), 7);
    if (!owner || !item) throw new Error("Couldn't tell who owns the action or what it is.");
    await this.ensureSession(sessionId, domain);
    const rows = await runSql(
      this.config,
      this.auth,
      `CALL ${this.s}.CREATE_ACTION_ITEM(?, ?, ?, TO_DATE(?))`,
      binds(sessionId, owner, item, dueDate),
    );
    const action: ActionItem = { actionId: rows[0]?.[0] ?? null, owner, item, dueDate };
    this.actions.set(sessionId, [...this.actionsFor(sessionId), action]);
    return action;
  }

  /** Demo reset: one session's rows (parameter-bound), or every row when `all`. */
  async reset(sessionId: string, all: boolean): Promise<void> {
    const tables = ["ROOM_TRANSCRIPT", "ACTION_ITEMS", "ROOM_DECISIONS", "ROOM_SESSIONS"];
    for (const t of tables) {
      if (all) await runSql(this.config, this.auth, `DELETE FROM ${this.s}.${t}`);
      else await runSql(this.config, this.auth, `DELETE FROM ${this.s}.${t} WHERE SESSION_ID = ?`, binds(sessionId));
    }
    if (all) {
      this.transcripts.clear();
      this.actions.clear();
      this.started.clear();
    } else {
      this.transcripts.delete(sessionId);
      this.actions.delete(sessionId);
      this.started.delete(sessionId);
    }
  }

  /** Note-taker over the session transcript; decisions go to ROOM_DECISIONS. */
  async wrapUp(sessionId: string, domain: Domain = PROVIDER): Promise<{ summary: string; decisions: string[]; actionItems: { owner: string; item: string; due_date: string }[] }> {
    let turns = this.transcriptFor(sessionId);
    try {
      const rows = await runSql(this.config, this.auth, `SELECT SPEAKER, TEXT FROM ${this.s}.ROOM_TRANSCRIPT WHERE SESSION_ID = ? ORDER BY TS`, binds(sessionId));
      if (rows.length >= turns.length) turns = rows.map((r) => ({ ts: "", speaker: String(r[0] ?? ""), text: String(r[1] ?? "") }));
    } catch (error) {
      this.log("warn", "Transcript read failed; using memory", { error: String(error) });
    }
    if (turns.length === 0) return { summary: "Nothing was discussed yet.", decisions: [], actionItems: [] };
    // ACTION_ITEMS is the source of truth: memory is lost on a restart or another instance.
    let recordedItems = this.actionsFor(sessionId).map((a) => ({ owner: a.owner, item: a.item, due_date: a.dueDate }));
    try {
      const rows = await runSql(this.config, this.auth, `SELECT OWNER, ITEM, TO_VARCHAR(DUE_DATE) FROM ${this.s}.ACTION_ITEMS WHERE SESSION_ID = ? ORDER BY CREATED_AT`, binds(sessionId));
      if (rows.length >= recordedItems.length) recordedItems = rows.map((r) => ({ owner: String(r[0] ?? ""), item: String(r[1] ?? ""), due_date: String(r[2] ?? "") }));
    } catch (error) {
      this.log("warn", "Action item read failed; using memory", { error: String(error) });
    }
    const recorded = recordedItems.map((a) => `- ${a.owner}: ${a.item} (due ${a.due_date})`).join("\n");
    const prompt =
      turns.map((t) => `${t.speaker}: ${t.text}`).join("\n").slice(-30_000) +
      (recorded ? `\n\nAction items already recorded during the meeting:\n${recorded}` : "");
    const parsed = extractJson(await complete(this.config, this.auth, WRAPUP_SYSTEM(clock.today, domain), prompt));
    const decisions: string[] = Array.isArray(parsed.decisions) ? parsed.decisions.map(String).filter(Boolean) : [];
    // The model lists only new items; recorded ones keep their owner and due date.
    const actionItems = [...recordedItems, ...(Array.isArray(parsed.action_items) ? parsed.action_items : [])];
    for (const decision of decisions) {
      await runSql(this.config, this.auth, `INSERT INTO ${this.s}.ROOM_DECISIONS (SESSION_ID, TS, DECISION) SELECT ?, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ, ? WHERE NOT EXISTS (SELECT 1 FROM ${this.s}.ROOM_DECISIONS WHERE SESSION_ID = ? AND DECISION = ?)`, binds(sessionId, decision, sessionId, decision));
    }
    return { summary: String(parsed.summary ?? ""), decisions, actionItems };
  }
}

/** Spoken-command detection, shared by the voice delegation and the typed box. */
export function isActionRequest(text: string): boolean {
  return /\b(assign|action item|give (the )?(ceo|cfo|cmo|cno|coo|vp\b[\w ]*)|have (the )?(ceo|cfo|cmo|cno|coo|vp\b[\w ]*)|follow[- ]up for|owner)\b|\b(capture|add|log|record|create|note|take down|put down|make) (an? |the |that as an? )?(action|to-?do|task|follow[- ]?up)\b/i.test(text);
}

export function isWrapUp(text: string): boolean {
  return /\bwrap(ping)?[- ]?(it )?up\b|\bsummari[sz]e (the )?meeting\b|\bclose (out )?the meeting\b/i.test(text);
}
