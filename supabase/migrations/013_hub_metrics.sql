CREATE TABLE IF NOT EXISTS public.hub_request_metrics (
    request_id UUID PRIMARY KEY,
    machine_id UUID NOT NULL REFERENCES public.machines(id) ON DELETE CASCADE,
    date DATE NOT NULL,
    model TEXT NOT NULL CHECK (model ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$'),
    cost_micros BIGINT NOT NULL CHECK (cost_micros BETWEEN 0 AND 1000000000000)
);
CREATE INDEX IF NOT EXISTS hub_request_metrics_machine_date
    ON public.hub_request_metrics(machine_id, date);
CREATE INDEX IF NOT EXISTS hub_request_metrics_date
    ON public.hub_request_metrics(date);

CREATE TABLE IF NOT EXISTS public.hub_queue_status (
    machine_id UUID PRIMARY KEY REFERENCES public.machines(id) ON DELETE CASCADE,
    pending INTEGER NOT NULL CHECK (pending >= 0),
    reported_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE public.hub_request_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hub_queue_status ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.hub_request_metrics, public.hub_queue_status
    FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.hub_request_metrics TO service_role;
GRANT SELECT, INSERT, UPDATE ON public.hub_queue_status TO service_role;

CREATE OR REPLACE FUNCTION public.hub_request_summary(
    p_start DATE, p_end DATE, p_machine UUID DEFAULT NULL
) RETURNS JSONB LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
    WITH eligible AS (
        SELECT r.machine_id, m.name, r.model, r.date, r.cost_micros, r.request_id
        FROM public.hub_request_metrics r
        JOIN public.machines m ON m.id = r.machine_id AND m.is_active
        WHERE r.date BETWEEN p_start AND p_end
          AND (p_machine IS NULL OR r.machine_id = p_machine)
    ), top_requests AS (
        SELECT * FROM eligible ORDER BY cost_micros DESC, request_id LIMIT 100
    )
    SELECT jsonb_build_object(
        'count', count(*),
        'cost_micros', coalesce(sum(cost_micros), 0),
        'items', coalesce((
            SELECT jsonb_agg(to_jsonb(t) - 'request_id' ORDER BY t.cost_micros DESC, t.request_id)
            FROM top_requests t
        ), '[]'::jsonb)
    ) FROM eligible;
$$;
REVOKE ALL ON FUNCTION public.hub_request_summary(DATE, DATE, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_request_summary(DATE, DATE, UUID) TO service_role;
