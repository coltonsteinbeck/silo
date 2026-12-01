-- Keep guild/day locking ahead of user inserts and reservation locks.
-- Restore the corresponding routines from 20261125234019 and 20261127082110
-- only during a reviewed schema downgrade after the journals are drained.
DO $quota_recovery_lock_order$
DECLARE
  v_definition TEXT;
  v_before TEXT;
  v_after TEXT;
  v_user_insert CONSTANT TEXT := $insert$  INSERT INTO public.usage_tracking (guild_id, user_id, usage_date)
  VALUES (v_identity.guild_id, v_identity.user_id, v_identity.usage_date)
  ON CONFLICT ON CONSTRAINT usage_tracking_guild_id_user_id_usage_date_key DO NOTHING;
$insert$;
  v_image_lock CONSTANT TEXT := $lock$  PERFORM 1 FROM public.guild_daily_usage gdu
    WHERE gdu.guild_id = v_identity.guild_id AND gdu.usage_date = v_identity.usage_date
    FOR UPDATE;
$lock$;
  v_voice_lock CONSTANT TEXT := $lock$  PERFORM 1 FROM public.guild_daily_usage gdu
  WHERE gdu.guild_id = v_guild_id AND gdu.usage_date = v_usage_date
  FOR UPDATE;
$lock$;
  v_voice_insert CONSTANT TEXT := $insert$  INSERT INTO public.guild_daily_usage (guild_id, usage_date)
  VALUES (v_guild_id, v_usage_date)
  ON CONFLICT ON CONSTRAINT guild_daily_usage_pkey DO NOTHING;

$insert$;
BEGIN
  v_definition := pg_get_functiondef(
    'public.release_rejected_image_quota_usage(text,text,text,integer,text,text)'::regprocedure
  );
  v_before := v_user_insert || v_image_lock;
  v_after := v_image_lock || v_user_insert;
  IF strpos(v_definition, v_after) = 0 THEN
    IF length(v_definition) - length(replace(v_definition, v_before, '')) <> length(v_before) THEN
      RAISE EXCEPTION 'Unexpected rejected image settlement lock order';
    END IF;
    EXECUTE replace(v_definition, v_before, v_after);
  END IF;

  v_definition := pg_get_functiondef('public.recover_voice_quota_start(text,integer)'::regprocedure);
  v_before := v_voice_lock;
  v_after := v_voice_insert || v_voice_lock;
  IF strpos(v_definition, v_after) = 0 THEN
    IF length(v_definition) - length(replace(v_definition, v_before, '')) <> length(v_before) THEN
      RAISE EXCEPTION 'Unexpected voice recovery lock order';
    END IF;
    EXECUTE replace(v_definition, v_before, v_after);
  END IF;
END;
$quota_recovery_lock_order$;
