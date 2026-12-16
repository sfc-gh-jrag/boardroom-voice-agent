#!/usr/bin/env bash
# Deploy the boardroom voice agent ("Snowy") into a Snowflake account.
#
#   ./deploy.sh              everything: data, documents, agents, app
#   ./deploy.sh --app-only   redeploy the app code only (after a code change)
#   ./deploy.sh --render     write .build/ with your names and stop (no Snowflake calls)
#
# Names come from config.env (copy config.example.env), or the file in CONFIG=...
# (config.snowhouse.example.env: no-admin mode, schemas under a shared database).
# The source keeps canonical names (VOICE_EXEC_ROOM, VOICE_ROOM_ROLE, ...); .build/ is a
# copy with yours substituted.
set -euo pipefail
cd "$(dirname "$0")"
ROOT=$PWD
MODE=${1:-all}
CONFIG=${CONFIG:-config.env}

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die() { printf '\033[31mError: %s\033[0m\n' "$*" >&2; exit 1; }

[[ -f "$CONFIG" ]] || die "$CONFIG not found. Run: cp config.example.env config.env, then edit it."
# shellcheck disable=SC1090
source "$CONFIG"
ADMIN=${ADMIN:-yes}
SCHEMA_PREFIX=${SCHEMA_PREFIX:-}
for v in SNOWFLAKE_CONNECTION DATABASE ROLE WAREHOUSE APP_NAME; do
  [[ -n "${!v:-}" ]] || die "$v is empty in $CONFIG"
