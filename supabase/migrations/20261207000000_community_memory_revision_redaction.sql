-- Keep an admitted source's author and revision when an edit removes its eligible text.
-- A null author still identifies a permanent Discord deletion.
ALTER TABLE app_private.community_memory_sources
  DROP CONSTRAINT IF EXISTS community_memory_sources_check,
  DROP CONSTRAINT IF EXISTS community_memory_deleted_source_has_no_body,
  ADD CONSTRAINT community_memory_deleted_source_has_no_body
    CHECK (author_id IS NOT NULL OR body IS NULL);

-- DOWN MIGRATION (after stopping capture):
-- UPDATE app_private.community_memory_sources SET author_id = NULL WHERE body IS NULL;
-- ALTER TABLE app_private.community_memory_sources
--   DROP CONSTRAINT community_memory_deleted_source_has_no_body,
--   ADD CONSTRAINT community_memory_sources_check CHECK ((author_id IS NULL) = (body IS NULL));
