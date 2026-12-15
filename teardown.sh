#!/usr/bin/env bash
# Remove everything deploy.sh created, after confirmation.
#   admin mode (ADMIN=yes): the database (data, agents, app), warehouse and role from the config
#   no-admin mode (ADMIN=no): only the three <SCHEMA_PREFIX>_* schemas (the app lives in _OPS);
#     the shared database, role and warehouse are never touched.
# Use the same CONFIG=... you deployed with.
set -euo pipefail
cd "$(dirname "$0")"
CONFIG=${CONFIG:-config.env}
[[ -f "$CONFIG" ]] || { echo "$CONFIG not found" >&2; exit 1; }
# shellcheck disable=SC1090
source "$CONFIG"
ADMIN=${ADMIN:-yes}
if [[ "$ADMIN" == no ]]; then
  [[ -n "${SCHEMA_PREFIX:-}" ]] || { echo "SCHEMA_PREFIX is empty; refusing to guess what to drop" >&2; exit 1; }
  echo "This drops schemas $DATABASE.${SCHEMA_PREFIX}_OPS (with the app $APP_NAME), ${SCHEMA_PREFIX}_PAYER and ${SCHEMA_PREFIX}_DOCS."
  read -r -p "Type the schema prefix to confirm: " ok
  [[ "$ok" == "$SCHEMA_PREFIX" ]] || { echo "Cancelled."; exit 1; }
  snow sql -c "$SNOWFLAKE_CONNECTION" --role "$ROLE" -q "DROP SCHEMA IF EXISTS $DATABASE.${SCHEMA_PREFIX}_OPS;
DROP SCHEMA IF EXISTS $DATABASE.${SCHEMA_PREFIX}_PAYER;
DROP SCHEMA IF EXISTS $DATABASE.${SCHEMA_PREFIX}_DOCS;"
else
  echo "This drops: database $DATABASE (with the app $APP_NAME and all demo data), warehouse $WAREHOUSE, role $ROLE"
  read -r -p "Type the database name to confirm: " ok
  [[ "$ok" == "$DATABASE" ]] || { echo "Cancelled."; exit 1; }
  snow sql -c "$SNOWFLAKE_CONNECTION" -q "USE ROLE ACCOUNTADMIN;
DROP DATABASE IF EXISTS $DATABASE;
DROP WAREHOUSE IF EXISTS $WAREHOUSE;
DROP ROLE IF EXISTS $ROLE;"
fi
echo "Removed."
