# Silo - Multi-Provider Discord AI Bot

Self-hosted Discord bot framework with customizable AI providers, advanced memory, realtime voice, and extensible architecture. Supports both self-hosted and hosted/SaaS deployment modes.

User-supplied images and generated media require a healthy local classifier. See [local media safety](docs/LOCAL_MEDIA_SAFETY.md) for configuration and validation.

## Quick Start

For a contributor setup with no Discord token, provider keys, or hosted database:

```bash
bash scripts/install-locked.sh
bun --no-env-file test
bun run type-check
bun run build
```

Use the pinned Bun version in `.bun-version`. For schema work, start the
loopback-only database and apply the migrations:

```bash
docker compose up -d --wait postgres
MIGRATE_ENV_FILE=.env.example bun run migrate:local
```

The example environment selects the disposable development database. See
[Contributing](CONTRIBUTING.md) for development and review checks.

### Prerequisites

- Bun 1.4.5 (the validated release runtime)
- PostgreSQL with the pgvector extension (included in the Docker database)
- Discord Bot Token

### Local Setup with Docker

#### Docker on WSL (Windows)

If you're running Silo inside WSL, the easiest setup is to use **Docker Desktop on Windows** and enable WSL integration:

1. Install Docker Desktop
2. Settings → General: enable **Use the WSL 2 based engine**
3. Settings → Resources → WSL Integration: enable integration for your distro (e.g. Ubuntu)
4. Restart your WSL terminal

Sanity checks inside WSL:

```bash
docker version
docker compose version
```

If Docker isn't available in WSL yet, you can still install deps and create `.env` by skipping the local DB startup:

```bash
SKIP_DB=1 bun run setup
```

#### IPv6 / Supabase on WSL

Supabase database hosts are **IPv6-only**. WSL's default NAT networking doesn't route IPv6, so connections will fail with `ECONNREFUSED`. Fix this by enabling **mirrored networking** (WSL 2.x):

Create or edit `C:\Users\<you>\.wslconfig`:

```ini
[wsl2]
networkingMode=mirrored
```

Then restart WSL from PowerShell:

```powershell
wsl --shutdown
```

Re-open your WSL terminal — IPv6 traffic now passes through your Windows host's network stack.

```bash
git clone <your-repo>
cd silo
bun run setup  # Installs deps, starts Docker, runs migrations
```

### Setup with Supabase (or any Postgres)

Remote migration and refresh clients verify the database hostname and certificate chain. Set `PGSSLROOTCERT` to the trusted CA bundle for your database. Supply connection URLs through the target environment variables.

The bot holds one PostgreSQL session advisory lock per Discord application before migrations or login. Use a direct connection or session-mode pooler; transaction-mode pooling cannot preserve the runtime lease. Every instance of the same application must use the same database. The lease uses one dedicated connection in addition to the application pool, checks ownership every five seconds, and terminates the process on connection loss, a failed ownership check, or an expired ten-second heartbeat window. `/health` includes `leader.held` and requires it for healthy status. Stop the previous instance before starting its replacement.

Build with `bun run build` before using the PM2 example, which runs `packages/bot/dist/index.js`.
This release requires the exact Bun version in `.bun-version` for local, container, and PM2 startup. The bot checks the runtime before connecting to Discord or the database; verify which `bun` the supervisor resolves before restarting it. The application pool retains idle connections for two minutes to reuse the 60-second health heartbeat, and retires them after at most one hour. The runtime leader lease keeps its separate database session.

### Verify PostgreSQL from a clean checkout

The full release command `bun run test:discord-regression` runs the offline tests, PostgreSQL verifier and offline radio check. Its last stdout line is the verified database receipt for the original clean HEAD. The shorter `--pr` mode does not qualify a release.

The pinned suite requires 86 passing cases in four files. When changing database tests, review the exact names and update the manifest in `scripts/verify-postgres.mjs`. Hash the JSON array of sorted suite-path-plus-title strings with SHA-256, including each path's trailing colon and excluding timings. Update consumers together.

