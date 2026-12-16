import type { Config } from "./config.js";
import { binds, querySql, runSql, type AuthFn } from "./snowflake.js";

/**
 * The demo clock. The synthetic data ends on one day (DEMO_CLOCK.DATA_THROUGH in Snowflake) and the
 * whole app, the semantic views and the agents agree on it. REFRESH_DEMO_DATA rolls all of it forward
 * together, so "today" in the room is the real today and every number and story stays the same.
 */

/** The date every number in the demo was first generated for; shifts are counted from it. */
export const BASE_DATE = "2026-12-04";

const state = { today: BASE_DATE, shiftDays: 0, refreshedAt: null as string | null, fromClock: false };

export const clock = {
  get today() { return state.today; },
  get shiftDays() { return state.shiftDays; },
  get refreshedAt() { return state.refreshedAt; },
  get fromClock() { return state.fromClock; },
};

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** A date as the data had it on BASE_DATE, moved by the days shifted since. */
export const shifted = (baseIso: string) => addDays(baseIso, state.shiftDays);

/** Whole days between two ISO dates (b - a). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * The reporting periods for the agent, sent with every question so the agent spec holds no dates.
 * Weeks are the seven days ending today; quarters move with the data, like every story in it.
 */
export function periodsLine(): string {
  const t = state.today;
  const day = WEEKDAYS[new Date(`${t}T12:00:00Z`).getUTCDay()];
  return (
    `Dates for this question: today is ${day} ${t}. "This week" is ${addDays(t, -6)} through ${t}; ` +
    `"last week" or "prior week" is ${addDays(t, -13)} through ${addDays(t, -7)}. ` +
    `"This quarter" or "quarter to date" is ${shifted("2026-10-01")} through ${t}; ` +
    `"last quarter" (Q3) is ${shifted("2026-07-01")} through ${shifted("2026-09-30")}.`
  );
}

/** Read DEMO_CLOCK. Keeps the last known clock if the table is missing, so an old setup still runs. */
export async function loadClock(config: Config, auth: AuthFn): Promise<boolean> {
  const rows = await runSql(
    config,
    auth,
    `SELECT TO_VARCHAR(DATA_THROUGH, 'YYYY-MM-DD'), SHIFTED_DAYS, TO_VARCHAR(REFRESHED_AT, 'YYYY-MM-DD"T"HH24:MI:SS') FROM ${config.opsSchema}.DEMO_CLOCK`,
  );
  const row = rows[0];
  if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(String(row[0]))) return false;
  state.today = String(row[0]);
  state.shiftDays = Number(row[1] ?? daysBetween(BASE_DATE, state.today)) || 0;
  state.refreshedAt = row[2] ? String(row[2]) : null;
  state.fromClock = true;
  return true;
}

/** Roll the data forward to `target` (an ISO date, usually the browser's today). */
export async function refreshData(config: Config, auth: AuthFn, target: string): Promise<{ status: string; message?: string; from?: string; to?: string; shiftedDays?: number }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(target)) throw new Error("Pick a date as YYYY-MM-DD.");
  const out = await querySql(config, auth, `CALL ${config.opsSchema}.REFRESH_DEMO_DATA(?)`, binds(target), 900);
  const result = JSON.parse(String(out.rows[0]?.[0] ?? "{}"));
  if (result.status === "error") throw new Error(`Refresh failed at ${result.stage}: ${result.message}`);
  await loadClock(config, auth);
  return result;
}
