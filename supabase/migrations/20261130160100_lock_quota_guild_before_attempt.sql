-- Preserve the same guild/day -> user/day -> reservation order as settlement.
-- For a schema downgrade after draining quota, restore only
-- mark_quota_usage_attempted from 027_atomic_quota_reservations.sql.
DO $quota_attempt_lock_order$
DECLARE
  routine CONSTANT REGPROCEDURE := 'public.mark_quota_usage_attempted(text)'::regprocedure;
  definition TEXT := pg_get_functiondef(routine);
  user_insert CONSTANT TEXT := $insert$  INSERT INTO public.usage_tracking (guild_id, user_id, usage_date)
  VALUES (v_identity.guild_id, v_identity.user_id, v_identity.usage_date)
  ON CONFLICT ON CONSTRAINT usage_tracking_guild_id_user_id_usage_date_key DO NOTHING;

$insert$;
  guild_lock CONSTANT TEXT := $lock$  -- Every lifecycle mutation locks the aggregate before the user row.
  PERFORM 1
  FROM public.guild_daily_usage gdu
  WHERE gdu.guild_id = v_identity.guild_id
    AND gdu.usage_date = v_identity.usage_date
  FOR UPDATE;

$lock$;
  before_order CONSTANT TEXT := user_insert || guild_lock;
  after_order CONSTANT TEXT := guild_lock || user_insert;
BEGIN
  IF strpos(definition, after_order) = 0 THEN
    IF length(definition) - length(replace(definition, before_order, '')) <> length(before_order) THEN
      RAISE EXCEPTION 'Unexpected quota attempt lock order';
    END IF;
    EXECUTE replace(definition, before_order, after_order);
  END IF;
END;
$quota_attempt_lock_order$;
