import fs from "node:fs";

/**
 * Who the server acts as when it calls Snowflake.
 *
 *   pat      Local runs. The programmatic access token of a connection in
 *            ~/.snowflake/connections.toml (or SNOWFLAKE_PAT), read at startup.
 *   service  SPCS / SAR. The token Snowflake mounts at /snowflake/session/token.
 */
export type AuthMode = "pat" | "service";

export type Config = {
  port: number;
  host: string;
  /** Base URL for every Snowflake REST call, no trailing slash. */
  snowflakeUrl: string;
  authMode: AuthMode;
  connectionName: string;
  spcsTokenFile: string;
  aiGatewayName: string;
  liveModel: string;
  voice: string;
  agentDatabase: string;
  agentSchema: string;
  agentName: string;
  agentTimeoutMs: number;
  /** One row, column BRIEF: added to the voice instructions. Empty when off. */
  briefView: string;
  /** DB.SCHEMA holding METRIC_DAILY, the room tables and CREATE_ACTION_ITEM. */
  opsSchema: string;
  warehouse: string;
  role: string;
  /** Model for action-item extraction and the wrap-up note-taker. */
  noteModel: string;
  /** The demo's fixed "today" (ISO date). */
  today: string;
  /** "Refresh data" (rolls every demo date forward). DATA_REFRESH=off turns it off for low-cost deployments. */
  dataRefresh: boolean;
  /** Keep the warehouse warm while a room is active. WAREHOUSE_KEEPALIVE=off turns it off. */
  warehouseKeepalive: boolean;
  /** ROUTING=agent: every data question goes to the Cortex Agent (no live SQL fast path, chart engine or tiles). */
  agentOnly: boolean;
};

export const SPCS_TOKEN_FILE = "/snowflake/session/token";

function baseUrl(raw: string): string {
  if (/^http:\/\//i.test(raw)) throw new Error(`The Snowflake URL must use https://, not "${raw}".`);
  const withScheme = /^https:\/\//i.test(raw) ? raw : `https://${raw}`;
  return withScheme.replace(/\/+$/, "");
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (p: string) => boolean = fs.existsSync,
): Config {
  const spcsTokenFile = env.SNOWFLAKE_TOKEN_FILE?.trim() || SPCS_TOKEN_FILE;
  const onSpcs = fileExists(spcsTokenFile);
  const port = positiveInt(env, "PORT", 3000);
  const authMode: AuthMode = onSpcs ? "service" : "pat";
  const rawUrl = onSpcs
    ? env.SNOWFLAKE_HOST?.trim() || env.SNOWFLAKE_ACCOUNT_URL?.trim()
    : env.SNOWFLAKE_ACCOUNT_URL?.trim() || "sfsenorthamerica-hcls-demo.snowflakecomputing.com";
  if (!rawUrl) throw new Error("SNOWFLAKE_HOST is required on SPCS.");

  return {
    port,
    host: env.HOST?.trim() || "0.0.0.0",
    snowflakeUrl: baseUrl(rawUrl),
    authMode,
    connectionName: env.SNOWFLAKE_CONNECTION?.trim() || "hcls_demo",
    spcsTokenFile,
    aiGatewayName: env.AI_GATEWAY_NAME?.trim() || "snowflake",
    liveModel: env.GPT_LIVE_MODEL?.trim() || "openai-gpt-live-1",
    voice: env.GPT_LIVE_VOICE?.trim() || "marin",
    agentDatabase: objectName(env, "AGENT_DATABASE", "VOICE_EXEC_ROOM"),
    agentSchema: objectName(env, "AGENT_SCHEMA", "OPS"),
    agentName: objectName(env, "AGENT_NAME", "HOSPITAL_OPS_AGENT"),
    agentTimeoutMs: positiveInt(env, "AGENT_TIMEOUT_MS", 120_000),
    briefView: objectName(env, "BRIEF_VIEW", "VOICE_EXEC_ROOM.OPS.DAY_BRIEF"),
    opsSchema: objectName(env, "OPS_SCHEMA", "VOICE_EXEC_ROOM.OPS"),
    warehouse: objectName(env, "SNOWFLAKE_WAREHOUSE", "VOICE_ROOM_WH"),
    role: objectName(env, "SNOWFLAKE_ROLE", "VOICE_ROOM_ROLE"),
    noteModel: env.NOTE_MODEL?.trim() || "claude-haiku-4-5",
    today: env.DEMO_TODAY?.trim() || "2026-12-04",
    dataRefresh: env.DATA_REFRESH?.trim().toLowerCase() !== "off",
    warehouseKeepalive: env.WAREHOUSE_KEEPALIVE?.trim().toLowerCase() !== "off",
    agentOnly: env.ROUTING?.trim().toLowerCase() === "agent",
  };
}

/** A plain (optionally dotted) identifier, so a setting can't inject SQL. "" or "off" turns it off. */
function objectName(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = raw.trim();
  if (value === "" || value.toLowerCase() === "off") return "";
  if (!/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*){0,2}$/.test(value)) {
    throw new Error(`${name} must be a Snowflake object name such as DB.SCHEMA.NAME, not "${raw}".`);
  }
  return value;
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number, not "${raw}".`);
  return value;
}

/** Load ./.env if present. Variables already set in the shell win. */
export function loadDotEnv(file = ".env"): void {
  if (fs.existsSync(file)) process.loadEnvFile(file);
}
