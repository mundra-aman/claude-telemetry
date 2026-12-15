BEGIN;

LOCK TABLE public.machines, public.daily_usage, public.sessions, public.effort_usage,
    public.blocks, public.rate_limits, public.stats_extra, public.sync_log IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.machines) THEN
        RAISE EXCEPTION 'Hub collection requires a clean telemetry database';
    END IF;
END;
$$;

CREATE SCHEMA hub_telemetry;
REVOKE ALL ON SCHEMA hub_telemetry FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE hub_telemetry.account (
    singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
    account_uuid UUID NOT NULL,
    enabled_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE hub_telemetry.enrollments (
    machine_id UUID PRIMARY KEY REFERENCES public.machines(id) ON DELETE CASCADE,
    key_hash BYTEA UNIQUE NOT NULL,
    enrolled_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE hub_telemetry.receipts (
    event_id TEXT PRIMARY KEY,
    machine_id UUID NOT NULL REFERENCES hub_telemetry.enrollments(machine_id) ON DELETE CASCADE
);
CREATE INDEX ON hub_telemetry.receipts(machine_id);

REVOKE INSERT, UPDATE ON public.machines, public.daily_usage, public.sessions,
    public.effort_usage, public.blocks, public.rate_limits, public.stats_extra, public.sync_log
    FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.daily_usage ALTER COLUMN cost_usd TYPE NUMERIC(20, 6);

CREATE FUNCTION hub_telemetry.enroll_machine(p_name TEXT)
RETURNS TABLE(machine_id UUID, machine_key TEXT)
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    new_machine UUID := gen_random_uuid();
    new_key TEXT := replace(gen_random_uuid()::TEXT || gen_random_uuid()::TEXT, '-', '');
BEGIN
    IF NOT EXISTS (SELECT 1 FROM hub_telemetry.account) OR char_length(btrim(p_name)) NOT BETWEEN 1 AND 100 THEN
        RAISE EXCEPTION 'Configure the Hub account and provide a machine label';
    END IF;
    INSERT INTO public.machines(id, name, api_key) VALUES (new_machine, btrim(p_name), gen_random_uuid()::TEXT);
    INSERT INTO hub_telemetry.enrollments(machine_id, key_hash)
    VALUES (new_machine, sha256(convert_to(new_key, 'UTF8')));
    RETURN QUERY SELECT new_machine, new_key;
END;
$$;
REVOKE ALL ON FUNCTION hub_telemetry.enroll_machine(TEXT) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ingest_hub_usage(p_machine_key TEXT, p_account_uuid UUID, p_events JSONB)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    enrolled_machine UUID;
    accept_since TIMESTAMPTZ;
    accepted INTEGER;
BEGIN
    IF p_machine_key IS NULL OR p_machine_key !~ '^[0-9a-f]{64}$' THEN
        RAISE insufficient_privilege USING MESSAGE = 'Invalid Hub enrollment';
    END IF;

    SELECT m.id, greatest(a.enabled_at, e.enrolled_at)
    INTO enrolled_machine, accept_since
    FROM hub_telemetry.enrollments e
    JOIN public.machines m ON m.id = e.machine_id AND m.is_active
    JOIN hub_telemetry.account a ON a.account_uuid = p_account_uuid
    WHERE e.key_hash = sha256(convert_to(p_machine_key, 'UTF8'))
    FOR UPDATE OF m;

    IF enrolled_machine IS NULL THEN
        RAISE insufficient_privilege USING MESSAGE = 'Invalid Hub enrollment';
    END IF;
    IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' OR jsonb_array_length(p_events) > 100 THEN
        RAISE invalid_parameter_value USING MESSAGE = 'Invalid Hub usage batch';
    END IF;

    WITH batch AS (
        SELECT DISTINCT ON (event_id) *
        FROM jsonb_to_recordset(p_events) AS event(
            event_id TEXT, occurred_at TIMESTAMPTZ, model TEXT, cost_micros BIGINT,
            input_tokens BIGINT, output_tokens BIGINT, cache_read_tokens BIGINT, cache_creation_tokens BIGINT
        )
        WHERE event_id ~ '^[0-9a-f]{64}$'
            AND occurred_at BETWEEN accept_since AND clock_timestamp() + interval '5 minutes'
            AND model ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$'
            AND cost_micros BETWEEN 0 AND 1000000000000
            AND input_tokens BETWEEN 0 AND 1000000000000
            AND output_tokens BETWEEN 0 AND 1000000000000
            AND cache_read_tokens BETWEEN 0 AND 1000000000000
            AND cache_creation_tokens BETWEEN 0 AND 1000000000000
        ORDER BY event_id
    ), received AS (
        INSERT INTO hub_telemetry.receipts(event_id, machine_id)
        SELECT event_id, enrolled_machine FROM batch
        ON CONFLICT (event_id) DO NOTHING
        RETURNING event_id
    ), sums AS (
        SELECT (occurred_at AT TIME ZONE 'UTC')::DATE AS day, model,
            sum(cost_micros) / 1000000 AS cost,
            sum(input_tokens) AS inputs, sum(output_tokens) AS outputs,
            sum(cache_read_tokens) AS cache_reads, sum(cache_creation_tokens) AS cache_writes
        FROM batch JOIN received USING (event_id)
        GROUP BY day, model
    ), saved AS (
        INSERT INTO public.daily_usage AS d(
            machine_id, date, project, model, cost_usd, input_tokens, output_tokens,
            cache_read_tokens, cache_creation_tokens, total_tokens
        )
        SELECT enrolled_machine, day, 'Claude Code', model, cost, inputs, outputs,
            cache_reads, cache_writes, inputs + outputs + cache_reads + cache_writes
        FROM sums
        ON CONFLICT (machine_id, date, project, model) DO UPDATE SET
            cost_usd = d.cost_usd + EXCLUDED.cost_usd,
            input_tokens = d.input_tokens + EXCLUDED.input_tokens,
            output_tokens = d.output_tokens + EXCLUDED.output_tokens,
            cache_read_tokens = d.cache_read_tokens + EXCLUDED.cache_read_tokens,
            cache_creation_tokens = d.cache_creation_tokens + EXCLUDED.cache_creation_tokens,
            total_tokens = d.total_tokens + EXCLUDED.total_tokens
        RETURNING 1
    )
    SELECT count(*)::INTEGER INTO accepted FROM received;

    IF accepted > 0 THEN
        UPDATE public.machines SET last_sync_at = clock_timestamp() WHERE id = enrolled_machine;
    END IF;
    RETURN accepted;
END;
$$;

REVOKE ALL ON FUNCTION public.ingest_hub_usage(TEXT, UUID, JSONB) FROM PUBLIC, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ingest_hub_usage(TEXT, UUID, JSONB) TO anon;

CREATE FUNCTION public.is_hub_telemetry() RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$ SELECT true; $$;
REVOKE ALL ON FUNCTION public.is_hub_telemetry() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_hub_telemetry() TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
