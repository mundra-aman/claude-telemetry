CREATE OR REPLACE FUNCTION public.get_machine_family_summary(
    p_start_date DATE DEFAULT '2020-01-01', p_end_date DATE DEFAULT CURRENT_DATE
) RETURNS TABLE(
    machine_id UUID, machine_name TEXT, total_cost NUMERIC,
    total_tokens BIGINT, days_active INTEGER, last_activity DATE, top_project TEXT,
    last_sync_at TIMESTAMPTZ, sync_interval_minutes INTEGER,
    opus_cost NUMERIC, sonnet_cost NUMERIC, haiku_cost NUMERIC, other_cost NUMERIC,
    fable_cost NUMERIC, remaining_cost NUMERIC
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
    SELECT s.*, COALESCE(f.cost, 0), s.other_cost - COALESCE(f.cost, 0)
    FROM public.get_machine_model_summary(p_start_date, p_end_date) s
    LEFT JOIN (
        SELECT u.machine_id, SUM(u.cost_usd) AS cost
        FROM public.daily_usage u
        WHERE u.date BETWEEN p_start_date AND p_end_date
          AND u.model ~* '(^|[-_.[:space:]])fable($|[-_.[:space:]])'
          AND u.model !~* '(^|[-_.[:space:]])(opus|sonnet|haiku)($|[-_.[:space:]])'
        GROUP BY u.machine_id
    ) f ON f.machine_id = s.machine_id
    ORDER BY s.total_cost DESC, s.machine_name;
$$;

REVOKE ALL ON FUNCTION public.get_machine_family_summary(DATE, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_machine_family_summary(DATE, DATE) TO service_role;
