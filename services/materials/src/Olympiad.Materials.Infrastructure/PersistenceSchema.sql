CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);
INSERT INTO schema_version VALUES (1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS service_secrets (name TEXT PRIMARY KEY, value BYTEA NOT NULL);
CREATE TABLE IF NOT EXISTS blank_sequence (id INTEGER PRIMARY KEY CHECK(id=1), value BIGINT NOT NULL);
INSERT INTO blank_sequence VALUES (1,0) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS blanks (
id TEXT PRIMARY KEY, number BIGINT NOT NULL UNIQUE CHECK(number>0), game_id TEXT NOT NULL,
team_id TEXT NOT NULL, task_id TEXT NOT NULL, task_number TEXT NOT NULL,
qr_token TEXT NOT NULL UNIQUE, modifier_kind TEXT, modifier_value TEXT);
CREATE TABLE IF NOT EXISTS kits (
id TEXT PRIMARY KEY, game_id TEXT NOT NULL, team_id TEXT NOT NULL,
answer_blank_count INTEGER NOT NULL, task_card_count INTEGER NOT NULL,
task_cards_shared BOOLEAN NOT NULL, template_key TEXT NOT NULL, UNIQUE(game_id,team_id));
CREATE TABLE IF NOT EXISTS kit_blanks (
kit_id TEXT NOT NULL REFERENCES kits(id), blank_id TEXT NOT NULL REFERENCES blanks(id),
ordinal INTEGER NOT NULL, PRIMARY KEY(kit_id,blank_id), UNIQUE(kit_id,ordinal));
CREATE TABLE IF NOT EXISTS print_jobs (
id TEXT PRIMARY KEY, game_id TEXT NOT NULL, team_id TEXT, snapshot_json TEXT NOT NULL,
status TEXT NOT NULL, artifact_url TEXT, error_code TEXT, error_message TEXT,
processing_token TEXT, processing_expires_at TEXT, created_order INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS print_jobs_status ON print_jobs(status,created_order);
CREATE TABLE IF NOT EXISTS pdf_artifacts (
print_job_id TEXT PRIMARY KEY REFERENCES print_jobs(id), object_key TEXT NOT NULL UNIQUE,
content_type TEXT NOT NULL, size BIGINT NOT NULL CHECK(size>0), sha256 TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency (
scope TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, resource_ids_json TEXT NOT NULL,
PRIMARY KEY(scope,key));
ALTER TABLE idempotency ADD COLUMN IF NOT EXISTS submitted_print_status TEXT;
CREATE TABLE IF NOT EXISTS outbox (
event_id TEXT PRIMARY KEY, message_json TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0, arrival_order BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(delivered);
-- Upgrade existing event rows in place. Scope is derived from their original
-- immutable payload, so both legacy and newly inserted events keep their order.
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS game_id TEXT GENERATED ALWAYS AS (message_json::jsonb->>'GameId') STORED NOT NULL;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS aggregate_id TEXT GENERATED ALWAYS AS (message_json::jsonb->>'AggregateId') STORED NOT NULL;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS available_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity';
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS worker_token TEXT;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS outbox_due ON outbox(available_at,arrival_order) WHERE delivered=0;
CREATE INDEX IF NOT EXISTS outbox_aggregate_pending ON outbox(game_id,aggregate_id,arrival_order) WHERE delivered=0;
INSERT INTO schema_version VALUES (2) ON CONFLICT DO NOTHING;
CREATE INDEX IF NOT EXISTS kits_game_search ON kits(game_id,id);
CREATE INDEX IF NOT EXISTS blanks_game_search ON blanks(game_id,number);
CREATE INDEX IF NOT EXISTS blanks_team_task_search ON blanks(game_id,team_id,task_id);
CREATE INDEX IF NOT EXISTS print_jobs_game_search ON print_jobs(game_id,created_order DESC,id);

ALTER TABLE print_jobs ADD COLUMN IF NOT EXISTS next_attempt_at TEXT;
ALTER TABLE print_jobs ADD COLUMN IF NOT EXISTS storage_failures INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS monitoring_baselines (
    profile TEXT NOT NULL, metric TEXT NOT NULL, baseline TEXT NOT NULL,
    PRIMARY KEY (profile, metric));

ALTER TABLE print_jobs ADD COLUMN IF NOT EXISTS cache_key TEXT;
ALTER TABLE print_jobs ADD COLUMN IF NOT EXISTS cache_until TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS print_reuse ON print_jobs(cache_key) WHERE cache_key IS NOT NULL;
