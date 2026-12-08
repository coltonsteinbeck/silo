-- Store unfinished work with the existing private, 24-hour Discord deletion barrier.
ALTER TABLE app_private.conversation_message_deletions
  ADD COLUMN IF NOT EXISTS conversation_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS community_pending boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS conversation_deletions_pending
  ON app_private.conversation_message_deletions (guild_id, channel_id, message_id)
  WHERE conversation_pending OR community_pending;

CREATE OR REPLACE FUNCTION app_private.stage_discord_message_deletions(
  guild text, channel text, message_ids text[]
) RETURNS TABLE (message_id text) LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(guild), hashtext(channel));
  RETURN QUERY
    INSERT INTO app_private.conversation_message_deletions AS deletion
      (guild_id, channel_id, message_id, conversation_pending, community_pending)
    SELECT DISTINCT guild, channel, id, true, true
      FROM unnest(message_ids) AS ids(id) WHERE id IS NOT NULL
    ON CONFLICT ON CONSTRAINT conversation_message_deletions_pkey DO NOTHING
    RETURNING deletion.message_id;
END $$;

CREATE OR REPLACE FUNCTION app_private.forget_conversation_messages(
  guild text, channel text, message_ids text[]
) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(guild), hashtext(channel));
  INSERT INTO app_private.conversation_message_deletions (guild_id, channel_id, message_id)
    SELECT DISTINCT guild, channel, id FROM unnest(message_ids) AS ids(id) WHERE id IS NOT NULL
    ON CONFLICT (guild_id,channel_id,message_id) DO UPDATE SET conversation_pending = false;
  DELETE FROM public.conversation_messages
    WHERE guild_id = guild AND channel_id = channel AND (discord_message_id = ANY(message_ids)
      OR turn_id IN (SELECT turn_id FROM public.conversation_messages
        WHERE guild_id = guild AND channel_id = channel AND discord_message_id = ANY(message_ids)));
  UPDATE public.conversation_messages SET referenced_content = NULL
    WHERE guild_id = guild AND channel_id = channel AND reply_to_message_id = ANY(message_ids)
      AND referenced_content IS NOT NULL;
  DELETE FROM app_private.conversation_message_deletions
    WHERE guild_id = guild AND channel_id = channel AND deleted_at < clock_timestamp() - interval '24 hours';
END $$;

REVOKE ALL ON FUNCTION app_private.stage_discord_message_deletions(text,text,text[]) FROM PUBLIC;
DO $permissions$
DECLARE api_role name;
BEGIN
  FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role','authenticator') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION app_private.stage_discord_message_deletions(text,text,text[]) FROM %I', api_role);
  END LOOP;
END $permissions$;