Run `node scripts/verify-postgres.mjs` from a clean Git checkout with Node, Bun 1.4.5, Git, tar, Bash, psql and local Docker. Unset database and Docker connection overrides first. The command installs locked dependencies in a temporary archive, runs the full disposable pgvector migration and regression suite, and verifies container removal. Allow access to dependency and image downloads on a cold machine.

Read the single JSON line on stdout. Require exit zero, matching `head` and `tree`, successful bootstrap and teardown, and zero failures or skips. Counts can be null when the suite did not finish. Keep receipt files outside the checkout.

On macOS, `node scripts/tls-memory-repro.mjs /absolute/path/to/bun` runs a synthetic, loopback-only 3,000-connection TLS RSS check. It requires the pinned Bun version, OpenSSL, and `ps`; it does not connect to Discord or a database. This local regression does not replace the post-deployment memory observation.

```bash
git clone <your-repo>
cd silo
bash scripts/install-locked.sh

# Get your Postgres connection string from Supabase
export DATABASE_URL='postgresql://postgres:[password]@db.[project].supabase.co:5432/postgres'

# Run migration status (remote target)
bash scripts/migrate.sh --target remote --status

# Apply only pending migrations (remote target)
bash scripts/migrate.sh --target remote

```

Edit `.env` with your credentials:

```bash
DISCORD_TOKEN=your_bot_token
DISCORD_CLIENT_ID=your_client_id
DATABASE_URL=postgresql://...  # Your Postgres connection string
OPENAI_API_KEY=your_openai_key  # For text, images, and voice
# or
XAI_API_KEY=your_xai_key  # For text, images, and video
```

### Run

```bash
# Development
bun run dev:bot

# Production
bun run start:prod
```

### Deployment Modes & Environments

- `DEPLOYMENT_MODE=production` (hosted) uses `HOSTED_DB_IDENTIFIER` + `SUPABASE_PW` to build `DATABASE_URL`.
- `DEPLOYMENT_MODE=development` uses `DEV_DB_IDENTIFIER` + `SUPABASE_DEV_PW` (Supabase branch-friendly).
- `DEPLOYMENT_MODE=self-hosted` or explicit `DATABASE_URL` keeps full manual control.

Supabase branch examples:

```bash
DEPLOYMENT_MODE=development
DEV_DB_IDENTIFIER=dev-xxxxx.supabase.co
SUPABASE_DEV_PW=your-dev-postgres-password

# For prod/hosted
DEPLOYMENT_MODE=production
HOSTED_DB_IDENTIFIER=prod-xxxxx.supabase.co
SUPABASE_PW=your-prod-postgres-password
```

### Langfuse Observability

Langfuse tracing is optional, but recommended if you want request-level visibility into model routing, prompt lineage, guardrails, and generation behavior.

Example self-hosted/dev settings:

```bash
APP_NAME=silo
APP_ENV=development
HOST_NAME=hostname
PROMPT_VERSION=silo-dev-v1

LANGFUSE_ENABLED=true
LANGFUSE_BASE_URL=https://langfuse.example.com
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_RELEASE=silo-dev-local
LANGFUSE_USER_HASH_SALT=replace-with-stable-random-value
```

Notes:

- `PROMPT_VERSION` identifies the deployed prompt/version family. It is separate from the runtime prompt hash used for effective prompt lineage.
- Discord user IDs are hashed before they are sent to Langfuse. Set `LANGFUSE_USER_HASH_SALT` to a stable random value per deployment.
- The app uses `LANGFUSE_BASE_URL`. If you use the Langfuse CLI separately, you may also want `LANGFUSE_HOST` set to the same value.
- When the bounded agent graph is enabled, the same Langfuse wrapper records graph node spans, safety guardrails, model generations, tool budgets, and graph outcomes. No separate Langfuse callback stack is required.

### Verify Langfuse coverage offline

