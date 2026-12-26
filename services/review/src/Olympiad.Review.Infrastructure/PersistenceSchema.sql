CREATE TABLE IF NOT EXISTS checks (
id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE, game_id TEXT NOT NULL,
snapshot TEXT NOT NULL, arrival_order BIGINT GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX IF NOT EXISTS checks_game ON checks(game_id);
CREATE INDEX IF NOT EXISTS checks_game_arrival ON checks(game_id,arrival_order);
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

-- Delivery metadata is separate from the immutable event payload (also on upgrade).
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS game_id TEXT;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS case_id TEXT;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS available_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity';
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS worker_token UUID;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
UPDATE outbox o SET game_id=o.message::jsonb #>> '{data,gameId}',
    case_id=CASE WHEN o.message::jsonb->>'type'='AllChecksCompleted' THEN NULL ELSE
        COALESCE(o.message::jsonb #>> '{data,checkId}',
            (SELECT a.check_id FROM appeals a WHERE a.id=o.message::jsonb #>> '{data,appealId}'))
        END
WHERE o.game_id IS NULL;
ALTER TABLE outbox ALTER COLUMN game_id SET NOT NULL;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS last_failure TEXT;
CREATE INDEX IF NOT EXISTS outbox_due ON outbox(
    (GREATEST(available_at,lease_until)='-infinity'),GREATEST(available_at,lease_until),arrival_order)
    WHERE published=0;
CREATE INDEX IF NOT EXISTS outbox_attention ON outbox(available_at,arrival_order)
    WHERE published=0 AND attempts>=8 AND last_failure IS NOT NULL;
CREATE INDEX IF NOT EXISTS outbox_pending_order ON outbox(arrival_order) WHERE published=0;
CREATE INDEX IF NOT EXISTS outbox_pending_game ON outbox(game_id,arrival_order) WHERE published=0;
CREATE INDEX IF NOT EXISTS outbox_pending_case ON outbox(game_id,case_id,arrival_order) WHERE published=0;
CREATE INDEX IF NOT EXISTS outbox_pending_barrier ON outbox(game_id,arrival_order) WHERE published=0 AND case_id IS NULL;

ALTER TABLE checks ADD COLUMN IF NOT EXISTS queue_stage INTEGER;
ALTER TABLE checks ADD COLUMN IF NOT EXISTS assigned_actor TEXT;
ALTER TABLE checks ADD COLUMN IF NOT EXISTS assignment_until TIMESTAMPTZ;
ALTER TABLE checks ADD COLUMN IF NOT EXISTS last_verdict_actor TEXT;
ALTER TABLE checks ADD COLUMN IF NOT EXISTS last_verdict_at TIMESTAMPTZ;
ALTER TABLE checks ADD COLUMN IF NOT EXISTS subject_team TEXT;
ALTER TABLE checks ADD COLUMN IF NOT EXISTS subject_task TEXT;
ALTER TABLE checks ADD COLUMN IF NOT EXISTS subject_blank TEXT;
UPDATE checks SET queue_stage=(snapshot::jsonb->>'stage')::INTEGER,
    assigned_actor=snapshot::jsonb #>> '{assignment,actorId}',
    assignment_until=(snapshot::jsonb #>> '{assignment,expiresAt}')::TIMESTAMPTZ,
    last_verdict_actor=snapshot::jsonb #>> '{history,-1,actorId}',
    last_verdict_at=(snapshot::jsonb #>> '{history,-1,recordedAt}')::TIMESTAMPTZ,
    subject_team=snapshot::jsonb #>> '{receipt,teamId}',
    subject_task=snapshot::jsonb #>> '{receipt,taskId}',
    subject_blank=snapshot::jsonb #>> '{receipt,blankId}'
WHERE queue_stage IS NULL;
ALTER TABLE checks ALTER COLUMN queue_stage SET NOT NULL;
CREATE INDEX IF NOT EXISTS checks_queue ON checks(game_id,queue_stage,arrival_order);
-- CheckStage.Pending/Checking and AppealPending/AppealChecking respectively.
-- Keep arrival order across both states, without a prefix of finished checks.
CREATE INDEX IF NOT EXISTS checks_next_answer ON checks(game_id,arrival_order) WHERE queue_stage IN (0,1);
CREATE INDEX IF NOT EXISTS checks_next_appeal ON checks(game_id,arrival_order) WHERE queue_stage IN (3,4);
CREATE INDEX IF NOT EXISTS checks_assigned_actor ON checks(assigned_actor,assignment_until);
CREATE INDEX IF NOT EXISTS checks_due_assignments ON checks(assignment_until,arrival_order)
    WHERE assignment_until IS NOT NULL;
CREATE INDEX IF NOT EXISTS checks_recent_actor ON checks(game_id,last_verdict_actor,last_verdict_at DESC);
CREATE INDEX IF NOT EXISTS checks_search_task ON checks(game_id,subject_task,arrival_order);
CREATE INDEX IF NOT EXISTS checks_search_blank ON checks(game_id,subject_blank,arrival_order);
CREATE INDEX IF NOT EXISTS checks_team_task ON checks(game_id,subject_team,subject_task);
CREATE INDEX IF NOT EXISTS appeals_check ON appeals(check_id);

CREATE TABLE IF NOT EXISTS monitoring_baselines (
    profile TEXT NOT NULL, metric TEXT NOT NULL, baseline TEXT NOT NULL,
    PRIMARY KEY (profile, metric));

-- Only unpublished manifests can advance on a timer. A higher admission resets publication.
CREATE INDEX IF NOT EXISTS completions_waiting ON completions(game_id) WHERE snapshot::jsonb->>'published'='false' AND snapshot::jsonb->>'receiptIds' IS NOT NULL;
CREATE INDEX IF NOT EXISTS checks_manifest ON checks(game_id,receipt_id);
CREATE INDEX IF NOT EXISTS checks_pending_review ON checks(game_id,arrival_order) INCLUDE(id)
    WHERE CASE WHEN snapshot::jsonb->>'verdict' IS NULL OR snapshot::jsonb->>'retake' IS NOT NULL THEN 1 ELSE 0 END = 1;
CREATE INDEX IF NOT EXISTS appeals_pending_review ON appeals(game_id,arrival_order) INCLUDE(id)
    WHERE snapshot::jsonb->>'resolved'='false';

-- Online-compatible additive projection. Old writers also update it through the trigger.
CREATE OR REPLACE FUNCTION maintain_task_total_parts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    data jsonb;
    prior integer;
    current_value integer;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        data := OLD.snapshot::jsonb;
        prior := (data->>'verdict')::integer;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        data := NEW.snapshot::jsonb;
        current_value := (data->>'verdict')::integer;
    END IF;
    IF TG_OP = 'INSERT' THEN
        INSERT INTO task_total_parts(game_id, task_id, bucket, attempts, decided, correct)
        VALUES(NEW.game_id, data #>> '{receipt,taskId}', NEW.arrival_order % 16, 1, (current_value IS NOT NULL)::int,
               (current_value IS NOT DISTINCT FROM 0)::int)
        ON CONFLICT(game_id,task_id,bucket) DO UPDATE SET attempts=task_total_parts.attempts+1,
            decided=task_total_parts.decided+excluded.decided, correct=task_total_parts.correct+excluded.correct;
    ELSIF TG_OP = 'DELETE' OR prior IS DISTINCT FROM current_value THEN
        UPDATE task_total_parts SET attempts=attempts-(TG_OP='DELETE')::int,
            decided=decided+(current_value IS NOT NULL)::int-(prior IS NOT NULL)::int,
            correct=correct+(current_value IS NOT DISTINCT FROM 0)::int-(prior IS NOT DISTINCT FROM 0)::int
        WHERE game_id=OLD.game_id AND task_id=data #>> '{receipt,taskId}'
            AND bucket=OLD.arrival_order % 16;
    END IF;
    RETURN NULL;
END $$;

DO $upgrade$
BEGIN
    IF to_regclass('task_total_parts') IS NULL THEN
        LOCK TABLE checks IN SHARE ROW EXCLUSIVE MODE;
        -- Existing readers use task_totals. Keep their shape and switch the projection
        -- atomically with the trigger. An old initializer sees the view and skips backfill.
        IF to_regclass('task_totals') IS NOT NULL THEN
            DROP TRIGGER IF EXISTS check_task_totals ON checks;
            ALTER TABLE task_totals RENAME TO task_totals_v1;
        END IF;
        CREATE TABLE task_total_parts (
            game_id text NOT NULL, task_id text NOT NULL,
            bucket smallint NOT NULL,
            attempts bigint NOT NULL, decided bigint NOT NULL, correct bigint NOT NULL,
            PRIMARY KEY(game_id,task_id,bucket),
            CHECK (0 <= correct AND correct <= decided AND decided <= attempts)
        );
        -- Verdict.Correct is zero in the persisted CheckSnapshot format.
        INSERT INTO task_total_parts
        SELECT game_id, snapshot::jsonb #>> '{receipt,taskId}', arrival_order % 16, count(*),
               count(snapshot::jsonb->>'verdict'), count(*) FILTER (WHERE snapshot::jsonb->>'verdict'='0')
        FROM checks GROUP BY 1,2,3;
        CREATE VIEW task_totals AS
            SELECT game_id, task_id, sum(attempts)::bigint AS attempts,
                sum(decided)::bigint AS decided, sum(correct)::bigint AS correct
            FROM task_total_parts GROUP BY game_id,task_id;
        CREATE TRIGGER check_task_total_parts AFTER INSERT OR UPDATE OF snapshot OR DELETE ON checks
            FOR EACH ROW EXECUTE FUNCTION maintain_task_total_parts();
    END IF;
END $upgrade$;
