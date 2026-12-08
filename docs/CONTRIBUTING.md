# Headless regression

See the [contributor guide](../CONTRIBUTING.md) for setup, testing,
and pull requests. Use the [security policy](../SECURITY.md) to report
a vulnerability privately.

## Local suite

Run `bun run test:regression` with the release-pinned Bun version. The suite
checks the application's real handlers with in-process Discord fixtures.
Startup checks the guild command payload in both search configurations, and
behavior tests cover permissions, replay, delivery, and provider failures.
Run `bun run test:discord-regression` to reproduce the release gate. It runs
the headless suite, migrates a disposable local PostgreSQL database, tests
persistence and recovery, and encodes and decodes a generated radio sample.
Use the pinned Bun version, a local Docker engine and the PostgreSQL client.
The runner removes its container on exit. Leave database and Docker host
overrides unset. Ordinary PRs pass `--pr` to omit the longer pool recovery
scenario. Discord credentials and provider keys are unnecessary.

Add a named behavioral suite to the command inventory check for every new
command. Add a fixture at the shared application entry point for new
message, interaction, scheduled, or voice behavior. Check the intended
effect and the relevant denial, replay, or failure. Capture external
provider checks separately from simulated replies.

For provider-backed changes, retain the real SDK and intercept its transport
with versioned synthetic responses. Review the serialized request and the
resulting user-visible and persisted behavior. Include the new scenario or
the reason existing coverage applies in the PR's validation section.

For an application rollback, keep the conversation deletion barrier installed.
To reverse its schema using the repository migration ledger, stop and drain
new work, let pending conversation and community deletions finish, stop all writers, retain a database backup, then execute the following transaction
in `psql` with `ON_ERROR_STOP` enabled against the intended database. This
removes deletion markers. Reapply pending migrations before starting any writer
that depends on the barrier.

```sql
BEGIN;
DROP FUNCTION IF EXISTS app_private.stage_discord_message_deletions(text,text,text[]);
DROP FUNCTION app_private.conversation_write_allowed(text,text,text[],timestamptz);
DROP FUNCTION app_private.forget_conversation_messages(text,text,text[]);
DROP TABLE app_private.conversation_message_deletions;
DELETE FROM public.schema_migrations WHERE filename IN
  ('20261207021500_conversation_deletion_barrier.sql','20261208023000_reconcile_discord_message_deletions.sql',
   '20261208070000_retain_pending_deletions.sql');
COMMIT;
```