Run `bun --no-env-file test packages/bot/src/__tests__/agent/langfuse-graph.e2e.test.ts packages/bot/src/__tests__/telemetry/langfuse-usage.test.ts`. The fake exporter needs no account or credentials. Match each generation’s reported model and the `input` and `output` token units. The fixture uses illustrative rates of $1 and $4 per million tokens. For 1,000 input and 500 output tokens, `fixture-priced` costs $0.003. The same usage with `fixture-free` costs $0 because both rates are explicitly zero. The unmatched retry has unknown cost. Missing or incomplete counters leave usage unknown.

Count each attempt once. The provider’s `total`, cached input and reasoning details overlap the other counters. Never add them again. Pricing coverage has no effect on reply admission or quotas.

Delivery and persistence outcomes appear separately under the message trace. Set `LANGFUSE_DELIVERY_SCORES` to `true` with tracing enabled to score confirmed sends and definitive rejections. Cancellations, preflight denials and uncertain delivery remain unscored.

### Bounded Agent Graph

Discord message responses run through the bounded LangGraph orchestration layer by default. Keep the off/shadow switches available only for emergency rollback and debugging.

```bash
AGENT_GRAPH_ENABLED=true
AGENT_GRAPH_MODE=on
AGENT_GRAPH_RECURSION_LIMIT=16
AGENT_GRAPH_MAX_TOOL_ROUNDS=1
AGENT_GRAPH_MAX_TOOL_CALLS=3
AGENT_GRAPH_MAX_WEB_SEARCHES=2
AGENT_GRAPH_MAX_PAGES_FETCHED=3
AGENT_GRAPH_MAX_IMAGE_GENERATIONS=1
AGENT_GRAPH_MAX_VIDEO_GENERATIONS=1
AGENT_SEARCH_ENABLED=false
AGENT_MEDIA_NL_ENABLED=false
AGENT_SEARCH_FALLBACK_PROVIDER=disabled
```

Text workloads can use explicit provider/model roles through `TEXT_MODEL_ROLES`, a JSON object with `routine`, `analysis`, `complex`, `summary`, and `extraction` entries. Each entry contains `provider` (`openai` or `xai`), `model`, and optional `effort` and `maxTokens` (1–16000). Optional `persona` and `fallback` entries use the same shape. Actual model IDs must be supported by the selected provider. Missing configured providers fail at startup. Without this setting, existing provider model settings remain supported.

Conversation selects a workload automatically; summaries and thread names use the summary role. Ordinary managed-persona conversation retains its configured persona route unless a persona role is supplied. Explicitly complex work uses the complex role. Routine and analytical requests may make one availability fallback to the configured alternate provider; managed-persona requests use the routine route as that alternate. Refusals and invalid requests never trigger provider hopping, and complex work is never downgraded. All attempts share a deadline and disable SDK retries. Ambiguous media requests ask for clarification without a model classification call.

Graph v2 is acyclic: ingress -> input safety -> context -> deterministic tool planning -> bounded tool execution -> model generation/synthesis -> output safety -> persistence. It does not run autonomous ReAct loops. Provider support continues to come from the existing registry, so configured OpenAI and xAI text models use the same provider implementations as the non-graph path. Web search requires the explicit `/search query` command and `AGENT_SEARCH_ENABLED=true`. It uses a configured OpenAI or xAI provider independently of graph mode; `AGENT_SEARCH_FALLBACK_PROVIDER` allows one fallback for availability failures or missing evidence. Ordinary conversation and graph tool requests never initiate search. Explicit natural-language image/video generation is available when `AGENT_MEDIA_NL_ENABLED=true`. Unsupported tools return deterministic tool results instead of breaking the turn.

Assistant output uses a stricter `assistant_output` guardrail profile than normal chat input. This lets current user turns remain passable while generated unsafe personas, explicit sexual continuations, sexualized violence, hate, harassment, and similar bad assistant answers are blocked before Discord delivery and persistence.

For rollout and trace details, see [docs/AGENT_GRAPH.md](docs/AGENT_GRAPH.md).

### Docker Deployment

