#!/usr/bin/env bash
# Remove everything deploy.sh created (database, app, warehouse, role), after confirmation.
set -euo pipefail
cd "$(dirname "$0")"
[[ -f config.env ]] || { echo "config.env not found" >&2; exit 1; }
# shellcheck disable=SC1091
source config.env
echo "This drops: database $DATABASE (with the app $APP_NAME and all demo data), warehouse $WAREHOUSE, role $ROLE"
read -r -p "Type the database name to confirm: " ok
[[ "$ok" == "$DATABASE" ]] || { echo "Cancelled."; exit 1; }
snow sql -c "$SNOWFLAKE_CONNECTION" -q "USE ROLE ACCOUNTADMIN;
DROP DATABASE IF EXISTS $DATABASE;
DROP WAREHOUSE IF EXISTS $WAREHOUSE;
DROP ROLE IF EXISTS $ROLE;"
echo "Removed."
