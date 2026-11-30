# Quota recovery before application rollback

1. Stop incoming provider and voice work and shut down the current Silo binary cleanly. It attempts to persist or settle known pre-dispatch cancellations, confirmed rejections, and measured usage before closing PostgreSQL.
2. With Silo stopped, use read-only SQLite to check the journal files for the same application and singleton UUID. Check every queue in the provider journal (`image-rejections-*.sqlite`).

   ```sql
   SELECT 'rejections' AS queue, COUNT(*) AS pending FROM rejections
   UNION ALL
   SELECT 'measurements', COUNT(*) FROM measurements
   UNION ALL
   SELECT 'starts', COUNT(*) FROM starts
   UNION ALL
   SELECT 'authorized_starts', COUNT(*) FROM authorized_starts;
   ```

   Inspect `unresolved_authorized_starts` separately. Preserve those records for review of unknown outcomes. Leave periodic replay enabled on the compatible binary until `authorized_starts` is empty. Shutdown alone does not process that queue.

3. Also check the voice journal for the same application and singleton UUID. Inspect unresolved records separately and preserve them for review.

   ```sql
   SELECT 'pending' AS queue, COUNT(*) AS pending FROM pending
   UNION ALL
   SELECT 'voice_starts', COUNT(*) FROM voice_starts
   UNION ALL
   SELECT 'unsettled', COUNT(*) FROM unsettled
   UNION ALL
   SELECT 'unsettled_starts', COUNT(*) FROM unsettled_starts;
   ```

4. Switch to an older binary after the provider and voice replay queues are empty and after accounting for unsettled records. If PostgreSQL is unavailable or outcomes remain pending, keep the journal directory and SQLite WAL files. Restore PostgreSQL connectivity, then replay with the current binary while incoming work stays paused. Shut it down and recheck the queues before switching binaries.

Keep the schema and migration history in place during an application-only rollback. Preserve unknown provider attempts for evidence-based review. Keep the expiry guards during a schema rollback until every unmeasured attempt has a recorded resolution. SQL expiry and authorized journal replay settle a journaled attempt only when a measurement exists. Authorization can survive a crash immediately before dispatch.

Voice recovery releases a confirmed undispatched start and settles a reported measurement exactly. An authorized start without measured minutes stays reserved and queued, including after a process handoff. Review surviving measurement and provider receipts before manually settling an unresolved start.

## Recovering expired authorizations with no usage record

The current recovery policy supersedes the estimate fallback described in the historical header of `20261129164803_guard_journaled_provider_quota_attempts.sql`. Replay of a journaled authorization commits only reported usage.

An expired, authorized text, vision, video, or image reservation with no measurement remains `attempted` and counts against the quota for its original accounting day. After the authorization grace period, journal replay records images as `unverified_image` and text, vision, and video as `unverified_provider`. A late measurement still settles the exact amount. The operator release below covers confirmed abandoned voice and image attempts and text, vision, or video attempts authorized through `mark_journaled_provider_quota_attempted`. It preserves the audit record and releases the hold without recording an estimated charge.

To retire a confirmed abandoned attempt whose reservation still exists, first pause admission and stop every Silo process that can write either journal for that database and application. Preserve the journals with their WAL files. Verify the exact key, provider outcome, elapsed reservation deadline, and absence of a terminal measurement in both the journals and PostgreSQL. A DBA can then call `app_private.release_abandoned_quota_usage` with that key. The function records `confirmed_abandoned_unmeasured` for an eligible, expired reservation with no recorded actual amount. It returns `false` for ineligible keys, including legacy text, vision, and video attempts without journal authorization. If it returns `false`, preserve the reservation and journal records for operator review. If it returns `true`, read back the exact release and run compatible journal replay before resuming admission.

## Migration ledgers during a schema downgrade

