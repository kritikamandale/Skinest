"""Support ungraded conditions, safe audit events and the review queue."""
from alembic import op

revision = "0018"
down_revision = "0017"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TYPE severity_enum ADD VALUE IF NOT EXISTS 'ungraded'")
    op.execute("""CREATE POLICY review_queue_submit ON review_queue FOR INSERT
        WITH CHECK (assigned_to IS NULL AND status = 'pending' AND EXISTS
            (SELECT 1 FROM recommendations r WHERE r.id = recommendation_id
             AND r.user_id = app_current_user_id()))""")
    op.execute("""CREATE POLICY review_queue_read_own ON review_queue FOR SELECT
        USING (EXISTS (SELECT 1 FROM recommendations r WHERE r.id = recommendation_id
               AND r.user_id = app_current_user_id()))""")
    op.execute("""CREATE OR REPLACE FUNCTION public.audit_trigger_fn() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
        DECLARE actor uuid := public.app_current_user_id();
        BEGIN
            IF TG_TABLE_NAME = 'users' AND TG_OP = 'DELETE' THEN
                INSERT INTO public.audit_logs(id, action, entity_type, timestamp)
                VALUES (gen_random_uuid(), TG_OP, TG_TABLE_NAME, now());
            ELSE
                INSERT INTO public.audit_logs(id, user_id, action, entity_type, entity_id, timestamp)
                VALUES (gen_random_uuid(), actor, TG_OP, TG_TABLE_NAME,
                        CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END, now());
            END IF;
            RETURN NULL;
        END $$""")
    # Historical snapshots can include account secrets. Keep event identity and timing.
    op.execute("""UPDATE audit_logs SET metadata = '{}'::jsonb
        WHERE metadata IS NOT NULL AND metadata <> '{}'::jsonb""")


def downgrade():
    op.execute("DROP POLICY IF EXISTS review_queue_read_own ON review_queue")
    op.execute("DROP POLICY IF EXISTS review_queue_submit ON review_queue")
    # Keep the additive enum value used by scan history and the redacted trigger.
