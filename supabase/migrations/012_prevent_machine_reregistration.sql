CREATE TABLE IF NOT EXISTS public.retired_machine_ids (
    machine_id UUID PRIMARY KEY,
    retired_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.retired_machine_ids ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.retired_machine_ids FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.retired_machine_ids TO service_role;

CREATE OR REPLACE FUNCTION public.remember_deleted_machine()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    INSERT INTO public.retired_machine_ids(machine_id) VALUES (OLD.id)
    ON CONFLICT (machine_id) DO NOTHING;
    RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.reject_deleted_machine()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.retired_machine_ids WHERE machine_id = NEW.id) THEN
        RAISE check_violation USING MESSAGE = 'Machine has been deleted. Enrol it again to resume syncing.';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.remember_deleted_machine() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.reject_deleted_machine() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS remember_deleted_machine ON public.machines;
CREATE TRIGGER remember_deleted_machine AFTER DELETE ON public.machines
FOR EACH ROW EXECUTE FUNCTION public.remember_deleted_machine();

DROP TRIGGER IF EXISTS reject_deleted_machine ON public.machines;
CREATE TRIGGER reject_deleted_machine AFTER INSERT ON public.machines
FOR EACH ROW EXECUTE FUNCTION public.reject_deleted_machine();
