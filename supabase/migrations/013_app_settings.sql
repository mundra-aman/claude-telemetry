DO $$
BEGIN
    IF to_regclass('public.app_settings') IS NULL THEN
        CREATE TABLE public.app_settings (
            key TEXT CONSTRAINT claude_telemetry_settings_pkey PRIMARY KEY,
            value JSONB NOT NULL DEFAULT '{}'::jsonb,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
    ELSIF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint
        WHERE conrelid = to_regclass('public.app_settings')
          AND contype = 'p' AND conname = 'claude_telemetry_settings_pkey'
    ) THEN
        RAISE EXCEPTION 'public.app_settings already exists outside Claude Telemetry';
    END IF;
END $$;

INSERT INTO public.app_settings (key, value, updated_at)
VALUES ('alerts_check', '{}'::jsonb, 'epoch')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.app_settings TO service_role;
ALTER TABLE public.sync_log ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS thread TEXT;
ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS message_ref TEXT;
ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS resolve_at TIMESTAMPTZ;
ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS resolved_text TEXT;
ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_notif_open
    ON public.notification_history(user_id, channel, thread)
    WHERE resolved_at IS NULL AND message_ref IS NOT NULL;

DROP POLICY IF EXISTS "Service can insert notifications" ON public.notification_history;
DROP POLICY IF EXISTS "Users insert own preferences" ON public.user_preferences;
DROP POLICY IF EXISTS "Users update own preferences" ON public.user_preferences;

REVOKE ALL ON public.app_settings, public.sync_log, public.machines, public.users,
    public.machine_owners, public.daily_usage, public.sessions, public.rate_limits,
    public.stats_extra, public.user_preferences, public.blocks, public.notification_history,
    public.effort_usage, public.retention_settings, public.agent_updates, public.retired_machine_ids
    FROM PUBLIC, anon, authenticated;

REVOKE ALL ON SEQUENCE public.daily_usage_id_seq, public.rate_limits_id_seq,
    public.stats_extra_id_seq, public.sync_log_id_seq, public.blocks_id_seq,
    public.notification_history_id_seq, public.effort_usage_id_seq, public.agent_updates_id_seq
    FROM PUBLIC, anon, authenticated;

REVOKE EXECUTE ON FUNCTION public.get_usage_summary(date,date,uuid),
    public.get_project_costs(date,date,uuid), public.get_weekly_rate_estimate(uuid),
    public.get_machine_summary(date,date), public.get_effort_breakdown(date,date,uuid),
    public.get_model_usage(date,date,uuid), public.apply_retention(boolean), public.get_storage_stats(),
    public.get_machine_model_summary(date,date), public.get_machine_family_summary(date,date)
    FROM PUBLIC, anon, authenticated;

ALTER FUNCTION public.get_usage_summary(date,date,uuid) SET search_path = pg_catalog, public;
ALTER FUNCTION public.get_effort_breakdown(date,date,uuid) SET search_path = pg_catalog, public;