For the standalone Docker command below, set `SILO_VOICE_QUOTA_DIRECTORY` in
`.env` to `/var/lib/voice-quota/journal` so the journal uses the mounted volume.
Set `DATABASE_URL` to your PostgreSQL server. The bot defaults to certificate-verified
TLS for remote hosts. Unix sockets and OS-reported loopback addresses allow
plaintext by default. A name mapped exclusively to loopback in the system hosts
file is pinned to its numeric address for plaintext connections.
`DB_SSL=true` requires verified TLS for local connections too. The supplied Compose
configuration explicitly uses `sslmode=disable` for its private database connection.

```bash
# Build a release image from a clean, committed checkout
bash scripts/build-release-image.sh silo-bot:latest

# Run with environment variables
docker run -d \
  --name silo \
  --env-file .env \
  --mount type=volume,source=silo_voice_quota,target=/var/lib/voice-quota \
  --restart unless-stopped \
  silo-bot:latest
```

For bundled PostgreSQL, set `POSTGRES_PASSWORD` in `.env` before the first start.
Keep the existing password when reusing a volume. The bot connects to the bundled
database without TLS over the Compose network, and Compose keeps the database port internal.

```bash
docker compose -f docker-compose.prod.yml up -d
```

### Data Refresh Workflow (Prod -> Local -> Dev Branch)

Use a two-lane workflow to avoid accidental writes and reduce schema drift:

1. Refresh local Supabase first (Docker + local `DATABASE_URL`).
2. Run app and smoke tests locally.
3. Refresh persistent dev branch only after local validation passes.

Persistent branch refresh script:

```bash
bun run db:refresh:branch
```

Required environment variables for branch refresh:

- `HOSTED_DB_IDENTIFIER`
- `SUPABASE_PW`
- `DEV_DB_IDENTIFIER`
- `SUPABASE_DEV_PW`

Safety controls:

- The branch script requires `CONFIRM_REMOTE_RESTORE=true`.
- The script fails if source and target hosts match.
- The script fails if the branch target resolves to localhost.
- The script can back up the target branch before restore and checks migration compatibility by default.

### Migration Workflow (Schema Promotion)

Use one migration-aware command with explicit targets.

For this repo's standard branch workflow, run schema migrations on the persistent dev branch (no data refresh):

```bash
bun run migrate:dev
```

Do not use refresh scripts for schema changes. Use refresh scripts only for data movement.

Primary command:

```bash
bash scripts/migrate.sh --target <local|dev|prod|remote>
```

Helpful modes:

```bash
# Show pending/applied without changing schema
bash scripts/migrate.sh --target local --status

# Preview pending only
bash scripts/migrate.sh --target dev --dry-run

# Show pending/applied on persistent dev branch
bash scripts/migrate.sh --target dev --status

# Apply to prod (requires explicit confirmation)
bash scripts/migrate.sh --target prod --confirm-prod
```

Promotion order:

1. Apply locally first.
2. Apply to persistent dev branch.
3. Apply to production last.

Migration safety rules:

- Treat already-applied migration files as immutable.
- If a migration already ran in dev/prod, add a new corrective migration instead of editing old files.
- Keep data refresh scripts (`clone-prod-to-local.sh`, `refresh-prod-to-branch.sh`) for data movement only; use `migrate.sh` for schema progression.

## Getting Discord Bot Token

1. Go to https://discord.com/developers/applications
2. Click "New Application"
3. Go to "Bot" tab -> "Reset Token" -> Copy token
4. Enable "Message Content Intent" under Privileged Gateway Intents
5. Go to OAuth2 -> URL Generator:
   - Scopes: `bot`, `applications.commands`
   - Bot Permissions: Read Message History, Send Messages, Embed Links, Attach Files, Connect, Speak
6. Copy URL and invite bot to your server

## Features

### Core Capabilities

