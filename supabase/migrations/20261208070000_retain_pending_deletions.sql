-- Only completed markers expire. Pending cleanup survives longer outages.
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
    WHERE guild_id = guild AND channel_id = channel AND NOT (conversation_pending OR community_pending)
      AND deleted_at < clock_timestamp() - interval '24 hours';
END $$;
