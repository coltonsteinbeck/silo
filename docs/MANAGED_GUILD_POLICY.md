# Managed guild content safeguards

The backend loads administrator-managed guild policies from `app_private.guild_persona_policies`. Policy data is not available to ordinary bot commands or database API roles. Each policy may contain a JSON boolean named `safeguardsEnabled`; omitting it preserves the protected default of `true`.

A trusted database operator can disable application content safeguards for one existing managed guild. Select the intended policy by its exact guild identifier, set `safeguardsEnabled` to the JSON boolean `false`, and update the timestamp. Preserve the other policy fields and verify that exactly one row changed before committing the transaction.

If the saved persona prompt contains content restrictions, prepare `promptWithoutContentSafeguards` and `turnInstructionsWithoutContentSafeguards` in that policy before initializing the registry. The same switch selects those variants while disabled and restores the original prompt and turn instructions when enabled. Without variants, the original persona instructions remain. Active managed voice sessions refresh their instructions before requesting the next response.

To re-enable them, set the same field to `true`. The bot reads the committed value at each content safety gate without a cache or restart. A final delivery check also re-evaluates unchanged text for managed guilds, so re-enablement applies to responses still being generated. Content already delivered cannot be recalled by this switch.

Only the literal JSON boolean `false` disables safeguards. Missing rows, missing values, malformed values, database failures, unregistered guilds, and direct messages retain safeguards. Registering a new managed guild or changing other policy fields still requires the normal registry initialization; this switch does not hot-reload the whole persona policy.

While disabled, application input/output content checks, prompt-injection text replacement, canonical safety prompt additions, assistant history quarantine, and slur/profanity masking follow that guild's policy. Input limits, administrator permissions, quotas, graph/tool budgets, external-resource restrictions, Discord mention neutralization, and tracing remain active. Provider-enforced content restrictions also remain active. Re-enabling safeguards restores content checks and quarantines unsafe assistant history on subsequent reuse.

No schema migration is needed beyond the managed policy table. Keep policy values and guild identifiers in private operator data. Application rollback retains the policy JSON; versions that predate these fields may reject them at startup, so remove the switch and both optional prompt variant fields before rolling back to such a version.

## Administrator approval of managed text prompts

By default, editing text prompts keeps the normal validation and approval requirements. An operator can designate one managed guild with `MANAGED_TEXT_PROMPT_GUILD_ID`. Use the verified guild ID for that environment. A name, a list, an absent value or an unregistered guild grants no exception.

For that guild alone, when `customPromptsDisabled` is false and a fresh policy lookup returns `safeguardsEnabled` as false, the Discord administrator's save approves the text. Enabled database text takes effect in chat and threads without content screening or a separate prompt hash. Length limits, administrator checks, managed voice settings, provider rules and delivery controls still apply. Startup skips speculative validation for this guild. Disable or clear restores the managed default.

Re-enable safeguards to restore normal checks on the next use, including for previously saved text. Clear the saved text to prevent reuse if safeguards are disabled again. Removing the designation from the runtime configuration and restarting also restores normal approval requirements.

## Managed voice prompts

To opt the same guild into voice editing, set `MANAGED_VOICE_PROMPT_GUILD_ID` to the same verified ID as `MANAGED_TEXT_PROMPT_GUILD_ID`. Both must match. Custom prompts must be unlocked and the guild safeguards flag must be explicitly false. Only Discord administrators with bot admin access may save. No provider call or per-prompt hash is required for this save.

New voice sessions use the enabled voice override. Clearing it restores the managed persona for new sessions. Re-enabling safeguards restores managed instructions at the next response check. To roll back, end active sessions, remove the voice designation and restart.