- **Multi-Provider AI**: OpenAI and xAI
- **Conversational AI**: @mention bot for natural conversations with context
- **Mention Safety**: Bot-generated text neutralizes `@everyone` and `@here`, and generated Discord replies disable mention parsing
- **Realtime Voice**: Talk to Silo in voice channels with multiple voice options (alloy, ash, ballad, coral, echo, sage, shimmer, verse)
- **Advanced Memory**: User and server memory systems with search
- **Image Generation**: gpt-image-2.5-flare with low/medium/high quality options
- **Database Flexibility**: Works with any PostgreSQL (Supabase, Railway, local, etc.)
- **Multiple servers**: Run one gateway process per Discord application. A single process serves multiple servers under one database lease.
- **Role-Based Permissions**: Admin, moderator, trusted, member, restricted tiers
- **Daily Quotas**: Per-user and per-guild usage limits with automatic daily reset
- **Audit Logging**: Track all admin actions and moderation events
- **Analytics**: Command usage, AI costs, response times, user feedback
- **Safety Guardrails**: Immutable system safety layer, prompt-hash allowlisting option, input moderation, and output moderation fail-closed mode
- **Outage-Only Health Alerts**: `/health` and Healthchecks.io heartbeats stay active, while Discord health alerts post only for sustained outage, shutdown, and recovery after an alerted outage
- **Bounded Agent Graph**: Optional LangGraph message path with fixed nodes, one tool round, explicit budgets, and Langfuse graph metadata

### Commands

Use `/help` in Discord for the registered commands, their subcommands, and message actions. Mention Silo to chat, or use `/search` when web search is configured. [Discord features](docs/DISCORD_FEATURES.md)

#### Memory Management

- `/memory-view [type]` - View stored memories
- `/user-memory-set` and `/server-memory-set` - Store personal or server memories
- `/community-memory enroll-all` - With Manage Server, enroll eligible public text channels in this server
- `/community-memory channel|search|consent` - Select an individual channel, privately search, or opt out and remove your saved messages
- **Save to community memory** - Save an eligible message from its Apps menu
- `/memory-clear [id|type]` - Clear memories
- Optional `scope` on memory commands: `user` (default) or `server`

Memory scope rules:

- `scope: user` (default) stores/reads **user memory**.
- `scope: server` stores/reads **guild shared memory** and requires moderator/admin access.

#### Media Generation

- `/draw` - Generate or edit an image
- `/video` - Generate video

#### Voice

- `/speak [voice] [channel]` - Start a voice conversation with Silo
  - Voice options: alloy, ash, ballad, coral, echo, sage, shimmer, verse
  - Channel: optionally specify which voice channel to join
- `/stopspeaking` - End your voice session
- `/radio <link> <channel>` - Play a YouTube video, playlist, Short, embed, livestream, or an individual Spotify track
  - Radio and realtime voice chat are mutually exclusive within a server
  - Spotify albums and playlists are rejected; use an individual track or YouTube playlist
  - Player controls include Pause/Resume, Skip, Stop, Queue, Repeat, and Previous

#### Collaboration

- `/thread [name]` - Create conversation threads; eligible requester context can supply an AI-generated name when no name is given.
- `/digest [period] [include_stats]` - Private server activity summaries (1h, 12h, daily, weekly), limited to channels the requester can read. Generated summaries and thread names require text quota and output safety approval.

#### Feedback

- `/feedback <type>` - Submit bug reports, feature requests, or general feedback

#### Admin & Moderation

- `/admin` - View server statistics and configuration dashboard
- `/config auto-thread|retention|rate-limit|view` - Configure server settings
- `/mod warn|timeout|purge|history` - Moderation tools
- `/analytics [period]` - View command usage, costs, and feedback stats

### User Feedback

React to bot messages with:

- Thumbs up: Positive feedback
- Thumbs down: Negative feedback
- Recycle: Regenerate response (planned)
- Floppy disk: Save to knowledge base (planned)
- Trash: Delete message (original requester or moderators)

### Daily Quotas

Daily usage resets at midnight Eastern time. A server-specific entry in
`role_tier_quotas` takes precedence over the global default for that role.
To share the full daily pool, set each enabled resource's role allowance to
the matching daily limit in `guild_quotas`. Keep disabled resources at zero.
The shared budget still applies to all members together, including pending
reservations. Keep `quota_exempt` off because it bypasses the shared budget.

