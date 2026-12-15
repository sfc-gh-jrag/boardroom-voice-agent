import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config.js";

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

/**
 * Find `token` (or `password`) for a connection in a Snowflake TOML file.
 * Handles [name] and [connections.name] sections; enough TOML for this file.
 */
export function tokenFromToml(text: string, connection: string): string | undefined {
  let inSection = false;
  let found: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const section = line.match(/^\[([^\]]+)\]$/);
    if (section) {
      const name = section[1].trim().replace(/"/g, "");
      inSection = name === connection || name === `connections.${connection}`;
      continue;
    }
    if (!inSection) continue;
    const kv = line.match(/^(token|password)\s*=\s*["']([^"']*)["']/);
    if (kv && (kv[1] === "token" || !found)) found = kv[2];
  }
  return found || undefined;
}

function readPat(config: Config): string {
  const fromEnv = process.env.SNOWFLAKE_PAT?.trim();
  if (fromEnv) return fromEnv;
  const home = os.homedir();
  for (const file of [
    path.join(home, ".snowflake/connections.toml"),
    path.join(home, ".snowflake/config.toml"),
    path.join(home, "Library/Application Support/snowflake/connections.toml"),
    path.join(home, "Library/Application Support/snowflake/config.toml"),
  ]) {
    if (!fs.existsSync(file)) continue;
    const token = tokenFromToml(fs.readFileSync(file, "utf8"), config.connectionName);
    if (token) return token;
  }
  throw new AuthError(`No token found for connection ${config.connectionName}; set SNOWFLAKE_PAT.`);
}

/**
 * Returns a function giving the Authorization headers for one Snowflake REST
 * call. The SPCS token is re-read every call (Snowflake refreshes the file);
 * the PAT is read once. Nothing here is ever sent to the browser or logged.
 */
export function authHeadersFor(config: Config): () => Record<string, string> {
  if (config.authMode === "service") {
    return () => {
      const token = fs.readFileSync(config.spcsTokenFile, "utf8").trim();
      if (!token) throw new AuthError(`SPCS token file is empty: ${config.spcsTokenFile}`);
      return { Authorization: `Bearer ${token}`, "X-Snowflake-Authorization-Token-Type": "OAUTH" };
    };
  }
  const pat = readPat(config);
  return () => ({ Authorization: `Bearer ${pat}`, "X-Snowflake-Authorization-Token-Type": "PROGRAMMATIC_ACCESS_TOKEN" });
}
