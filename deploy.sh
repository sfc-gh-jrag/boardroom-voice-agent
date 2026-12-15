#!/usr/bin/env bash
# Deploy the boardroom voice agent ("Snowy") into a Snowflake account.
#
#   ./deploy.sh              everything: data, documents, agents, app
#   ./deploy.sh --app-only   redeploy the app code only (after a code change)
#   ./deploy.sh --render     write .build/ with your names and stop (no Snowflake calls)
#
# Names come from config.env (copy config.example.env). The source keeps canonical
# names (VOICE_EXEC_ROOM, VOICE_ROOM_ROLE, ...); .build/ is a copy with yours substituted.
set -euo pipefail
cd "$(dirname "$0")"
ROOT=$PWD
MODE=${1:-all}

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die() { printf '\033[31mError: %s\033[0m\n' "$*" >&2; exit 1; }

[[ -f config.env ]] || die "config.env not found. Run: cp config.example.env config.env, then edit it."
# shellcheck disable=SC1091
source config.env
for v in SNOWFLAKE_CONNECTION DATABASE ROLE WAREHOUSE APP_NAME; do
  [[ -n "${!v:-}" ]] || die "$v is empty in config.env"
done
for v in DATABASE ROLE WAREHOUSE APP_NAME; do
  [[ "${!v}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "$v must be a plain Snowflake identifier (letters, digits, _), not '${!v}'"
done
[[ "$SNOWFLAKE_CONNECTION" =~ ^[A-Za-z0-9_.-]+$ ]] || die "SNOWFLAKE_CONNECTION has unexpected characters"

# --- 1. Render .build/ with the configured names ------------------------------
say "Rendering .build/ (database $DATABASE, role $ROLE, warehouse $WAREHOUSE, app $APP_NAME)"
rm -rf .build && mkdir .build
rsync -a --exclude node_modules --exclude dist --exclude '.env*' --exclude __pycache__ app snowflake documents tools .build/
# Longest name first: VOICE_EXEC_ROOM_APP2 contains VOICE_EXEC_ROOM.
grep -rIl -e VOICE_EXEC_ROOM -e VOICE_ROOM_ -e hcls_demo .build | while IFS= read -r f; do
  APP_NAME=$APP_NAME DATABASE=$DATABASE ROLE=$ROLE WAREHOUSE=$WAREHOUSE CONN=$SNOWFLAKE_CONNECTION perl -pi -e '
    s/\bVOICE_EXEC_ROOM_APP2\b/$ENV{APP_NAME}/g;
    s/\bVOICE_EXEC_ROOM\b/$ENV{DATABASE}/g;
    s/\bVOICE_ROOM_ROLE\b/$ENV{ROLE}/g;
    s/\bVOICE_ROOM_WH\b/$ENV{WAREHOUSE}/g;
    s/\bhcls_demo\b/$ENV{CONN}/g;' "$f"
done
[[ "$MODE" == "--render" ]] && { echo "Done. See .build/"; exit 0; }

# --- 2. Preflight --------------------------------------------------------------
say "Preflight"
command -v snow >/dev/null || die "Snowflake CLI (snow) not found: https://docs.snowflake.com/developer-guide/snowflake-cli/installation/installation"
SNOWSQL() { snow sql -c "$SNOWFLAKE_CONNECTION" "$@"; }
SNOWSQL -q "SELECT CURRENT_ACCOUNT_NAME(), CURRENT_USER()" >/dev/null || die "Connection '$SNOWFLAKE_CONNECTION' failed. Check ~/.snowflake/connections.toml"
SNOWSQL -q "USE ROLE ACCOUNTADMIN" >/dev/null || die "The connection's user needs the ACCOUNTADMIN role"
if [[ "$MODE" != "--app-only" ]]; then
  if command -v uv >/dev/null; then PY=(uv run --quiet --with snowflake-connector-python --with pymupdf python3)
  else
    python3 -c "import snowflake.connector, fitz" 2>/dev/null || die "Install uv (brew install uv), or: pip install snowflake-connector-python pymupdf"
    PY=(python3)
  fi
fi
echo "ok"

if [[ "$MODE" != "--app-only" ]]; then
  # --- 3. Data, semantic views, agents --------------------------------------
  say "Provider data, semantic view and agent (setup.sql)"
  SNOWSQL -f .build/snowflake/setup.sql >/dev/null
  say "Payer data, semantic view and agent (setup_payer.sql)"
  SNOWSQL -f .build/snowflake/setup_payer.sql >/dev/null
  say "Demo clock and refresh procedure (refresh_demo_data.sql)"
  SNOWSQL -f .build/snowflake/refresh_demo_data.sql >/dev/null

  # --- 4. Voice model grants (optional) ---------------------------------------
  say "Voice model grants (openai-gpt-live-1)"
  if SNOWSQL -f .build/snowflake/voice_grants.sql >/dev/null 2>&1; then VOICE=granted
  else VOICE=missing; echo "Not available on this account: the app will work with typed questions only."; fi

  # --- 5. Documents: parse, index, attach to the agents ------------------------
  say "Documents: load PDFs and build Cortex Search"
  "${PY[@]}" .build/documents/load_documents.py --connection "$SNOWFLAKE_CONNECTION"
  say "Documents: give each agent the search tool"
  "${PY[@]}" .build/documents/attach_search_to_agents.py --connection "$SNOWFLAKE_CONNECTION"

  # --- 6. Roll the demo data to today -----------------------------------------
  say "Moving demo data to today"
  SNOWSQL -q "USE ROLE ACCOUNTADMIN; CALL $DATABASE.OPS.REFRESH_DEMO_DATA('')" | tail -3
fi

# --- 7. The app ---------------------------------------------------------------
say "Deploying the app ($DATABASE.OPS.$APP_NAME); the first deploy takes a few minutes"
(cd .build/app && snow app deploy -c "$SNOWFLAKE_CONNECTION" --role "$ROLE") | tail -3

say "Done"
echo "Open the URL above (sign in with a user that has role $ROLE)."
[[ "${VOICE:-}" == missing ]] && echo "Voice: not enabled on this account yet. Ask your account team to enable openai-gpt-live-1, then run: snow sql -c $SNOWFLAKE_CONNECTION -f .build/snowflake/voice_grants.sql"
echo "Before each demo: Settings > Refresh data (moves the data to today), then Reset demo."