These settings are keyed by guild. Check database isolation before changing
them if multiple applications serve the same guild. Save prior overrides for
rollback and review the role allowances when the shared budget changes.

| Feature       | Member | Trusted | Moderator | Admin |
| ------------- | ------ | ------- | --------- | ----- |
| Text tokens   | 7k     | 13k     | 20k       | 50k   |
| Vision tokens | 1.5k   | 4k      | 5k        | 10k   |
| Images        | 1      | 2       | 3         | 5     |
| Voice minutes | 0      | 5       | 10        | 15    |

### AI Models

- **Text**: gpt-5-mini ($0.25/1M input, $2.00/1M output)
- **Images**: gpt-image-2.5-flare (low/medium/high quality)
- **Voice**: gpt-4o-mini-realtime-preview (~$0.34/5min session)

### Planned Features

- Custom user commands (with security sandbox)
- Enhanced memory: stats, updates, server-wide memories
- RAG memory with vector search
- Channel-specific behavior modes
- Ephemeral response options

See `IMPLEMENTATION_PLAN.md` and `DISCORD_FEATURES.md` for detailed roadmap.

## Project Structure

```
silo/
├── packages/
│   ├── core/          # Shared config, types, utilities
│   └── bot/           # Discord bot implementation
├── supabase/
│   └── migrations/    # SQL migrations
├── scripts/           # Setup and deployment scripts
└── docker-compose.yml # Local infrastructure
```

## Configuration

All configuration in `.env`:

- Discord credentials
- AI provider API keys
- Database connection
- Feature flags
- Rate limits

Voice sessions save measured minutes in a private, local settlement journal before
writing to PostgreSQL. Keep its directory on persistent storage across process
and container restarts. The default is `.local/state/silo/voice-quota` inside
the bot account's home directory.
To override it, set `SILO_VOICE_QUOTA_DIRECTORY` to an absolute path outside the
checkout. The bot account creates the directory or uses an existing directory it
owns with mode `0700`. Use separate directories for separate deployments.
The journal follows the same PostgreSQL database across connection endpoint or
credential changes. Preserve its database UUID when moving that database and
use fresh journal storage for independent clones.

On startup and during operation, the bot retries pending measurements and removes
them after PostgreSQL confirms the exact charge. The journal stores reservation
keys and minutes. Keep its SQLite files together and out of public artifacts.
If journal storage temporarily fails, the running bot retries the measurement
and can save it directly to PostgreSQL. If the bot stops before either store
accepts the measurement, the reservation holds capacity for its original quota
day and remains available for operator review. PostgreSQL waits for a
measurement before charging voice usage.

Image generation checks the local quota journal before sending a paid request.
The journal keeps confirmed image usage and confirmed model rejections until
PostgreSQL accepts the charge or releases the reservation.

## Commands

- `bun run dev` - Start in development mode
- `bun run build` - Build for production
- `bun run runtime:prepare` - Install and verify the pinned yt-dlp radio runtime
- `bun run radio:verify-runtime` - Verify the packaged yt-dlp version and checksum
- `bun run radio:validate` - Prove the pinned public fixture produces a Discord audio packet
- `bun run radio:validate --offline` - Exercise the real audio encoder with generated PCM without a public-media request; CI uses this mode after verifying the pinned yt-dlp artifact
- `bun run migrate` - Apply pending migrations to default target (local)
- `bun run migrate:status` - Show applied/pending migrations without changes
- `bun run migrate:dry-run` - Preview pending migrations without applying
- `bun run migrate:local` - Apply pending migrations to local DB
- `bun run migrate:dev` - Apply pending migrations to persistent dev branch DB
- `bun run migrate:prod` - Apply pending migrations to prod DB (guarded)
- `bun run type-check` - Check TypeScript types

## License

Silo's source is available under the [MIT License](LICENSE). Dependencies and
external media tools have their own licenses. Keep their notices with any
redistributed build or container.
