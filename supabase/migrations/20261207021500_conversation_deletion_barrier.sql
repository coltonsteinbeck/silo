-- Only identifiers are retained while a Discord request can still finish writing a turn.
CREATE TABLE IF NOT EXISTS app_private.conversation_message_deletions (
  guild_id text NOT NULL,
  channel_id text NOT NULL,
  message_id text NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (guild_id, channel_id, message_id)
);
CREATE INDEX IF NOT EXISTS conversation_deletions_age ON app_private.conversation_message_deletions (deleted_at);
ALTER TABLE app_private.conversation_message_deletions ENABLE ROW LEVEL SECURITY;

-- Both routines use separate statements after acquiring the lock so READ COMMITTED
-- observes the transaction that just released it. The caller holds it through COMMIT.
CREATE OR REPLACE FUNCTION app_private.conversation_write_allowed(
  guild text, channel text, message_ids text[], source_created_at timestamptz
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(guild), hashtext(channel));
  -- Allow five minutes of clock skew without outliving the 24-hour deletion window.
  RETURN source_created_at BETWEEN clock_timestamp() - interval '23 hours' AND clock_timestamp() + interval '5 minutes'
    AND NOT EXISTS (SELECT FROM app_private.conversation_message_deletions
      WHERE guild_id = guild AND channel_id = channel AND message_id = ANY (message_ids));
END $$;

CREATE OR REPLACE FUNCTION app_private.forget_conversation_messages(
  guild text, channel text, message_ids text[]
) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(guild), hashtext(channel));
  INSERT INTO app_private.conversation_message_deletions (guild_id, channel_id, message_id)
    SELECT DISTINCT guild, channel, id FROM unnest(message_ids) AS ids(id) WHERE id IS NOT NULL
    ON CONFLICT (guild_id,channel_id,message_id) DO UPDATE SET deleted_at = EXCLUDED.deleted_at;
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

REVOKE ALL ON app_private.conversation_message_deletions FROM PUBLIC;
REVOKE ALL ON FUNCTION app_private.conversation_write_allowed(text,text,text[],timestamptz),
  app_private.forget_conversation_messages(text,text,text[]) FROM PUBLIC;
DO $permissions$
DECLARE api_role name;
BEGIN
  FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role','authenticator') LOOP
    EXECUTE format('REVOKE ALL ON app_private.conversation_message_deletions FROM %I', api_role);
    EXECUTE format('REVOKE ALL ON FUNCTION app_private.conversation_write_allowed(text,text,text[],timestamptz), app_private.forget_conversation_messages(text,text,text[]) FROM %I', api_role);
  END LOOP;
END $permissions$;