Inspect the migration ledgers used by the deployment runner, including `public.schema_migrations`, `supabase_migrations.schema_migrations`, and `supabase_migrations.migrations` where present. In the same transaction as the downgrade, remove only the matching rows for the migrations being reversed. Match the full filename in a `filename` column, the numeric filename prefix in a `version` column, and the exact filename stem without `.sql` in a `name` column. Check for any of those exact key forms in each ledger's tracking columns. Check every available ledger since the runner treats a match in any ledger as applied. After committing, confirm that the runner lists the reversed migrations as pending. Application-only rollback keeps every ledger entry.

Keep `20261130125800_keep_quota_reservations_guild_scoped.sql` and its ledger entry through identity ACL and reconciler downgrades. For a reconciler downgrade, restore only the previous routine definition referenced by `20261130120000_preserve_quota_reservation_scope.sql`.

Both Silo migration runners execute the quota scope repair and voice grant capture in the same transaction as any reapplication of `20261129192000_allow_backend_quota_identity_read.sql`. With another migration client, set `silo.quota_acl_capture` locally to `voice-before` and run `20261130170600_record_voice_quota_acl_roles.sql` before applying the identity ACL. Apply the identity ACL and quota scope repair, set the local value to `voice-after`, and run the capture SQL again before committing the ACL ledger row. Verify the new receipts have names and that a backend can read the singleton identity and settle only its configured guilds.

The migration runners reject selective replay of older quota routines while a newer definition is tracked. Reconcile the ledger with the installed routine definitions before replaying older migrations. In a reviewed schema downgrade, drain the journals and restore the intended routine versions and ledger rows together.

The migration runners apply the legacy image-rejection rewrite, matching retry exception, and receipt visibility repair in one transaction when those migrations are pending. This preserves legacy idempotent retries if an upgrade stops immediately after the rewrite. With another runner, apply pending `20261129180106_validate_image_rejection_evidence.sql`, `20261129235900_confirm_quota_recovery.sql`, and `20261130145900_scope_quota_receipt_visibility.sql` in that order before committing their tracker rows. Add the explicit `(idempotency_key, reservation_created_at)` target list to the image rewrite receipt insert in the executed SQL if a restored table uses a different column order. Keep the earlier rejection-evidence guard in its own transaction. Capture grant additions around the receipt and retry steps before committing.

For a schema downgrade that removes `journaled_provider_start`, stop provider admission and account for every journal entry first. Drop `app_private.release_abandoned_quota_usage(text)` and `reconcile_expired_quota_reservation_page(integer, text, timestamptz, text)` before dropping the column. Restore a guild-first, pre-journal definition of `reconcile_expired_quota_reservations(integer)` and remove or restore the provider recovery functions and ACL grants that depend on the column. Reverse the affected ledger entries for `20261129164803_guard_journaled_provider_quota_attempts.sql`, `20261129235900_confirm_quota_recovery.sql`, `20261130120000_preserve_quota_reservation_scope.sql`, `20261130123000_grant_backend_provider_quota_recovery.sql`, `20261130125900_confirm_journaled_provider_release.sql`, `20261130170500_page_quota_expiry_reconciliation.sql`, and `20261130195500_resolve_abandoned_quota_without_estimates.sql` in the same transaction. Include companion provenance and receipt entries when reversing their migrations, following the procedures below.

For a downgrade of `20261127082110_recover_voice_quota_starts.sql`, include `20261130145800_preserve_quota_recovery_lock_order.sql`, `20261130185500_reconcile_only_measured_voice_quota.sql`, and the voice identity ACL in the reviewed downgrade. The lock-order migration also repairs image rejection. If image rejection remains installed, retain its repaired routine while downgrading voice. Clear the affected ledger entries together, including the measured-only migration in every active ledger. Reapply the start recovery, voice identity ACL and scope repair, guild-first lock order, and measured-only migration before resuming admission. In a disposable database, confirm that an unmeasured authorized start stays pending and a reported two-minute start settles for exactly two minutes.

