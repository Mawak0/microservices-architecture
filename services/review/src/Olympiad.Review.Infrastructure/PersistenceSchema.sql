CREATE TABLE IF NOT EXISTS checks (
id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE, game_id TEXT NOT NULL,
snapshot TEXT NOT NULL, arrival_order BIGINT GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX IF NOT EXISTS checks_game ON checks(game_id);
CREATE INDEX IF NOT EXISTS checks_game_arrival ON checks(game_id,arrival_order);
DO $migration$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='checks'::regclass
                   AND attname='assignment_until' AND NOT attisdropped) THEN
        ALTER TABLE checks ADD COLUMN assignment_until TIMESTAMPTZ;
        UPDATE checks SET assignment_until=(snapshot::jsonb #>> '{assignment,expiresAt}')::TIMESTAMPTZ
        WHERE snapshot::jsonb #>> '{assignment,expiresAt}' IS NOT NULL;
    END IF;
END
$migration$;
CREATE INDEX IF NOT EXISTS checks_due_assignments ON checks(assignment_until,arrival_order)
    WHERE assignment_until IS NOT NULL;
CREATE TABLE IF NOT EXISTS appeals (
id TEXT PRIMARY KEY, check_id TEXT NOT NULL REFERENCES checks(id),
game_id TEXT NOT NULL, team_id TEXT NOT NULL, task_id TEXT NOT NULL, snapshot TEXT NOT NULL, arrival_order BIGINT GENERATED ALWAYS AS IDENTITY,
UNIQUE(game_id,team_id,task_id)
);
CREATE TABLE IF NOT EXISTS quotas (
game_id TEXT PRIMARY KEY, limit_value BIGINT NOT NULL CHECK(limit_value>=0),
used INTEGER NOT NULL CHECK(used>=0)
);
CREATE TABLE IF NOT EXISTS completions (game_id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS incoming_receipts (event_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency (
actor_id TEXT NOT NULL, operation TEXT NOT NULL, key TEXT NOT NULL,
fingerprint TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(actor_id,operation,key)
);
CREATE TABLE IF NOT EXISTS outbox (
event_id TEXT PRIMARY KEY, message TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0, arrival_order BIGINT GENERATED ALWAYS AS IDENTITY
);

CREATE TABLE IF NOT EXISTS monitoring_baselines (
    profile TEXT NOT NULL, metric TEXT NOT NULL, baseline TEXT NOT NULL,
    PRIMARY KEY (profile, metric));
