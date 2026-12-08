-- The existing guild purge removes the registry row after deleting public guild data.
CREATE OR REPLACE FUNCTION app_private.purge_removed_guild_memory() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  -- Sources are removed by the channel foreign key.
  DELETE FROM app_private.community_memory_channels WHERE guild_id = OLD.guild_id;
  DELETE FROM app_private.community_memory_consent WHERE guild_id = OLD.guild_id;
  RETURN OLD;
END
$$;
REVOKE ALL ON FUNCTION app_private.purge_removed_guild_memory() FROM PUBLIC;
CREATE OR REPLACE TRIGGER purge_removed_guild_memory AFTER DELETE ON public.guild_registry
FOR EACH ROW EXECUTE FUNCTION app_private.purge_removed_guild_memory();

-- DOWN: DROP TRIGGER purge_removed_guild_memory ON public.guild_registry;
-- DROP FUNCTION app_private.purge_removed_guild_memory();
-- Deleted guild data is not restored by schema rollback.