To reverse only `20261130185500_reconcile_only_measured_voice_quota.sql`, pause voice admission and account for both voice journal tables. Extract the `v_source` body delimited by `$recover_voice_quota_start$` in `20261127082110_recover_voice_quota_starts.sql`. Use it in `CREATE OR REPLACE FUNCTION public.recover_voice_quota_start(p_key text, p_fallback integer) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public` so existing function grants survive. In the same transaction, execute the `$quota_recovery_lock_order$` block from `20261130145800_preserve_quota_recovery_lock_order.sql`. Verify the recovered definition acquires the guild/day lock before the reservation lock and that its fallback behavior matches the intended schema version. Clear only the measured-only migration's ledger rows before committing. An application-only rollback keeps measured-only recovery.

Keep the guild/day aggregate insert and row lock before reservation locks or user/day inserts when downgrading the recovery routines from `20261130145800_preserve_quota_recovery_lock_order.sql`. Keep that order in `mark_quota_usage_attempted` during an attempt-only downgrade of `20261130160100_lock_quota_guild_before_attempt.sql`. The historical definitions are safe to restore only after coordinating all affected routines and matching ledgers. For a partial ledger, keep the image settlement lock-order repair tracked and confirm that the runner rejects reapplying the earlier image recovery definition in isolation.

The receipt helper migration `20261129235900_confirm_quota_recovery.sql` can add direct `USAGE` grants on `app_private`. Both Silo runners compare the direct ACL before and after applying it and record the added grantor and grantee in `app_private.quota_schema_usage_acl_receipts`. With another runner, run `20261130190000_record_quota_acl_grantors.sql` with the local `silo.quota_acl_capture` value set to `schema-before` and `schema-after` around the helper migration in the same transaction. During a reviewed schema downgrade, confirm both role identities and revoke only the recorded grant as its original grantor after verifying it is no longer needed. Preserve equivalent grants from other grantors. For a legacy receipt with an unknown grantor, use its pre-migration ACL. Retain the grants for operator review if the original ACL is unavailable.

Provider-quota ACL receipts contain the original role OID and routine signature. Both Silo runners capture the role name for new provider receipts, and the forward image-rejection migration records it directly. After a logical restore, resolve the name and routine on the restored cluster and compare them with the receipt's OID and the direct ACL entry. On a rename or any identity mismatch, use the documented role history to approve the exact grantee before revoking a grant. Legacy receipts without a name require a pre-restore role inventory or equivalent deployment evidence. Preserve the receipts and stop the downgrade if the exact grantee or provenance cannot be confirmed.

When reversing `20261130123000_grant_backend_provider_quota_recovery.sql`, also clear the dependent `20261130160200_record_quota_acl_provenance.sql` entries in every active migration ledger. Preserve `app_private.quota_schema_usage_acl_receipts`. It tracks grants from a different migration. After reapplying both migrations, verify the routine grants and their recorded grantees.

For a provider-only ACL downgrade, revoke and remove receipts only for `public.mark_journaled_provider_quota_attempted(text)`, `public.recover_unstarted_provider_quota(text)`, and `public.recover_unstarted_image_quota(text)`. Preserve the separate `public.release_rejected_image_quota_usage(text, text, text, integer, text, text)` grants and receipts from `20261130160000_grant_backend_image_rejection_recovery.sql`. Keep the shared provider receipt table while any installed migration uses it.

Before dropping `public.recover_unstarted_image_quota(text)` during a downgrade of `20261129035103_recover_unstarted_image_quota.sql`, capture its direct `EXECUTE` grants and grant options by grantee, including grants provisioned outside the migration. Restore the prior provider wrapper before dropping the helper. On reapply, restore the verified direct grants and grant options on the recreated helper, and resolve any provider ACL receipts that still reference its old OID. Verify recovery through the wrapper as each configured backend role before admitting traffic. When reversing and reapplying the provider ACL migration as part of this procedure, follow the dependent-ledger steps above and restore separately provisioned grants explicitly.

Voice identity and recovery receipts in `app_private.voice_quota_acl_receipts` record the role name, original OID, and the exact privilege added. Use a pre-restore role inventory for legacy receipts without names. Retain the singleton UUID and independently provisioned grants.

