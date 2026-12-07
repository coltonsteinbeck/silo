-- Bound stored memory at the database boundary, including concurrent writers.
UPDATE public.user_memory SET created_at = now() WHERE created_at IS NULL OR NOT isfinite(created_at) OR created_at > now();
UPDATE public.server_memory SET created_at = now() WHERE created_at IS NULL OR NOT isfinite(created_at) OR created_at > now();
ALTER TABLE public.user_memory ALTER COLUMN created_at SET NOT NULL;
ALTER TABLE public.server_memory ALTER COLUMN created_at SET NOT NULL;

CREATE OR REPLACE FUNCTION public.enforce_personal_memory_limits()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  stored_count integer;
  stored_bytes bigint;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.created_at := OLD.created_at;
  ELSE
    NEW.created_at := least(now(), coalesce(NEW.created_at, now()));
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.user_id <> OLD.user_id THEN
    RAISE EXCEPTION 'Cannot transfer personal memory';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('personal-memory:' || NEW.user_id, 0));
  SELECT count(*), coalesce(sum(octet_length(memory_content)), 0)
    INTO stored_count, stored_bytes FROM public.user_memory
   WHERE user_id = NEW.user_id AND id <> NEW.id AND expires_at > now();
  IF octet_length(NEW.memory_content) > 4096 OR stored_count >= 100
     OR stored_bytes + octet_length(NEW.memory_content) > 131072 THEN
    RAISE EXCEPTION 'Personal memory storage limit reached' USING ERRCODE = '23514';
  END IF;
  NEW.expires_at := least(coalesce(NEW.expires_at, NEW.created_at + interval '30 days'),
                          NEW.created_at + interval '365 days');
  RETURN NEW;
END $$;

UPDATE public.user_memory SET expires_at = least(coalesce(expires_at, created_at + interval '30 days'),
                                                   created_at + interval '365 days')
WHERE expires_at IS NULL OR expires_at > created_at + interval '365 days';

CREATE TRIGGER personal_memory_limits BEFORE INSERT OR UPDATE ON public.user_memory
FOR EACH ROW EXECUTE FUNCTION public.enforce_personal_memory_limits();

CREATE OR REPLACE FUNCTION public.apply_server_memory_retention()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE days integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.created_at := OLD.created_at;
  ELSE
    NEW.created_at := least(now(), coalesce(NEW.created_at, now()));
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('server-memory:' || NEW.server_id, 0));
  SELECT memory_retention_days INTO days FROM public.server_config WHERE guild_id = NEW.server_id;
  NEW.expires_at := least(NEW.expires_at, NEW.created_at + make_interval(days => coalesce(days, 30)));
  RETURN NEW;
END $$;

UPDATE public.server_memory m
   SET expires_at = least(m.expires_at, m.created_at + make_interval(days => coalesce(
       (SELECT memory_retention_days FROM public.server_config WHERE guild_id = m.server_id), 30)));
CREATE TRIGGER server_memory_retention BEFORE INSERT OR UPDATE ON public.server_memory
FOR EACH ROW EXECUTE FUNCTION public.apply_server_memory_retention();

CREATE OR REPLACE FUNCTION public.shorten_existing_memory_retention()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('server-memory:' || NEW.guild_id, 0));
  UPDATE public.server_memory SET expires_at = created_at + make_interval(days => coalesce(NEW.memory_retention_days, 30))
   WHERE server_id = NEW.guild_id AND expires_at > created_at + make_interval(days => coalesce(NEW.memory_retention_days, 30));
  RETURN NEW;
END $$;
CREATE TRIGGER server_config_memory_retention AFTER INSERT OR UPDATE OF memory_retention_days ON public.server_config
FOR EACH ROW EXECUTE FUNCTION public.shorten_existing_memory_retention();
