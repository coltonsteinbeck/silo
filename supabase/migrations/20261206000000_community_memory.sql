CREATE TABLE IF NOT EXISTS app_private.community_memory_channels (
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  automatic BOOLEAN NOT NULL,
  enabled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, channel_id)
);

CREATE TABLE IF NOT EXISTS app_private.community_memory_consent (
  guild_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  consented_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, author_id)
);

CREATE TABLE IF NOT EXISTS app_private.community_memory_sources (
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  author_id TEXT,
  body TEXT,
  source_created_at TIMESTAMPTZ NOT NULL,
  source_revision TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (guild_id, channel_id, message_id),
  FOREIGN KEY (guild_id, channel_id)
    REFERENCES app_private.community_memory_channels (guild_id, channel_id) ON DELETE CASCADE,
  FOREIGN KEY (guild_id, author_id)
    REFERENCES app_private.community_memory_consent (guild_id, author_id) ON DELETE CASCADE,
  CHECK ((author_id IS NULL) = (body IS NULL)),
  CHECK (body IS NULL OR char_length(body) BETWEEN 1 AND 2000),
  CHECK (source_revision >= source_created_at),
  CHECK (expires_at - source_created_at = interval '720 hours')
);

CREATE INDEX IF NOT EXISTS community_memory_author
  ON app_private.community_memory_sources (guild_id, author_id);
CREATE INDEX IF NOT EXISTS community_memory_expiry
  ON app_private.community_memory_sources (expires_at);
CREATE INDEX IF NOT EXISTS community_memory_lexical
  ON app_private.community_memory_sources USING gin (to_tsvector('simple', body));

ALTER TABLE app_private.community_memory_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_private.community_memory_consent ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_private.community_memory_sources ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON app_private.community_memory_channels, app_private.community_memory_consent,
  app_private.community_memory_sources FROM PUBLIC;
DO $permissions$
DECLARE api_role NAME;
BEGIN
  FOR api_role IN SELECT rolname FROM pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'service_role', 'authenticator')
  LOOP
    EXECUTE format('REVOKE ALL ON app_private.community_memory_channels, app_private.community_memory_consent, app_private.community_memory_sources FROM %I', api_role);
  END LOOP;
END $permissions$;