Both runners record the direct grantor and grantee for voice and provider recovery grants in `app_private.voice_provider_quota_acl_grantors`. With another runner, apply `20261130221000_record_voice_provider_quota_grantors.sql` with `silo.quota_acl_capture` set locally to `voice-before` and `voice-after` around the voice identity migration and `provider-before` and `provider-after` around the provider recovery grant migration. For a downgrade, match the exact grantor, grantee, target, and privilege to the current direct ACL, then revoke as that grantor. Preserve equivalent privileges from other grantors. For legacy receipts without a recorded grantor, require deployment evidence that identifies it. Preserve the receipts and stop for operator review when a name, OID or direct ACL cannot be confirmed.

The separate image rejection `EXECUTE` grant uses `20261130231100_record_image_rejection_grantors.sql` with `image-before` and `image-after` around `20261130160000_grant_backend_image_rejection_recovery.sql`. With another runner, initialize the grantor ledger by applying `20261130221000_record_voice_provider_quota_grantors.sql` before the image capture. A downgrade of the image grant must preserve other provider receipts and independently granted access to that function.

Before revoking the voice identity table's `SELECT`, snapshot the matching grantor and grantee in `pg_attribute.attacl` using `aclexplode`, including each column and its grant-option flag. The table-level revoke also removes that grantor's corresponding column grants. Restore those column grants as the original grantor in the same transaction, preserving `WITH GRANT OPTION` where recorded. Compare the resulting column ACL with the snapshot before committing. Use the default restricted revoke so unresolved dependent grants stop the downgrade for review.

To reverse only `20261130170600_record_voice_quota_acl_roles.sql`, preserve the names alongside the receipt keys in secure operator storage before dropping `role_name` and clearing that migration's matching ledger entries. Retain the original receipt rows and installed grants. Restore the archived names by verified receipt key if the migration is reapplied.

Keep `20261130145900_scope_quota_receipt_visibility.sql` during application rollback. Both Silo migration runners record each direct column `SELECT` grant it adds in `app_private.image_receipt_acl_receipts`, with the names and original OIDs of both roles and the column name. With another runner, run the grantor capture SQL using `receipt-before` and `receipt-after` around the visibility migration in the same transaction. In a coordinated schema downgrade, verify both role identities and the current direct ACL, revoke only the addition as its recorded grantor, and verify that independently granted access remains. For earlier installations or receipts with unknown grantors, use a pre-migration ACL snapshot or leave the grants in place pending operator review.

For a release compatibility-only downgrade, edit the installed definition of `public.release_quota_usage(text, text)` to remove only the exception for receipts that match `legacy_provider_model_not_found`. Keep the guild/day lock before the user/day insert. Replacing that routine wholesale from `027_atomic_quota_reservations.sql` requires a coordinated downgrade of the settlement lock-order migration, with its routine definitions and matching ledger entries. Verify the retained ordering from `pg_get_functiondef` before admitting work.

When downgrading `20261130130000_lock_quota_guild_before_user.sql`, preserve guild/day-first ordering in both `commit_quota_usage` and `release_quota_usage` while any installed attempt, expiry, or recovery routine uses that order. Restore user/day-first definitions only in a coordinated schema downgrade that replaces every guild/day-first consumer and updates all affected ledger entries before work resumes.

The expiry sweep uses an in-memory cursor to move past a bounded window of locked or processed reservations. While advancing a cursor, the runtime reserves 10 of its 100 settlements per tick for a fresh scan from the oldest expiry. It restarts the main scan at the oldest expiry after reaching the end. A guild-only runtime passes its validated guild ID to both scans and the backlog query. The original one-argument sweep remains available during an application rollback.

When dropping the paged sweep, reverse `20261130170500_page_quota_expiry_reconciliation.sql`, `20261130220500_skip_locked_quota_reservations.sql`, and `20261130231000_bound_quota_expiry_sweeps.sql` together. Restore the original one-argument function definition from `20261130120000_preserve_quota_reservation_scope.sql`, retain the scoped RLS policies, and remove the guild expiry index added by the last migration. Update every affected ledger in the same transaction. When keeping both sweeps and reversing only the bounded-sweep migration, restore both preceding skip-locked definitions and remove only the last migration's ledger entries and index.

