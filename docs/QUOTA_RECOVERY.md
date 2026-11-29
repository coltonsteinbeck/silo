# Quota recovery before application rollback

1. Stop incoming provider work and shut down the current Silo binary cleanly. It attempts to drain confirmed rejections and measured usage before closing PostgreSQL.
2. With Silo stopped, check the provider journal for the same application and singleton UUID. Open the existing `image-rejections-*.sqlite` file in the configured quota journal directory read-only and check both queues.

   ```sql
   SELECT 'rejections' AS queue, COUNT(*) AS pending FROM rejections
   UNION ALL
   SELECT 'measurements', COUNT(*) FROM measurements;
   ```

3. Switch to an older binary only after both confirmed queues are empty and the shutdown drain reported success. If PostgreSQL is unavailable or outcomes remain pending, keep the journal directory intact, including SQLite WAL files. Bring PostgreSQL back, then use the current binary with the same application and singleton UUID to replay the records while incoming provider work stays paused. Shut it down and recheck the queues before switching binaries.

Keep the schema and migration history in place during an application-only rollback. Unknown image dispatches have no confirmed rejection or measurement. They are retained for evidence-based review. An expired authorized text, video, or vision dispatch can settle against its original quota reservation when billing cannot be determined.

The quota journal namespace depends on the database's singleton identity. When provisioning an additional quota backend login, grant that login `SELECT` on `public.voice_quota_database_identity` and `EXECUTE` on `public.recover_voice_quota_start(text, integer)` alongside its existing quota permissions. Use the same namespace after restoring the database when the existing journal must be replayed.
