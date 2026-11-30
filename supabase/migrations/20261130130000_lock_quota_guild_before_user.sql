-- Keep settlement lock order consistent with the expiry sweep, including
-- when retention removed an aggregate. Only move the user aggregate insert.
-- For a schema downgrade after draining quota, restore commit_quota_usage
-- and release_quota_usage from 027_atomic_quota_reservations.sql and apply
-- only the release compatibility block from
-- 20261129235900_confirm_quota_recovery.sql in the same transaction.
-- Update the applicable ledgers using docs/QUOTA_RECOVERY.md.

DO $quota_settlement_lock_order$
DECLARE
  v_routine REGPROCEDURE;
  v_definition TEXT;
  v_user_insert CONSTANT TEXT := $insert$  INSERT INTO public.usage_tracking (guild_id, user_id, usage_date)
  VALUES (v_identity.guild_id, v_identity.user_id, v_identity.usage_date)
  ON CONFLICT ON CONSTRAINT usage_tracking_guild_id_user_id_usage_date_key DO NOTHING;

$insert$;
  v_guild_lock CONSTANT TEXT := $lock$  PERFORM 1
  FROM public.guild_daily_usage gdu
  WHERE gdu.guild_id = v_identity.guild_id
    AND gdu.usage_date = v_identity.usage_date
  FOR UPDATE;

$lock$;
  v_before CONSTANT TEXT := v_user_insert || v_guild_lock;
  v_after CONSTANT TEXT := v_guild_lock || v_user_insert;
BEGIN
  FOREACH v_routine IN ARRAY ARRAY[
    'public.commit_quota_usage(text,integer)'::regprocedure,
    'public.release_quota_usage(text,text)'::regprocedure
  ] LOOP
    v_definition := pg_get_functiondef(v_routine);
    IF strpos(v_definition, v_after) > 0 THEN CONTINUE; END IF;
    IF length(v_definition) - length(replace(v_definition, v_before, '')) <> length(v_before) THEN
      RAISE EXCEPTION 'Unexpected quota settlement lock order in %', v_routine;
    END IF;
    EXECUTE replace(v_definition, v_before, v_after);
  END LOOP;
END;
$quota_settlement_lock_order$;