## Backend provisioning

The conversation alias key and quota journal namespace depend on the database's singleton identity. Use the same namespace after restoring the database when the existing journal must be replayed.

A guild-only runtime checks the configured guild against each reservation in PostgreSQL before replay. It advances past foreign or unreadable keys without changing their journal rows. Use an authorized runtime to replay rows that belong to another guild.

When provisioning a login after the identity migration, grant the following privileges to the login or an inherited backend role. Replace `quota_backend` with the configured database role.

```sql
GRANT SELECT ON TABLE public.voice_quota_database_identity TO quota_backend;
GRANT EXECUTE ON FUNCTION public.recover_voice_quota_start(text, integer) TO quota_backend;
GRANT EXECUTE ON FUNCTION public.mark_journaled_provider_quota_attempted(text) TO quota_backend;
GRANT EXECUTE ON FUNCTION public.recover_unstarted_provider_quota(text) TO quota_backend;
GRANT EXECUTE ON FUNCTION public.recover_unstarted_image_quota(text) TO quota_backend;
GRANT EXECUTE ON FUNCTION public.release_rejected_image_quota_usage(text, text, text, integer, text, text) TO quota_backend;
GRANT EXECUTE ON FUNCTION public.release_unconfirmed_quota_admission(text) TO quota_backend;
GRANT EXECUTE ON FUNCTION public.cancel_undispatched_quota_usage(text) TO quota_backend;
GRANT EXECUTE ON FUNCTION public.reconcile_expired_quota_reservation_page(integer, text, timestamptz, text) TO quota_backend;
GRANT USAGE ON SCHEMA app_private TO quota_backend;
GRANT EXECUTE ON FUNCTION app_private.has_legacy_image_release_receipt(text, timestamptz) TO quota_backend;
GRANT SELECT (idempotency_key, reservation_created_at)
  ON TABLE app_private.image_rejection_reason_rewrite_receipts TO quota_backend;
```

Provision the backend login's grants and row policies for the usage tables and quota routines. The quota identity and recovery grants leave the reservation scope defined by those policies. The migration removes only the two table-wide fallback policies. Custom policies and the existing service role policy continue to apply. A custom role that previously relied on a fallback needs an explicit reservation policy for its intended guild scope. Verify identity lookup, a reservation, and recovery using that login in a disposable database before using it to run Silo. If the identity migration reports public or API access, inspect the table and column grants and role memberships. Remove the unintended access through an operator-reviewed change before retrying.

Before narrowing a backend login's guild scope, drain the quota journals under the original login and check both journals. Unreadable reservations keep their measured voice entries, unconfirmed voice starts, and unconfirmed provider starts queued. Replay with a login that can see and settle the reservation.

## Archiving provider entries after a restore

Stop all Silo processes using the provider journal and preserve a consistent backup of the journal and its WAL. Have a database administrator verify the singleton identity and confirm that the exact reservation key is absent using a role that sees every reservation. A scoped backend's empty result cannot prove absence. Leave existing reservations queued and replay them under a login that can see and settle them.

In the provider journal for that database and application, bind the confirmed key to `:reservation_key` and run this transaction. It preserves the exact measured amount, rejection evidence, and original retry and authorization fields.

