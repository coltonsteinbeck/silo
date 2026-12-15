# Discord features

## Conversation and search

Use `/help` for the commands and subcommands registered on this installation, including message actions. Mention Silo to start a conversation. When Silo describes a mentioned member, it prefers their server display name and falls back to their account username. Replies disable mention parsing. Date replies use the configured clock and timezone. An explicit recheck of a current fact uses fresh sources when available.

Use `/search` for an explicit web search when an administrator enables `AGENT_SEARCH_ENABLED` and configures `GOOGLE_SAFE_BROWSING_API_KEY` for citation checks. Silo links supporting sources and reports when it cannot verify a current answer. The conversation graph limits tool calls and applies output safety before delivery and history storage.

## Community memory

Community memory is available in public server text channels selected by an administrator. `/community-memory channel` requires Manage Server permission. When enabling a channel, automatic capture and manual saves are on by default. Set `automatic:false` for manual saves only, or disable the channel to clear its saved sources.

With Manage Server, run `/community-memory enroll-all` to enable automatic capture in all currently eligible public text channels in your server. Silo posts the notice in each newly enrolled channel first. Existing channel settings, including manual-only capture, are preserved. Run it again to enroll newly created channels or retry failures.

Members participate by default. Use `/community-memory consent enabled:false` to opt out of future capture and remove your saved community messages in that server. `enabled:true` resumes capture for future eligible messages. Community sources expire 30 days after posting. Capture excludes private channels, threads, age-restricted channels, attachments, and direct messages.

Silo needs Send Messages in the selected channel to post the retention period and opt-out command before enabling saves.

Use **Save to community memory** from a message's context menu. `/community-memory search` returns source links in a private reply. Mention Silo with `recall: <query>` for links from the current channel. Silo checks current source and channel permissions before returning links. Source edits and deletions affect search results.

### Rolling back community memory

Before rolling back to a version without expiry cleanup, disable each selected channel with `/community-memory channel enabled:false`. This deletes that channel's saved sources and preserves member opt-outs. Stop the bot and restore the previous application version. Leave the private tables and migration history in place for a future upgrade.

Discord deletion events are saved on the bot's private quota journal volume before checking PostgreSQL. The journal stores only guild, channel and message IDs, scoped to the application and database. It removes each entry once PostgreSQL accepts the work. Preserve the volume across gateway restarts and drain pending deletions before moving to another host or an older binary. A full or unavailable volume is logged as an error and simultaneous database loss can prevent recovery.

For a permanent uninstall, stop all writers and run the following in a transaction. This removes stored sources and member preferences. Keep the trigger and tables on an application-only rollback.

```sql
DROP TRIGGER purge_removed_guild_memory ON public.guild_registry;
DROP FUNCTION app_private.purge_removed_guild_memory();
DROP TABLE app_private.community_memory_sources, app_private.community_memory_channels, app_private.community_memory_consent;
```

To allow a fresh reinstall, remove the community memory creation, revision-redaction and guild-purge entries from the migration ledger in that same transaction.

## Image credits

`/draw` supports OpenAI GPT Image 2.5 Flare and Grok Imagine Image. The base Flare request costs one image credit. The base Grok request costs two. Flare high quality, Grok 2K resolution, and each supported reference image add one credit. The provider must support an option for it to apply.

Both the member allowance and the server allowance must cover the full request. A member with one daily credit can use the base Flare request. Grok requires a higher allowance. Silo explains the difference between a request that exceeds the full allowance and one that exceeds the remaining balance. An ambiguous provider failure follows the normal settlement policy.

## Radio and voice

Use `/radio` with a supported link for playback, or `/speak` to join a voice conversation. The bot needs Connect and Speak permissions. Radio and speech share a single voice connection owner per server. End playback with the radio controls or end speech with `/stopspeaking` before switching modes.

## Patch notes and administration

Configure a destination with `/admin patch-notes-setup` and verify it with `/admin patch-notes-status`. Both the administrator and Silo need View Channel, Send Messages, and Manage Webhooks in the destination. `/admin patch-notes-send` publishes a versioned card. An attempted version keeps its delivery record. Check the destination before manual recovery after an uncertain send.

Use `/admin quota-view`, `/admin quota-stats`, and `/admin quota-history` to inspect usage. `/admin quota-override` changes a member's limits when the caller has the required permissions.

## Validation

Run `bun run test:discord-regression` for the release harness. It exercises the gateway handlers, permission decisions, voice handoffs, recovery, database effects and audio encoding offline. Discord account permissions and playback on a listener’s device depend on the deployment. See the [regression guide](CONTRIBUTING.md) for setup.

Server memory requires administrator permission. Shortening the server retention period also shortens existing memories. Personal memory defaults to 30 days and can be saved for up to one year. Each user can store up to 100 active memories totaling 128 KiB, with up to 4 KiB per entry.
