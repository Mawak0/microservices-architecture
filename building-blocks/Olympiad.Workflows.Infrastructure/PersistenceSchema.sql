CREATE TABLE IF NOT EXISTS processes (
  id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, scope TEXT NOT NULL, operation_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL, snapshot TEXT NOT NULL, status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL, next_attempt TIMESTAMPTZ NOT NULL, lease_until TIMESTAMPTZ,
  expected_checkpoint TEXT, resource_id TEXT,
  UNIQUE(actor_id,scope,operation_key));
CREATE INDEX IF NOT EXISTS processes_ready ON processes(next_attempt,created_at) WHERE status NOT IN ('Completed','Failed');
CREATE INDEX IF NOT EXISTS processes_checkpoint ON processes(expected_checkpoint,resource_id) WHERE status NOT IN ('Completed','Failed');
CREATE TABLE IF NOT EXISTS process_checkpoints (
  checkpoint TEXT NOT NULL, resource_id TEXT NOT NULL, error TEXT, PRIMARY KEY(checkpoint,resource_id));
CREATE TABLE IF NOT EXISTS process_history (
  ordinal BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, process_id TEXT NOT NULL REFERENCES processes(id),
  status TEXT NOT NULL, attempt INTEGER NOT NULL, error TEXT, recorded_at TIMESTAMPTZ NOT NULL);

-- Keep large immutable calls in TOAST as lease metadata changes.
ALTER TABLE processes ADD COLUMN IF NOT EXISTS saved_invocation TEXT;