done
for v in DATABASE ROLE WAREHOUSE APP_NAME; do
  [[ "${!v}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "$v must be a plain Snowflake identifier (letters, digits, _), not '${!v}'"
done
[[ -z "$SCHEMA_PREFIX" || "$SCHEMA_PREFIX" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "SCHEMA_PREFIX must be a plain identifier"
[[ "$ADMIN" == yes || "$ADMIN" == no ]] || die "ADMIN must be yes or no"
[[ "$ADMIN" == yes || -n "$SCHEMA_PREFIX" ]] || die "ADMIN=no needs SCHEMA_PREFIX (your schemas share a database)"
[[ "$SNOWFLAKE_CONNECTION" =~ ^[A-Za-z0-9_.-]+$ ]] || die "SNOWFLAKE_CONNECTION has unexpected characters"

# --- 1. Render .build/ with the configured names ------------------------------
say "Rendering .build/ (database $DATABASE, role $ROLE, warehouse $WAREHOUSE, app $APP_NAME${SCHEMA_PREFIX:+, schemas ${SCHEMA_PREFIX}_OPS/_PAYER/_DOCS}, admin $ADMIN)"
rm -rf .build && mkdir .build
rsync -a --exclude node_modules --exclude dist --exclude '.env*' --exclude __pycache__ app snowflake documents tools .build/
export APP_NAME DATABASE ROLE WAREHOUSE SCHEMA_PREFIX CONN=$SNOWFLAKE_CONNECTION
# With a schema prefix, the three schemas are renamed first, wherever they are named:
# qualified (VOICE_EXEC_ROOM.OPS), and as bare names in the refresh procedure, agent
# settings and document loader ("OPS", 'PAYER', "DOCS").
if [[ -n "$SCHEMA_PREFIX" ]]; then
  grep -rIl -E 'VOICE_EXEC_ROOM|"(OPS|PAYER|DOCS)"|'"'"'(OPS|PAYER)'"'"'|^schema: OPS' .build | while IFS= read -r f; do
    perl -pi -e '
      s/\bVOICE_EXEC_ROOM\.(OPS|PAYER|DOCS)\b/VOICE_EXEC_ROOM.$ENV{SCHEMA_PREFIX}_$1/g;
      s/"(OPS|PAYER|DOCS)"/"$ENV{SCHEMA_PREFIX}_$1"/g;
      s/\x27(OPS|PAYER)\x27/\x27$ENV{SCHEMA_PREFIX}_$1\x27/g;
      s/^schema: OPS$/schema: $ENV{SCHEMA_PREFIX}_OPS/;' "$f"
  done
fi
# Longest name first: VOICE_EXEC_ROOM_APP2 contains VOICE_EXEC_ROOM.
grep -rIl -e VOICE_EXEC_ROOM -e VOICE_ROOM_ -e hcls_demo .build | while IFS= read -r f; do
  perl -pi -e '
    s/\bVOICE_EXEC_ROOM_APP2\b/$ENV{APP_NAME}/g;
    s/\bVOICE_EXEC_ROOM\b/$ENV{DATABASE}/g;
    s/\bVOICE_ROOM_ROLE\b/$ENV{ROLE}/g;
    s/\bVOICE_ROOM_WH\b/$ENV{WAREHOUSE}/g;
    s/\bhcls_demo\b/$ENV{CONN}/g;' "$f"
done
# No-admin: drop every statement that needs ACCOUNTADMIN or touches shared objects
# (roles, warehouses, the database, grants). The deploying role owns all it creates.
if [[ "$ADMIN" == no ]]; then
  for f in .build/snowflake/*.sql; do
    perl -0pi -e 's/^[ \t]*(USE ROLE|CREATE ROLE|CREATE WAREHOUSE|ALTER WAREHOUSE|CREATE DATABASE|GRANT|REVOKE|ALTER ACCOUNT|SET GRANT_TO_ME|EXECUTE IMMEDIATE \$GRANT_TO_ME)\b[^;]*;[ \t]*\n//mg; s/^[ \t]*run\("GRANT [^\n]*\n//mg' "$f"
  done
  rm -f .build/snowflake/voice_grants.sql
  left=$(grep -n -E '^\s*(USE ROLE|CREATE ROLE|CREATE WAREHOUSE|ALTER WAREHOUSE|CREATE DATABASE|GRANT|REVOKE|ALTER ACCOUNT)\b|run\("GRANT' .build/snowflake/*.sql || true)
  [[ "$left" == "" ]] || die "admin statements left in no-admin render:
$left"
fi
# Low cost: no background compute besides the app itself. The app's Refresh data action
# and warehouse keep-alive are turned off, and search indexing is suspended after the build.
LOW_COST=${LOW_COST:-no}
if [[ "$LOW_COST" == yes ]]; then
  perl -0pi -e 's/(  - name: HOST\n    value: 0\.0\.0\.0\n)/$1  - name: DATA_REFRESH\n    value: "off"\n  - name: WAREHOUSE_KEEPALIVE\n    value: "off"\n/' .build/app/app.yml
  grep -q "DATA_REFRESH" .build/app/app.yml || die "could not add the low-cost settings to app.yml"
fi
# ROUTING=agent: every data question goes to the Cortex Agent (no live SQL fast path or chart engine).
ROUTING=${ROUTING:-}
if [[ "$ROUTING" == agent ]]; then
  perl -0pi -e 's/(  - name: HOST\n    value: 0\.0\.0\.0\n)/$1  - name: ROUTING\n    value: agent\n/' .build/app/app.yml
  grep -q "name: ROUTING" .build/app/app.yml || die "could not add ROUTING to app.yml"
fi
[[ "$MODE" == "--render" ]] && { echo "Done. See .build/"; exit 0; }

# --- 2. Preflight --------------------------------------------------------------
say "Preflight"
command -v snow >/dev/null || die "Snowflake CLI (snow) not found: https://docs.snowflake.com/developer-guide/snowflake-cli/installation/installation"
if [[ "$ADMIN" == yes ]]; then
  SNOWSQL() { snow sql -c "$SNOWFLAKE_CONNECTION" "$@"; }
  ASADMIN="USE ROLE ACCOUNTADMIN; "
else
  SNOWSQL() { snow sql -c "$SNOWFLAKE_CONNECTION" --role "$ROLE" --warehouse "$WAREHOUSE" "$@"; }
  ASADMIN=""
  export NO_ADMIN=1
fi
SNOWSQL -q "SELECT CURRENT_ACCOUNT_NAME(), CURRENT_USER()" >/dev/null || die "Connection '$SNOWFLAKE_CONNECTION' failed. Check ~/.snowflake/connections.toml"
if [[ "$ADMIN" == yes ]]; then
  SNOWSQL -q "USE ROLE ACCOUNTADMIN" >/dev/null || die "The connection's user needs the ACCOUNTADMIN role (or set ADMIN=no; see config.snowhouse.example.env)"
else
  SNOWSQL -q "CREATE SCHEMA IF NOT EXISTS $DATABASE.${SCHEMA_PREFIX}_OPS" >/dev/null || die "Role $ROLE can't create schemas in $DATABASE"
fi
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
  if [[ "$ADMIN" == no ]]; then VOICE=account; echo "Skipped (no-admin): the app uses the account's existing gateway access."
  elif SNOWSQL -f .build/snowflake/voice_grants.sql >/dev/null 2>&1; then VOICE=granted
  else VOICE=missing; echo "Not available on this account: the app will work with typed questions only."; fi

  # --- 5. Documents: parse, index, attach to the agents ------------------------
  say "Documents: load PDFs and build Cortex Search"
  "${PY[@]}" .build/documents/load_documents.py --connection "$SNOWFLAKE_CONNECTION"
  say "Documents: give each agent the search tool"
  SNOWSQL -f .build/snowflake/attach_search.sql | tail -3
  # Admin mode: the app role needs USAGE on the re-created agents.
  [[ "$ADMIN" == yes ]] && SNOWSQL -q "USE ROLE ACCOUNTADMIN; GRANT USAGE ON AGENT $DATABASE.OPS.HOSPITAL_OPS_AGENT TO ROLE $ROLE; GRANT USAGE ON AGENT $DATABASE.PAYER.PAYER_EXEC_AGENT TO ROLE $ROLE" >/dev/null

  # --- 6. Roll the demo data to today -----------------------------------------
  say "Moving demo data to today"
  SNOWSQL -q "${ASADMIN}CALL $DATABASE.${SCHEMA_PREFIX:+${SCHEMA_PREFIX}_}OPS.REFRESH_DEMO_DATA('')" | tail -3
  if [[ "$LOW_COST" == yes ]]; then
    # Documents never change after the build: stop the daily index refresh (search still answers).
    say "Low cost: suspending search indexing"
    DOCS_SCHEMA="$DATABASE.${SCHEMA_PREFIX:+${SCHEMA_PREFIX}_}DOCS"
    SNOWSQL -q "ALTER CORTEX SEARCH SERVICE $DOCS_SCHEMA.DOCS_SEARCH_PROVIDER SUSPEND INDEXING; ALTER CORTEX SEARCH SERVICE $DOCS_SCHEMA.DOCS_SEARCH_PAYER SUSPEND INDEXING" >/dev/null
  fi
fi

# --- 7. The app ---------------------------------------------------------------
say "Deploying the app ($DATABASE.${SCHEMA_PREFIX:+${SCHEMA_PREFIX}_}OPS.$APP_NAME); the first deploy takes a few minutes"
(cd .build/app && snow app deploy -c "$SNOWFLAKE_CONNECTION" --role "$ROLE") | tail -3

# --- 8. Share (optional): another role can open and use the app ----------------
# The app runs with its owner's rights, so users need only USAGE on the app and its parents.
SHARE_WITH_ROLE=${SHARE_WITH_ROLE:-}
if [[ -n "$SHARE_WITH_ROLE" ]]; then
  [[ "$SHARE_WITH_ROLE" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "SHARE_WITH_ROLE must be a plain role name"
  APP_SCHEMA="$DATABASE.${SCHEMA_PREFIX:+${SCHEMA_PREFIX}_}OPS"
  say "Sharing the app with role $SHARE_WITH_ROLE"
  SNOWSQL -q "${ASADMIN}GRANT USAGE ON SCHEMA $APP_SCHEMA TO ROLE $SHARE_WITH_ROLE; GRANT USAGE ON APPLICATION SERVICE $APP_SCHEMA.$APP_NAME TO ROLE $SHARE_WITH_ROLE" >/dev/null
  # A shared database (no-admin) is usually owned by someone else: users then reach it through their own roles.
  SNOWSQL -q "${ASADMIN}GRANT USAGE ON DATABASE $DATABASE TO ROLE $SHARE_WITH_ROLE" >/dev/null 2>&1 \
    || echo "Note: $ROLE can't grant USAGE on database $DATABASE; users need it through another role."
fi

say "Done"
echo "Open the URL above (sign in with a user that has role $ROLE)."
[[ "${VOICE:-}" == missing ]] && echo "Voice: not enabled on this account yet. Ask your account team to enable openai-gpt-live-1, then run: snow sql -c $SNOWFLAKE_CONNECTION -f .build/snowflake/voice_grants.sql"
if [[ "$LOW_COST" == yes ]]; then echo "Low cost: Refresh data is off in this app; the data stays at $(date +%Y-%m-%d)."
else echo "Before each demo: Settings > Refresh data (moves the data to today), then Reset demo."; fi