```sql
BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS archived_absent_provider_starts (
  kind TEXT NOT NULL CHECK (kind IN ('unstarted', 'authorized')),
  key TEXT NOT NULL,
  authorized_at INTEGER,
  retry_at INTEGER NOT NULL,
  recovering INTEGER,
  PRIMARY KEY (kind, key)
);

CREATE TABLE IF NOT EXISTS archived_absent_provider_measurements (
  key TEXT PRIMARY KEY,
  actual_amount INTEGER NOT NULL,
  retry_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO archived_absent_provider_measurements
SELECT key, actual_amount, retry_at FROM measurements WHERE key = :reservation_key;

DELETE FROM measurements
WHERE key = :reservation_key
  AND EXISTS (
    SELECT 1 FROM archived_absent_provider_measurements AS archived
    WHERE (archived.key, archived.actual_amount, archived.retry_at) =
          (measurements.key, measurements.actual_amount, measurements.retry_at)
  );

CREATE TABLE IF NOT EXISTS archived_absent_provider_rejections (
  key TEXT PRIMARY KEY,
  guild TEXT NOT NULL,
  user TEXT NOT NULL,
  status INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  retry_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO archived_absent_provider_rejections
SELECT key, guild, user, status, request_id, retry_at
FROM rejections WHERE key = :reservation_key;

DELETE FROM rejections
WHERE key = :reservation_key
  AND EXISTS (
    SELECT 1 FROM archived_absent_provider_rejections AS archived
    WHERE (archived.key, archived.guild, archived.user, archived.status, archived.request_id, archived.retry_at) =
          (rejections.key, rejections.guild, rejections.user, rejections.status, rejections.request_id, rejections.retry_at)
  );

INSERT OR IGNORE INTO archived_absent_provider_starts
SELECT 'unstarted', key, NULL, retry_at, recovering
FROM starts WHERE key = :reservation_key;

DELETE FROM starts
WHERE key = :reservation_key
  AND EXISTS (
    SELECT 1 FROM archived_absent_provider_starts AS archived
    WHERE archived.kind = 'unstarted' AND archived.key = starts.key
      AND archived.retry_at = starts.retry_at AND archived.recovering = starts.recovering
  );

INSERT OR IGNORE INTO archived_absent_provider_starts
SELECT 'authorized', key, authorized_at, retry_at, NULL
FROM authorized_starts WHERE key = :reservation_key;

DELETE FROM authorized_starts
WHERE key = :reservation_key
  AND EXISTS (
    SELECT 1 FROM archived_absent_provider_starts AS archived
    WHERE archived.kind = 'authorized' AND archived.key = authorized_starts.key
      AND archived.authorized_at = authorized_starts.authorized_at
      AND archived.retry_at = authorized_starts.retry_at
  );

COMMIT;
```

Verify that the confirmed key moved to the archive and that other keys remain untouched. If an archive row conflicts, retain the active entry until the operator reconciles the records.

## Archiving voice entries after a restore

Stop all Silo processes that share the journal. Have a database administrator verify the singleton identity and confirm the exact reservation key is absent using a role that can see all quota reservations. Back up the voice journal with its WAL before editing it. In the voice journal for that database and bot, bind the confirmed key as `:reservation_key` and run the following transaction.

```sql
BEGIN IMMEDIATE;

INSERT OR IGNORE INTO unsettled (reservation_key, minutes, reservation_status)
SELECT reservation_key, minutes, 'missing'
FROM pending WHERE reservation_key = :reservation_key;

DELETE FROM pending
WHERE reservation_key = :reservation_key
  AND EXISTS (
    SELECT 1 FROM unsettled AS archived
    WHERE archived.reservation_key = pending.reservation_key
      AND archived.minutes = pending.minutes
      AND archived.reservation_status = 'missing'
  );

INSERT OR IGNORE INTO unsettled_starts (reservation_key, fallback_minutes, reservation_status)
SELECT reservation_key, fallback_minutes, 'missing'
FROM voice_starts WHERE reservation_key = :reservation_key;

DELETE FROM voice_starts
WHERE reservation_key = :reservation_key
  AND EXISTS (
    SELECT 1 FROM unsettled_starts AS archived
    WHERE archived.reservation_key = voice_starts.reservation_key
      AND archived.fallback_minutes = voice_starts.fallback_minutes
      AND archived.reservation_status = 'missing'
  );

COMMIT;
```

The archive retains the original minutes or fallback estimate. If the active entry remains, check the existing archive for a conflict before proceeding with rollback.

Voice quota starts at authorized provider dispatch. An attempt rejected after dispatch can still consume the one-minute minimum. Failures before authorization release the reservation without a debit.
