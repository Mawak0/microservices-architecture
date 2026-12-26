#!/usr/bin/env bash
# Disposable integrated stand only, after restart-smoke.mjs before.
set -euo pipefail
compose=(docker compose --env-file deploy/.env -f deploy/compose.yml)
started() { docker inspect -f '{{.State.StartedAt}}' "$("${compose[@]}" ps -q "$1")"; }
materials=$(started materials)
intake=$(started intake)
previous=$("${compose[@]}" ps -q review)
"${compose[@]}" up -d --no-deps --force-recreate --no-build review
test "$previous" != "$("${compose[@]}" ps -q review)"
curl -fsS --retry 30 --retry-all-errors --retry-delay 1 --max-time 4 --retry-max-time 70 http://127.0.0.1:19183/health/ready
test "$materials" = "$(started materials)"
test "$intake" = "$(started intake)"
node demo/restart-smoke.mjs after

# Exercise transaction rollback in every service database, without changing application tables.
for db in materials intake review; do
  sql=("${compose[@]}" exec -T postgres psql -X -U platform_admin -d "$db" -v ON_ERROR_STOP=1)
  if output=$("${sql[@]}" 2>&1 <<'SQL'
BEGIN;
CREATE TABLE rehearsal_failed_upgrade(id integer);
INSERT INTO rehearsal_failed_upgrade VALUES(1);
DO $$ BEGIN RAISE EXCEPTION 'expected-upgrade-failure'; END $$;
COMMIT;
SQL
  ); then echo "Unexpected migration success" >&2; exit 1; fi
  grep -q 'expected-upgrade-failure' <<< "$output"
  test "$("${sql[@]}" -Atc "SELECT to_regclass('rehearsal_failed_upgrade') IS NULL")" = t
done
node demo/restart-smoke.mjs after
