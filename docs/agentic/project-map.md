# Project Map For Agents

## Workspace

- `packages/core`: shared config, provider/database/admin types, logger, and utilities.
- `packages/bot`: Discord bot runtime, commands, providers, security, telemetry, services, voice, and graph orchestration.
- `supabase/migrations`: ordered database schema changes.
- `scripts`: setup, migrations, and database refresh operations.
- `docs`: deployment, Discord features, database refresh, graph, and contribution docs.

## Runtime Flow

1. Production starts one gateway process per Discord application.
2. `packages/bot/src/index.ts` verifies the runtime and delegates startup, Discord events, and shutdown to `packages/bot/src/app.ts`.
3. Discord messages run through input safety, context assembly, optional graph orchestration, output safety, reply delivery, and persistence.
4. Slash commands remain command-owned but should share services with graph-owned natural-language tools where practical.

## Cleanup Priorities

- Keep runtime extraction behavior-preserving and test-backed.
- Keep provider capability definitions synchronized across core types, provider adapters, registry, and graph capability registry.
- Keep safety changes observable in Langfuse metadata and covered by regression fixtures.
