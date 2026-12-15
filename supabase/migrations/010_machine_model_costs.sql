CREATE OR REPLACE FUNCTION public.get_machine_model_summary(
    p_start_date DATE DEFAULT '2020-01-01', p_end_date DATE DEFAULT CURRENT_DATE
) RETURNS TABLE(
    machine_id UUID, machine_name TEXT, total_cost NUMERIC,
    total_tokens BIGINT, days_active INTEGER, last_activity DATE, top_project TEXT,
    last_sync_at TIMESTAMPTZ, sync_interval_minutes INTEGER,
    opus_cost NUMERIC, sonnet_cost NUMERIC, haiku_cost NUMERIC, other_cost NUMERIC
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    WITH selected_usage AS (
        SELECT u.machine_id, u.date, u.cost_usd, u.total_tokens,
            CASE
                WHEN model ~* '(^|[-_.[:space:]])opus($|[-_.[:space:]])' THEN 'opus'
                WHEN model ~* '(^|[-_.[:space:]])sonnet($|[-_.[:space:]])' THEN 'sonnet'
                WHEN model ~* '(^|[-_.[:space:]])haiku($|[-_.[:space:]])' THEN 'haiku'
                ELSE 'other'
            END AS family
        FROM daily_usage u WHERE u.date BETWEEN p_start_date AND p_end_date
    )
    SELECT m.id, m.name,
        COALESCE(SUM(d.cost_usd), 0)::NUMERIC,
        COALESCE(SUM(d.total_tokens), 0)::BIGINT,
        COUNT(DISTINCT d.date)::INTEGER, MAX(d.date),
        (SELECT d2.project FROM daily_usage d2 WHERE d2.machine_id = m.id
            AND d2.date BETWEEN p_start_date AND p_end_date
            GROUP BY d2.project ORDER BY SUM(d2.cost_usd) DESC LIMIT 1),
        m.last_sync_at, m.sync_interval_minutes,
        COALESCE(SUM(d.cost_usd) FILTER (WHERE d.family = 'opus'), 0),
        COALESCE(SUM(d.cost_usd) FILTER (WHERE d.family = 'sonnet'), 0),
        COALESCE(SUM(d.cost_usd) FILTER (WHERE d.family = 'haiku'), 0),
        COALESCE(SUM(d.cost_usd) FILTER (WHERE d.family = 'other'), 0)
    FROM machines m
    LEFT JOIN selected_usage d ON d.machine_id = m.id
    WHERE m.is_active = true
    GROUP BY m.id, m.name, m.last_sync_at, m.sync_interval_minutes
    ORDER BY 3 DESC, 2;
$$;

REVOKE ALL ON FUNCTION public.get_machine_model_summary(DATE, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_machine_model_summary(DATE, DATE) TO service_role;
