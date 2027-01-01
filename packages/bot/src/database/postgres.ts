import { SnowflakeUtil } from 'discord.js';
import { escapeIdentifier, Pool, PoolClient, type Client, type ClientConfig } from 'pg';
import { readFileSync, readdirSync, existsSync, statSync } from 'fs';
import { loopbackPeer } from './loopback-peer';
import { dirname, join, resolve } from 'path';
import {
  DatabaseAdapter,
  UserMemory,
  ServerMemory,
  UserPreference,
  ConversationMessage,
  ConversationTurn,
  PromptContextQuery,
  PromptContextResult,
  logger
} from '@silo/core';

function discordSourceCreatedAt(messageId?: string | null): Date | null {
  if (!messageId) return new Date();
  return /^\d{1,20}$/.test(messageId) ? new Date(SnowflakeUtil.timestampFrom(messageId)) : null;
}

const QUOTA_SKIP_LOCKED = '20261130220500_skip_locked_quota_reservations.sql';
const QUOTA_GRANTORS = '20261130221000_record_voice_provider_quota_grantors.sql';
const IMAGE_GRANTORS = '20261130231100_record_image_rejection_grantors.sql';
const QUOTA_REPLAY_SUCCESSORS: Readonly<Record<string, readonly string[]>> = {
  // Replaying this policy migration would revoke the quota recovery schema grant.
  '20261002232142_managed_guild_policies.sql': ['20261129235900_confirm_quota_recovery.sql'],
  '027_atomic_quota_reservations.sql': [
    '20261129235900_confirm_quota_recovery.sql',
    '20261130130000_lock_quota_guild_before_user.sql',
    '20261130160100_lock_quota_guild_before_attempt.sql',
    QUOTA_SKIP_LOCKED
  ],
  '20261127082110_recover_voice_quota_starts.sql': [
    '20261130145800_preserve_quota_recovery_lock_order.sql',
    '20261130185500_reconcile_only_measured_voice_quota.sql'
  ],
  '20261125234019_settle_rejected_image_reservations.sql': [
    '20261130145800_preserve_quota_recovery_lock_order.sql',
    QUOTA_SKIP_LOCKED
  ],
  '20261126202219_preserve_measured_voice_quota.sql': [QUOTA_SKIP_LOCKED],
  '20261129164803_guard_journaled_provider_quota_attempts.sql': [
    '20261129235900_confirm_quota_recovery.sql',
    '20261130120000_preserve_quota_reservation_scope.sql',
    '20261130125900_confirm_journaled_provider_release.sql',
    '20261130170500_page_quota_expiry_reconciliation.sql',
    '20261130195500_resolve_abandoned_quota_without_estimates.sql',
    QUOTA_SKIP_LOCKED
  ],
  '20261129235900_confirm_quota_recovery.sql': [
    '20261130120000_preserve_quota_reservation_scope.sql',
    '20261130145900_scope_quota_receipt_visibility.sql',
    QUOTA_SKIP_LOCKED
  ],
  '20261130120000_preserve_quota_reservation_scope.sql': [QUOTA_SKIP_LOCKED],
  '20261130170500_page_quota_expiry_reconciliation.sql': [QUOTA_SKIP_LOCKED],
  '20261130123000_grant_backend_provider_quota_recovery.sql': [
    '20261130160200_record_quota_acl_provenance.sql'
  ]
};

const QUOTA_ACL_CAPTURES: Readonly<Record<string, { phase: string; script: string }>> = {
  '20261129192000_allow_backend_quota_identity_read.sql': {
    phase: 'voice',
    script: '20261130170600_record_voice_quota_acl_roles.sql'
  },
  '20261129235900_confirm_quota_recovery.sql': {
    phase: 'schema',
    script: '20261130190000_record_quota_acl_grantors.sql'
  },
  '20261130123000_grant_backend_provider_quota_recovery.sql': {
    phase: 'provider',
    script: '20261130160200_record_quota_acl_provenance.sql'
  },
  '20261130160000_grant_backend_image_rejection_recovery.sql': {
    phase: 'image',
    script: QUOTA_GRANTORS
  },
  '20261130145900_scope_quota_receipt_visibility.sql': {
    phase: 'receipt',
    script: '20261130190000_record_quota_acl_grantors.sql'
  }
};

const LEGACY_IMAGE_REWRITE = '20261129180106_validate_image_rejection_evidence.sql';
const LEGACY_IMAGE_RETRY = '20261129235900_confirm_quota_recovery.sql';
const IMAGE_RECEIPT_SCOPE = '20261130145900_scope_quota_receipt_visibility.sql';
const QUOTA_MIGRATION_COMPANIONS: Readonly<Record<string, readonly string[]>> = {
  [LEGACY_IMAGE_REWRITE]: [LEGACY_IMAGE_RETRY, IMAGE_RECEIPT_SCOPE],
  [LEGACY_IMAGE_RETRY]: [IMAGE_RECEIPT_SCOPE]
};

function isHostedPostgres(host: string): boolean {
  return Boolean(
    host && !host.startsWith('/') && /\.(?:supabase\.co|pooler\.supabase\.com)\.?$/i.test(host)
  );
}

export function assertSessionLeaseTarget({ host, port }: Pick<Client, 'host' | 'port'>): void {
  if (isHostedPostgres(host) && port === 6543) {
    throw new Error('Runtime leader lease requires a direct connection or session-mode pooler');
  }
}

export function getPostgresClientTarget(client: Client) {
  const { host, port, user, password, database, ssl } = client;
  const transport = ssl as ClientConfig['ssl'];
  // node-postgres hides the TLS key from object enumeration.
  const workerSsl =
    transport && typeof transport === 'object' ? { ...transport, key: transport.key } : transport;
  const options = (
    client as Client & {
      connectionParameters?: Pick<ClientConfig, 'options'>;
    }
  ).connectionParameters?.options;
  return { host, port, user, password, database, ssl: workerSsl, options };
}

export function resolvePostgresTransport(
  connectionString: string,
  ssl?: boolean,
  environment: { PGHOST?: string; PGSSLMODE?: string; NODE_TLS_REJECT_UNAUTHORIZED?: string } = {
    PGHOST: process.env.PGHOST,
    PGSSLMODE: process.env.PGSSLMODE,
    NODE_TLS_REJECT_UNAUTHORIZED: process.env.NODE_TLS_REJECT_UNAUTHORIZED
  }
) {
  // Protect literal spaces before WHATWG parsing without re-encoding valid escapes.
  const encoded = connectionString.replace(/%(?![\da-f]{2})| /gi, value =>
    encodeURIComponent(value)
  );
  // node-postgres accepts credentials with an empty authority host.
  const hostlessWithCredentials = /^(postgres(?:ql)?:\/\/[^/?#]*@)\//i;
  const hostless = hostlessWithCredentials.test(encoded);
  let url: URL;
  try {
    url = new URL(hostless ? encoded.replace(hostlessWithCredentials, '$1silo.invalid/') : encoded);
  } catch {
    throw new Error('Invalid PostgreSQL connection URL');
  }
  const stringify = () => {
    const connection = url.toString();
    return hostless ? connection.replace('@silo.invalid/', '@/') : connection;
  };
  const host =
    url.searchParams.getAll('host').at(-1) || (hostless ? '' : decodeURIComponent(url.hostname));
  const effectiveHost = host || environment.PGHOST || '';
  const socketUri = url.protocol === 'socket:';
  if (socketUri && !url.pathname.startsWith('/')) throw new Error('Invalid PostgreSQL socket path');
  const hostedSupabase = !socketUri && isHostedPostgres(effectiveHost);
  const unixSocket = socketUri || effectiveHost.startsWith('/');
  const peer = !unixSocket && !hostedSupabase ? loopbackPeer(effectiveHost) : undefined;
  if (!socketUri && !host) {
    const target = effectiveHost || peer;
    if (!target) throw new Error('No loopback interface available for PostgreSQL.');
    url.searchParams.set('host', target);
  }
  const urlMode = url.searchParams.getAll('sslmode').at(-1);
  const urlSsl = url.searchParams.getAll('ssl').at(-1);
  const mode = urlMode || (ssl || urlSsl ? undefined : environment.PGSSLMODE);
  const urlSslDisabled = urlSsl === '0' || urlSsl?.toLowerCase() === 'false';
  const tlsDisabled = mode === 'disable' || urlSslDisabled;
  const hasCertificate = ['sslcert', 'sslkey', 'sslrootcert'].some(name =>
    Boolean(url.searchParams.getAll(name).at(-1))
  );
  if (mode === 'no-verify' || urlSsl === 'no-verify') {
    throw new Error('Database TLS requires server certificate verification.');
  }
  if (tlsDisabled && hasCertificate) {
    throw new Error('Database TLS certificate settings conflict with disabled TLS.');
  }
  if (
    hostedSupabase ||
    (!unixSocket && !peer && !tlsDisabled) ||
    ssl ||
    (!unixSocket && urlMode === 'allow') ||
    (mode && mode !== 'disable' && mode !== 'allow' && !(unixSocket && mode === 'prefer')) ||
    hasCertificate ||
    (urlSsl && !urlSslDisabled)
  ) {
    if (tlsDisabled || environment.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      throw new Error('Database TLS requires server certificate verification.');
    }
    url.searchParams.set('sslmode', 'verify-full');
    // The socket URI parser returns raw SSL options before processing sslmode.
    if (url.protocol === 'socket:') url.searchParams.delete('ssl');
    return { connectionString: stringify(), ssl: { rejectUnauthorized: true } };
  }
  if (peer) url.searchParams.set('host', peer);
  if (urlSslDisabled) {
    url.searchParams.delete('ssl');
    url.searchParams.set('sslmode', 'disable');
  }
  if ((mode === 'allow' || (unixSocket && mode === 'prefer')) && !tlsDisabled)
    url.searchParams.set('sslmode', 'disable');
  return { connectionString: stringify(), ssl: false };
}

// Type for database rows returned from queries
interface UserMemoryRow {
  id: string;
  user_id: string;
  memory_content: string;
  context_type: string;
  metadata: Record<string, unknown>;
  similarity?: number;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ServerMemoryRow {
  id: string;
  server_id: string;
  user_id: string;
  memory_content: string;
  title: string;
  context_type: string;
  metadata: Record<string, unknown>;
  similarity?: number;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

function mapUserMemory(row: UserMemoryRow): UserMemory {
  return {
    id: row.id,
    userId: row.user_id,
    memoryContent: row.memory_content,
    contextType: row.context_type as UserMemory['contextType'],
    metadata: row.metadata,
    expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at)
  };
}

function mapServerMemory(row: ServerMemoryRow): ServerMemory {
  return {
    id: row.id,
    serverId: row.server_id,
    userId: row.user_id,
    memoryContent: row.memory_content,
    title: row.title,
    contextType: row.context_type as ServerMemory['contextType'],
    metadata: row.metadata,
    expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at)
  };
}

interface ConversationMessageRow {
  id: string;
  guild_id: string;
  channel_id: string;
  user_id: string;
  discord_message_id: string | null;
  prompt_hash: string;
  role: string; // Note: This comes from DB, may be any string
  content: string;
  reply_to_message_id: string | null;
  reply_to_user_id: string | null;
  referenced_content: string | null;
  image_summary: string | null;
  turn_id: string | null;
  turn_sequence: number | null;
  requester_user_id: string | null;
  prompt_eligible: boolean;
  safety_state: string;
  safety_categories: unknown;
  created_at: string;
}

interface PromptContextAggregateRow {
  messages: unknown;
  selected_turn_count: number | string;
  excluded_turn_count: number | string;
  exclusion_reasons: unknown;
}

interface ReplyPromptContextRow extends ConversationMessageRow {
  reply_ancestor_excluded_count: number | string | null;
  reply_ancestor_exclusion_reason: string | null;
}

type MigrationSummary = {
  totalFiles: number;
  applied: number;
  skipped: number;
  baselineMarked: number;
  succeeded: boolean;
};

type ControlTableSecurity = {
  row_security: boolean;
  api_roles_blocked: boolean;
  backend_select: boolean;
  backend_insert: boolean;
  backend_delete: boolean;
  acl_policy: boolean;
};

export class PostgresAdapter implements DatabaseAdapter {
  public readonly pool: Pool;

  private static readonly MIGRATION_LOCK_ID = 830245913;
  private lastMigrationSummary: MigrationSummary | null = null;

  getLastMigrationSummary(): MigrationSummary | null {
    return this.lastMigrationSummary;
  }

  private getBaselineVersion(): number {
    const rawValue = process.env.MIGRATION_BASELINE_VERSION || '14';
    const parsed = Number.parseInt(rawValue, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 14;
  }

  private parseMigrationVersion(fileName: string): number | null {
    const match = fileName.match(/^(\d+)/);
    if (!match || !match[1]) {
      return null;
    }

    const parsed = Number.parseInt(match[1], 10);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private async hasLegacySchema(client: PoolClient): Promise<boolean> {
    const result = await client.query<{ user_memory: string | null; server_memory: string | null }>(
      `SELECT to_regclass('public.user_memory')::text AS user_memory,
              to_regclass('public.server_memory')::text AS server_memory`
    );

    const row = result.rows[0];
    if (!row) {
      return false;
    }

    return Boolean(row.user_memory && row.server_memory);
  }

  /**
   * Validates and converts embedding array to a valid PostgreSQL vector string
   * Ensures the embedding is a non-empty array of finite numbers
   * @param embedding - The embedding array to validate
   * @returns A valid vector string like "[0.1,0.2,0.3]" or null if invalid
   */
  private validateAndBuildVectorStr(embedding: unknown): string | null {
    // Type guard: ensure it's an array
    if (!Array.isArray(embedding)) {
      logger.warn('Invalid embedding: not an array', { type: typeof embedding });
      return null;
    }

    // Ensure non-empty
    if (embedding.length === 0) {
      logger.warn('Invalid embedding: empty array');
      return null;
    }

    // Validate and coerce each element to a number
    const validatedNumbers: number[] = [];
    for (const value of embedding) {
      // Try to coerce to number
      const num = typeof value === 'number' ? value : Number(value);

      // Check if it's a valid finite number
      if (!Number.isFinite(num)) {
        logger.warn('Invalid embedding: contains non-finite number', { value, coercedTo: num });
        return null;
      }

      validatedNumbers.push(num);
    }

    // Build the vector string from validated numbers
    return `[${validatedNumbers.join(',')}]`;
  }

  private mapConversationMessageRow(row: ConversationMessageRow): ConversationMessage {
    return {
      id: row.id,
      guildId: row.guild_id,
      channelId: row.channel_id,
      userId: row.user_id,
      discordMessageId: row.discord_message_id,
      promptHash: row.prompt_hash,
      role: row.role as ConversationMessage['role'],
      content: row.content,
      replyToMessageId: row.reply_to_message_id,
      replyToUserId: row.reply_to_user_id,
      referencedContent: row.referenced_content,
      imageSummary: row.image_summary,
      turnId: row.turn_id,
      turnSequence: row.turn_sequence,
      requesterUserId: row.requester_user_id,
      promptEligible: row.prompt_eligible ?? false,
      safetyState: row.safety_state || 'legacy',
      safetyCategories: Array.isArray(row.safety_categories)
        ? row.safety_categories.map(String)
        : [],
      createdAt: new Date(row.created_at)
    };
  }

  private parseConversationMessageRows(value: unknown): ConversationMessageRow[] {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? (parsed as ConversationMessageRow[]) : [];
  }

  private parseExclusionReasons(value: unknown): Record<string, number> {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }

    const reasons: Record<string, number> = {};
    for (const [reason, count] of Object.entries(parsed)) {
      const normalizedCount = Number(count);
      if (Number.isFinite(normalizedCount) && normalizedCount > 0) {
        reasons[reason] = normalizedCount;
      }
    }
    return reasons;
  }

  constructor(connectionUrl: string, options?: { ssl?: boolean; maxConnections?: number }) {
    this.pool = new Pool({
      ...resolvePostgresTransport(connectionUrl, options?.ssl),
      connectionTimeoutMillis: 10000,
      // The 60-second health heartbeat should reuse an application connection.
      // Idle clients still close after two minutes; the leader lease uses its own session.
      idleTimeoutMillis: 120000,
      maxLifetimeSeconds: 3600,
      max: options?.maxConnections ?? 10
    });

    // Ensure search_path includes public schema on every new connection
    // This is critical for Supabase pooled connections which may reset schema context
    this.pool.on('connect', async client => {
      try {
        await client.query('SET search_path TO public');
      } catch (err) {
        logger.warn('Failed to set search_path on connection:', err);
      }
    });

    // Handle unexpected pool errors (e.g. idle client disconnections)
    // Without this handler, pool errors become uncaught exceptions that crash the process
    this.pool.on('error', err => {
      // pg-pool attaches the client and its connection details to idle errors.
      const code = 'code' in err ? err.code : undefined;
      logger.error('Unexpected database pool error', {
        sqlState: typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined
      });
    });
  }

  async connect(): Promise<void> {
    try {
      const client = await this.pool.connect();
      client.release();
      logger.info('Database connected');

      // Run migrations on connect
      await this.runMigrations();
    } catch (error) {
      logger.error('Failed to connect to database', error);
      throw error;
    }
  }

  private async assertControlTableSecurity(
    client: PoolClient,
    tableName: 'schema_migrations' | 'assistant_message_ingress',
    requiredPrivileges: Array<'backend_select' | 'backend_insert' | 'backend_delete'>
  ): Promise<void> {
    const policyName = `${tableName}_backend_acl`;
    const result = await client.query<ControlTableSecurity>(
      `SELECT
         c.relrowsecurity AS row_security,
         NOT EXISTS (
           SELECT 1
           FROM pg_roles role
           WHERE role.rolname IN ('anon', 'authenticated', 'service_role', 'authenticator')
             AND (
               has_table_privilege(role.oid, c.oid, 'SELECT')
               OR has_table_privilege(role.oid, c.oid, 'INSERT')
               OR has_table_privilege(role.oid, c.oid, 'UPDATE')
               OR has_table_privilege(role.oid, c.oid, 'DELETE')
             )
         ) AS api_roles_blocked,
         has_table_privilege(current_user, c.oid, 'SELECT') AS backend_select,
         has_table_privilege(current_user, c.oid, 'INSERT') AS backend_insert,
         has_table_privilege(current_user, c.oid, 'DELETE') AS backend_delete,
         EXISTS (
           SELECT 1
           FROM pg_policy policy
           WHERE policy.polrelid = c.oid
             AND policy.polname = $2
             AND policy.polpermissive
             AND policy.polcmd = '*'
             AND 0 = ANY(policy.polroles)
             AND pg_get_expr(policy.polqual, policy.polrelid) = 'true'
             AND pg_get_expr(policy.polwithcheck, policy.polrelid) = 'true'
         ) AS acl_policy
       FROM pg_class c
       JOIN pg_namespace namespace ON namespace.oid = c.relnamespace
       WHERE namespace.nspname = 'public' AND c.relname = $1`,
      [tableName, policyName]
    );
    const security = result.rows[0];
    if (
      !security?.row_security ||
      !security.api_roles_blocked ||
      !security.acl_policy ||
      requiredPrivileges.some(privilege => !security[privilege])
    ) {
      throw new Error(`Backend-only control table boundary is not installed for ${tableName}`);
    }
  }

  private async prepareMigrationTracker(client: PoolClient): Promise<boolean> {
    const ownership = await client.query<{ can_alter: boolean }>(`
      SELECT pg_has_role(c.relowner, 'USAGE') OR active_role.rolsuper AS can_alter
      FROM pg_class c
      JOIN pg_namespace namespace ON namespace.oid = c.relnamespace
      JOIN pg_roles active_role ON active_role.rolname = current_user
      WHERE namespace.nspname = 'public' AND c.relname = 'schema_migrations'
    `);

    let canAlter = ownership.rows[0]?.can_alter;
    if (canAlter === undefined) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS public.schema_migrations (
          filename TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      canAlter = true;
    }

    if (canAlter) {
      await client.query(`
        ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
        REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;

        DO $$
        DECLARE role_name TEXT;
        BEGIN
          FOR role_name IN SELECT rolname FROM pg_roles
            WHERE rolname IN ('anon', 'authenticated', 'service_role', 'authenticator')
          LOOP
            EXECUTE format(
              'REVOKE ALL ON TABLE public.schema_migrations FROM %I',
              role_name
            );
          END LOOP;

          IF NOT EXISTS (
            SELECT 1 FROM pg_policy
            WHERE polrelid = 'public.schema_migrations'::regclass
              AND polname = 'schema_migrations_backend_acl'
          ) THEN
            EXECUTE 'CREATE POLICY schema_migrations_backend_acl ON public.schema_migrations FOR ALL TO PUBLIC USING (true) WITH CHECK (true)';
          END IF;
        END
        $$;
      `);
    }

    await this.assertControlTableSecurity(client, 'schema_migrations', [
      'backend_select',
      'backend_insert'
    ]);
    return canAlter;
  }

  private async readAppliedMigrationKeys(
    client: PoolClient,
    schema: 'public' | 'supabase_migrations'
  ): Promise<Set<string>> {
    const columns = await client.query<{
      table_schema: string;
      table_name: string;
      column_name: string;
      readable: boolean;
    }>(
      `SELECT ns.nspname AS table_schema, ledger.relname AS table_name,
              column_info.attname AS column_name,
              has_schema_privilege(ns.oid, 'USAGE') AND
                has_column_privilege(ledger.oid, column_info.attnum, 'SELECT') AS readable
       FROM pg_namespace ns
       JOIN pg_class ledger ON ledger.relnamespace = ns.oid
       JOIN pg_attribute column_info ON column_info.attrelid = ledger.oid
       WHERE ns.nspname = $1
         AND (ledger.relname = 'schema_migrations'
           OR ($1 = 'supabase_migrations' AND ledger.relname = 'migrations'))
         AND ledger.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND NOT column_info.attisdropped
         AND column_info.attname IN ('filename', 'version', 'name')`,
      [schema]
    );
    if (!columns.rows.length) return new Set();
    if (columns.rows.some(column => !column.readable)) {
      throw new Error(
        `Cannot read the ${schema} migration ledger while resolving pending migrations`
      );
    }
    const reads = columns.rows.map(({ table_schema, table_name, column_name }) => {
      const column = escapeIdentifier(column_name);
      const table = `${escapeIdentifier(table_schema)}.${escapeIdentifier(table_name)}`;
      return `SELECT ${column}::text AS migration_key FROM ${table} WHERE ${column} IS NOT NULL`;
    });
    const result = await client.query<{ migration_key: string }>(
      `SELECT migration_key FROM (${reads.join(' UNION ')}) AS ledgers WHERE btrim(migration_key) <> ''`
    );
    return new Set(result.rows.map(row => row.migration_key));
  }

  // New migrations must be replay-safe: schema can exist before its ledger row.
  // Any other SQL failure rolls back and must never be recorded as applied.
  private async applyMigrationSql(
    client: PoolClient,
    migrationsDir: string,
    file: string
  ): Promise<void> {
    const capture = QUOTA_ACL_CAPTURES[file];
    const captureScripts = capture
      ? [
          capture.script,
          ...(capture.phase === 'image' ? [IMAGE_GRANTORS] : []),
          ...(capture.phase === 'voice' || capture.phase === 'provider' ? [QUOTA_GRANTORS] : [])
        ]
      : [];
    const captureSql = captureScripts.map(script =>
      readFileSync(join(migrationsDir, script), 'utf-8')
    );
    if (capture) {
      await client.query("SELECT set_config('silo.quota_acl_capture', $1, TRUE)", [
        `${capture.phase}-before`
      ]);
      for (const sql of captureSql) await client.query(sql);
    }
    const source = readFileSync(join(migrationsDir, file), 'utf-8');
    // Preserve the applied file while making historical replay independent of column order.
    const migrationSql =
      file === LEGACY_IMAGE_REWRITE
        ? source.replace(
            /^INSERT INTO app_private\.image_rejection_reason_rewrite_receipts$/m,
            '$& (idempotency_key, reservation_created_at)'
          )
        : source;
    await client.query(migrationSql);
    if (capture) {
      await client.query("SELECT set_config('silo.quota_acl_capture', $1, TRUE)", [
        `${capture.phase}-after`
      ]);
      for (const sql of captureSql) await client.query(sql);
    }
    if (file === '20261129192000_allow_backend_quota_identity_read.sql') {
      // Retire the historical table-wide policies before this ACL replay commits.
      const scopeRepair = join(
        migrationsDir,
        '20261130125800_keep_quota_reservations_guild_scoped.sql'
      );
      await client.query(readFileSync(scopeRepair, 'utf-8'));
    }
    await client.query('INSERT INTO public.schema_migrations (filename) VALUES ($1)', [file]);
  }

  private async runMigrations(): Promise<void> {
    let client: PoolClient | undefined;

    try {
      const migrationsDir = this.resolveMigrationsDir();
      const migrationFiles = readdirSync(migrationsDir)
        .filter(file => file.endsWith('.sql'))
        .sort();

      logger.info(`Found ${migrationFiles.length} migration files`);

      if (migrationFiles.length === 0) {
        this.lastMigrationSummary = {
          totalFiles: 0,
          applied: 0,
          skipped: 0,
          baselineMarked: 0,
          succeeded: true
        };
        logger.info('No migration files found, skipping migration step');
        return;
      }

      client = await this.pool.connect();
      // Set a higher statement timeout for migrations (120 seconds)
      await client.query('SET statement_timeout TO 120000');
      await client.query('SELECT pg_advisory_lock($1)', [PostgresAdapter.MIGRATION_LOCK_ID]);

      const canAlterTracker = await this.prepareMigrationTracker(client);

      const appliedKeys = await this.readAppliedMigrationKeys(client, 'public');
      const isApplied = (file: string) => {
        const stem = file.slice(0, -'.sql'.length);
        const version = stem.split('_', 1)[0]!;
        return appliedKeys.has(file) || appliedKeys.has(stem) || appliedKeys.has(version);
      };
      if (migrationFiles.some(file => !isApplied(file))) {
        for (const key of await this.readAppliedMigrationKeys(client, 'supabase_migrations')) {
          appliedKeys.add(key);
        }
      }
      const appliedMigrations = new Set(migrationFiles.filter(isApplied));
      const initiallyPending = migrationFiles.filter(file => !appliedMigrations.has(file));
      const assertReplaySafe = (pending: string) => {
        const trackedSuccessor = QUOTA_REPLAY_SUCCESSORS[pending]?.find(successor =>
          appliedMigrations.has(successor)
        );
        if (trackedSuccessor) {
          throw new Error(
            `Cannot replay quota migration ${pending} while ${trackedSuccessor} is still tracked`
          );
        }
      };

      if (!canAlterTracker && initiallyPending.length) {
        throw new Error('Database has pending migrations that must be applied by the schema owner');
      }
      for (const pending of initiallyPending) assertReplaySafe(pending);

      let appliedCount = 0;
      let skippedCount = 0;
      let baselineMarkedCount = 0;

      if (appliedMigrations.size === 0 && (await this.hasLegacySchema(client))) {
        const baselineVersion = this.getBaselineVersion();
        const filesToBaseline = migrationFiles.filter(file => {
          const version = this.parseMigrationVersion(file);
          return version !== null && version < baselineVersion;
        });

        for (const file of filesToBaseline) {
          await client.query(
            'INSERT INTO public.schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING',
            [file]
          );
          appliedMigrations.add(file);
          baselineMarkedCount += 1;
        }

        if (baselineMarkedCount > 0) {
          logger.info('Legacy database baseline applied for migration tracking', {
            baselineVersion,
            markedApplied: baselineMarkedCount
          });
        }
      }

      const appliedInRun = new Set<string>();
      for (const file of migrationFiles) {
        if (appliedInRun.has(file)) continue;
        if (appliedMigrations.has(file)) {
          skippedCount += 1;
          logger.info(`↷ Migration already tracked, skipping: ${file}`);
          continue;
        }

        // Backfilled rejection reasons and their scoped retry exception must
        // become visible together, including their migration tracker rows.
        const batch = [file, ...(QUOTA_MIGRATION_COMPANIONS[file] ?? [])].filter(
          pending => !appliedMigrations.has(pending)
        );
        for (const pending of batch) assertReplaySafe(pending);

        await client.query('BEGIN');
        try {
          for (const pending of batch) await this.applyMigrationSql(client, migrationsDir, pending);
          await client.query('COMMIT');
          for (const pending of batch) {
            appliedMigrations.add(pending);
            appliedInRun.add(pending);
            appliedCount += 1;
            logger.info(`✓ Migration applied and tracked: ${pending}`);
          }
        } catch (error) {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackError) {
            logger.error(`Failed to roll back migration ${file}`, rollbackError);
          }
          throw error;
        }
      }

      await this.assertControlTableSecurity(client, 'assistant_message_ingress', [
        'backend_select',
        'backend_insert',
        'backend_delete'
      ]);

      logger.info('Migration step completed', {
        totalFiles: migrationFiles.length,
        applied: appliedCount,
        skipped: skippedCount,
        baselineMarked: baselineMarkedCount
      });

      this.lastMigrationSummary = {
        totalFiles: migrationFiles.length,
        applied: appliedCount,
        skipped: skippedCount,
        baselineMarked: baselineMarkedCount,
        succeeded: true
      };
    } catch (error) {
      logger.error('Failed to run migrations:', error);
      this.lastMigrationSummary = {
        totalFiles: 0,
        applied: 0,
        skipped: 0,
        baselineMarked: 0,
        succeeded: false
      };
      throw error;
    } finally {
      if (client) {
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [PostgresAdapter.MIGRATION_LOCK_ID]);
        } catch (unlockError) {
          logger.warn('Failed to release migration advisory lock', unlockError);
        }

        client.release(true);
      }
    }
  }

  private resolveMigrationsDir(): string {
    let current = resolve(process.cwd());

    while (true) {
      const candidate = join(current, 'supabase', 'migrations');
      if (existsSync(candidate)) {
        const stats = statSync(candidate);
        if (stats.isDirectory()) {
          return candidate;
        }
      }

      const parent = dirname(current);
      if (parent === current) {
        break;
      }

      current = parent;
    }

    // Fall back to cwd-relative path so original behavior remains predictable in logs.
    return join(process.cwd(), 'supabase', 'migrations');
  }

  async disconnect(): Promise<void> {
    await this.pool.end();
    logger.info('Database disconnected');
  }

  async healthCheck(shutdown?: AbortSignal): Promise<boolean> {
    const timeout = AbortSignal.timeout(2_000);
    const signal = shutdown ? AbortSignal.any([shutdown, timeout]) : timeout;
    if (signal.aborted) return false;

    const expired = Promise.withResolvers<never>();
    const onAbort = () => expired.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    let client: PoolClient | undefined;
    let reusable = false;
    try {
      const checkout = this.pool.connect();
      try {
        client = await Promise.race([checkout, expired.promise]);
      } catch {
        // pg cannot cancel a queued checkout. Return it unused if it arrives after the deadline.
        void checkout.then(
          late => late.release(),
          () => {}
        );
        return false;
      }
      signal.throwIfAborted();
      const result = await Promise.race([client.query('SELECT 1'), expired.promise]);
      reusable = true;
      return result.rows.length > 0;
    } catch {
      return false;
    } finally {
      signal.removeEventListener('abort', onAbort);
      // Discard an active query's socket instead of returning a stalled client to the pool.
      client?.release(!reusable);
    }
  }

  // User Memory
  async getUserMemoryCount(userId: string): Promise<number> {
    const result = await this.pool.query(
      'SELECT COUNT(*)::int AS count FROM user_memory WHERE expires_at > NOW() AND user_id = $1',
      [userId]
    );
    return result.rows[0]?.count ?? 0;
  }

  async getAllMemoryCount(): Promise<number> {
    const result = await this.pool.query(
      'SELECT COUNT(*)::int AS count FROM user_memory WHERE expires_at > NOW()'
    );
    return result.rows[0]?.count ?? 0;
  }

  async getUserMemories(userId: string, contextType?: string, limit = 50): Promise<UserMemory[]> {
    const query = contextType
      ? 'SELECT * FROM user_memory WHERE expires_at > NOW() AND user_id = $1 AND context_type = $2 ORDER BY created_at DESC LIMIT $3'
      : 'SELECT * FROM user_memory WHERE expires_at > NOW() AND user_id = $1 ORDER BY created_at DESC LIMIT $2';

    const params = contextType ? [userId, contextType, limit] : [userId, limit];
    const result = await this.pool.query<UserMemoryRow>(query, params);

    return result.rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      memoryContent: row.memory_content,
      contextType: row.context_type as UserMemory['contextType'],
      metadata: row.metadata,
      expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at)
    }));
  }

  async getAllMemories(contextType?: string, limit = 50): Promise<UserMemory[]> {
    const query = contextType
      ? 'SELECT * FROM user_memory WHERE expires_at > NOW() AND context_type = $1 ORDER BY created_at DESC LIMIT $2'
      : 'SELECT * FROM user_memory WHERE expires_at > NOW() ORDER BY created_at DESC LIMIT $1';

    const params = contextType ? [contextType, limit] : [limit];
    const result = await this.pool.query<UserMemoryRow>(query, params);

    return result.rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      memoryContent: row.memory_content,
      contextType: row.context_type as UserMemory['contextType'],
      metadata: row.metadata,
      expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at)
    }));
  }

  async storeUserMemory(
    memory: Omit<UserMemory, 'id' | 'createdAt' | 'updatedAt'>,
    embedding?: number[]
  ): Promise<UserMemory> {
    const result = await this.pool.query(
      `INSERT INTO user_memory (user_id, memory_content, context_type, metadata, expires_at, embedding)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        memory.userId,
        memory.memoryContent,
        memory.contextType,
        memory.metadata || {},
        memory.expiresAt,
        embedding ? `[${embedding.join(',')}]` : null
      ]
    );

    const row = result.rows[0];
    return {
      id: row.id,
      userId: row.user_id,
      memoryContent: row.memory_content,
      contextType: row.context_type,
      metadata: row.metadata,
      expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at)
    };
  }

  async updateUserMemory(
    id: string,
    updates: Partial<UserMemory>,
    embedding?: number[]
  ): Promise<UserMemory> {
    const fields: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    if (updates.memoryContent !== undefined) {
      fields.push(`memory_content = $${paramIndex++}`);
      values.push(updates.memoryContent);
    }
    if (updates.contextType !== undefined) {
      fields.push(`context_type = $${paramIndex++}`);
      values.push(updates.contextType);
    }
    if (updates.metadata !== undefined) {
      fields.push(`metadata = $${paramIndex++}`);
      values.push(updates.metadata);
    }
    if (updates.expiresAt !== undefined) {
      fields.push(`expires_at = $${paramIndex++}`);
      values.push(updates.expiresAt);
    }
    if (embedding !== undefined) {
      fields.push(`embedding = $${paramIndex++}`);
      values.push(embedding ? `[${embedding.join(',')}]` : null);
    }

    values.push(id);
    const result = await this.pool.query(
      `UPDATE user_memory SET ${fields.join(', ')}, updated_at = NOW() WHERE id = $${paramIndex} RETURNING *`,
      values
    );

    const row = result.rows[0];
    return {
      id: row.id,
      userId: row.user_id,
      memoryContent: row.memory_content,
      contextType: row.context_type,
      metadata: row.metadata,
      expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at)
    };
  }

  async deleteUserMemory(id: string): Promise<void> {
    await this.pool.query('DELETE FROM user_memory WHERE id = $1', [id]);
  }

  async deleteUserMemoriesByType(userId: string, contextType: string): Promise<number> {
    if (typeof userId !== 'string' || !userId || typeof contextType !== 'string' || !contextType)
      throw new Error('User and memory type are required');
    const result = await this.pool.query(
      'DELETE FROM user_memory WHERE user_id = $1 AND context_type = $2 AND expires_at > NOW()',
      [userId, contextType]
    );
    if (result.rowCount == null) throw new Error('Memory deletion count unavailable');
    return result.rowCount;
  }

  async findUserMemoryByIdPrefix(userId: string, idPrefix: string): Promise<UserMemory | null> {
    const result = await this.pool.query<UserMemoryRow>(
      `SELECT * FROM user_memory 
       WHERE expires_at > NOW() AND user_id = $1 AND id::text LIKE $2
       LIMIT 1`,
      [userId, `${idPrefix}%`]
    );

    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0]!;
    return {
      id: row.id,
      userId: row.user_id,
      memoryContent: row.memory_content,
      contextType: row.context_type as UserMemory['contextType'],
      metadata: row.metadata,
      expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at)
    };
  }

  async searchLexicalMemories(
    serverId: string,
    userId: string,
    query: string,
    limit: number
  ): Promise<[ServerMemory[], UserMemory[]]> {
    // Limit each scope separately. Only server memories can have no expiry.
    const result = await this.pool.query<ServerMemoryRow | (UserMemoryRow & { server_id: null })>(
      `(SELECT id, server_id, user_id, title, memory_content, context_type, metadata,
               expires_at, created_at, updated_at
          FROM server_memory
         WHERE server_id = $1 AND memory_content ILIKE $3
           AND (expires_at IS NULL OR expires_at > NOW())
         ORDER BY created_at DESC LIMIT $4)
       UNION ALL
       (SELECT id, NULL, user_id, NULL, memory_content, context_type, metadata,
               expires_at, created_at, updated_at
          FROM user_memory
         WHERE user_id = $2 AND memory_content ILIKE $3 AND expires_at > NOW()
         ORDER BY created_at DESC LIMIT $4)
       ORDER BY server_id NULLS LAST, created_at DESC`,
      [serverId, userId, `%${query}%`, limit]
    );

    const server: ServerMemory[] = [];
    const user: UserMemory[] = [];
    for (const row of result.rows) {
      if (row.server_id === null) user.push(mapUserMemory(row));
      else server.push(mapServerMemory(row));
    }
    return [server, user];
  }

  async searchUserMemories(userId: string, query: string, limit = 20): Promise<UserMemory[]> {
    const result = await this.pool.query<UserMemoryRow>(
      `SELECT * FROM user_memory 
       WHERE expires_at > NOW() AND user_id = $1 AND memory_content ILIKE $2
       ORDER BY created_at DESC LIMIT $3`,
      [userId, `%${query}%`, limit]
    );

    return result.rows.map(mapUserMemory);
  }

  /**
   * Search user memories using semantic vector similarity (RAG)
   * Finds memories most relevant to the query based on embedding similarity
   * Returns results with similarity scores for ranking
   */
  async searchUserMemoriesByEmbedding(
    userId: string,
    embedding: number[],
    contextType?: string,
    limit = 10
  ): Promise<(UserMemory & { similarity: number })[]> {
    try {
      // Validate and build vector string from embedding
      const vectorStr = this.validateAndBuildVectorStr(embedding);
      if (!vectorStr) {
        logger.warn('Embedding validation failed, returning empty results');
        return [];
      }

      const query = contextType
        ? `SELECT *, (1 - (embedding <=> $3::vector)) as similarity 
           FROM user_memory 
           WHERE expires_at > NOW() AND user_id = $1 AND context_type = $2 AND embedding IS NOT NULL
           ORDER BY embedding <=> $3::vector 
           LIMIT $4`
        : `SELECT *, (1 - (embedding <=> $2::vector)) as similarity 
           FROM user_memory 
           WHERE expires_at > NOW() AND user_id = $1 AND embedding IS NOT NULL
           ORDER BY embedding <=> $2::vector 
           LIMIT $3`;

      const params = contextType
        ? [userId, contextType, vectorStr, limit]
        : [userId, vectorStr, limit];

      const result = await this.pool.query<UserMemoryRow>(query, params);

      return result.rows.map(row => ({
        id: row.id,
        userId: row.user_id,
        memoryContent: row.memory_content,
        contextType: row.context_type as UserMemory['contextType'],
        metadata: row.metadata,
        similarity: row.similarity ?? 0,
        expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at)
      }));
    } catch (error) {
      logger.error('Failed to search user memories by embedding', error);
      // Gracefully fall back to empty results if vector search fails
      return [];
    }
  }

  /**
   * Get relevant memories for conversation context
   * Combines vector similarity search with recency weighting
   * Filters expired memories and enforces access control
   */
  async getRelevantUserMemoriesForContext(
    userId: string,
    embedding: number[],
    contextType?: string,
    limit = 5
  ): Promise<UserMemory[]> {
    const relevantMemories = await this.searchUserMemoriesByEmbedding(
      userId,
      embedding,
      contextType,
      limit
    );

    // Filter out expired memories
    const now = new Date();
    return relevantMemories
      .filter(m => !m.expiresAt || m.expiresAt > now)
      .map(({ similarity: _unused, ...rest }) => rest);
  }

  async cleanupExpiredMemories(): Promise<number> {
    const result = await this.pool.query(
      `WITH expired_server AS (DELETE FROM server_memory WHERE expires_at <= NOW() RETURNING id),
            expired_user AS (DELETE FROM user_memory WHERE expires_at <= NOW() RETURNING id)
       SELECT (SELECT count(*) FROM expired_server) + (SELECT count(*) FROM expired_user) AS removed`
    );
    return Number(result.rows[0]?.removed ?? 0);
  }

  /** Atomic ingress admission, including after a process restart. */
  async claimAssistantMessage(message: {
    messageId: string;
    guildId: string;
    channelId: string;
    userId: string;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO assistant_message_ingress (message_id, guild_id, channel_id, user_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (message_id) DO NOTHING
       RETURNING message_id`,
      [message.messageId, message.guildId, message.channelId, message.userId]
    );
    return result.rowCount === 1;
  }

  async cleanupAssistantMessageIngress(guildId?: string): Promise<void> {
    await this.pool.query(
      `WITH expired_deletions AS (
        DELETE FROM app_private.conversation_message_deletions
        WHERE ($1::text IS NULL OR guild_id = $1) AND NOT (conversation_pending OR community_pending)
          AND deleted_at < clock_timestamp() - INTERVAL '24 hours'
       ) DELETE FROM assistant_message_ingress
         WHERE ($1::text IS NULL OR guild_id = $1) AND created_at < NOW() - INTERVAL '90 days'`,
      [guildId ?? null]
    );
  }

  // Server Memory
  async getServerMemories(
    serverId: string,
    contextType?: string,
    limit = 50
  ): Promise<ServerMemory[]> {
    const query = contextType
      ? 'SELECT * FROM server_memory WHERE server_id = $1 AND context_type = $2 AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY created_at DESC LIMIT $3'
      : 'SELECT * FROM server_memory WHERE server_id = $1 AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY created_at DESC LIMIT $2';

    const params = contextType ? [serverId, contextType, limit] : [serverId, limit];
    const result = await this.pool.query<ServerMemoryRow>(query, params);

    return result.rows.map(row => ({
      id: row.id,
      serverId: row.server_id,
      userId: row.user_id,
      memoryContent: row.memory_content,
      title: row.title,
      contextType: row.context_type as ServerMemory['contextType'],
      metadata: row.metadata,
      expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at)
    }));
  }

  async searchServerMemories(serverId: string, query: string, limit = 20): Promise<ServerMemory[]> {
    const result = await this.pool.query<ServerMemoryRow>(
      `SELECT * FROM server_memory
       WHERE server_id = $1
         AND memory_content ILIKE $2
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY created_at DESC
       LIMIT $3`,
      [serverId, `%${query}%`, limit]
    );

    return result.rows.map(mapServerMemory);
  }

  async searchServerMemoriesByEmbedding(
    serverId: string,
    embedding: number[],
    contextType?: string,
    limit = 10
  ): Promise<(ServerMemory & { similarity: number })[]> {
    try {
      const vectorStr = this.validateAndBuildVectorStr(embedding);
      if (!vectorStr) {
        logger.warn('Server memory embedding validation failed, returning empty results');
        return [];
      }

      const query = contextType
        ? `SELECT *, (1 - (embedding <=> $3::vector)) as similarity
           FROM server_memory
           WHERE server_id = $1
             AND context_type = $2
             AND embedding IS NOT NULL
             AND (expires_at IS NULL OR expires_at > NOW())
           ORDER BY embedding <=> $3::vector
           LIMIT $4`
        : `SELECT *, (1 - (embedding <=> $2::vector)) as similarity
           FROM server_memory
           WHERE server_id = $1
             AND embedding IS NOT NULL
             AND (expires_at IS NULL OR expires_at > NOW())
           ORDER BY embedding <=> $2::vector
           LIMIT $3`;

      const params = contextType
        ? [serverId, contextType, vectorStr, limit]
        : [serverId, vectorStr, limit];

      const result = await this.pool.query<ServerMemoryRow>(query, params);

      return result.rows.map(row => ({
        id: row.id,
        serverId: row.server_id,
        userId: row.user_id,
        memoryContent: row.memory_content,
        title: row.title,
        contextType: row.context_type as ServerMemory['contextType'],
        metadata: row.metadata,
        similarity: row.similarity ?? 0,
        expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at)
      }));
    } catch (error) {
      logger.error('Failed to search server memories by embedding', error);
      return [];
    }
  }

  async getRelevantServerMemoriesForContext(
    serverId: string,
    embedding: number[],
    contextType?: string,
    limit = 5
  ): Promise<ServerMemory[]> {
    const relevant = await this.searchServerMemoriesByEmbedding(
      serverId,
      embedding,
      contextType,
      limit
    );

    return relevant.map(({ similarity: _unused, ...rest }) => rest);
  }

  async storeServerMemory(
    memory: Omit<ServerMemory, 'id' | 'createdAt' | 'updatedAt'>,
    embedding?: number[]
  ): Promise<ServerMemory> {
    const vectorStr = embedding ? this.validateAndBuildVectorStr(embedding) : null;
    const result = await this.pool.query(
      `INSERT INTO server_memory (server_id, user_id, memory_content, title, context_type, metadata, expires_at, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        memory.serverId,
        memory.userId,
        memory.memoryContent,
        memory.title,
        memory.contextType,
        memory.metadata || {},
        memory.expiresAt,
        vectorStr
      ]
    );

    const row = result.rows[0];
    return {
      id: row.id,
      serverId: row.server_id,
      userId: row.user_id,
      memoryContent: row.memory_content,
      title: row.title,
      contextType: row.context_type,
      metadata: row.metadata,
      expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at)
    };
  }

  async deleteServerMemory(id: string): Promise<void> {
    await this.pool.query('DELETE FROM server_memory WHERE id = $1', [id]);
  }

  async deleteServerMemoriesByType(serverId: string, contextType: string): Promise<number> {
    if (
      typeof serverId !== 'string' ||
      !serverId ||
      typeof contextType !== 'string' ||
      !contextType
    )
      throw new Error('Server and memory type are required');
    const result = await this.pool.query(
      'DELETE FROM server_memory WHERE server_id = $1 AND context_type = $2 AND (expires_at IS NULL OR expires_at > NOW())',
      [serverId, contextType]
    );
    if (result.rowCount == null) throw new Error('Memory deletion count unavailable');
    return result.rowCount;
  }

  async updateServerMemory(
    id: string,
    updates: Partial<Omit<ServerMemory, 'id' | 'createdAt' | 'updatedAt'>>,
    embedding?: number[]
  ): Promise<ServerMemory> {
    const fields: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    if (updates.memoryContent !== undefined) {
      fields.push(`memory_content = $${paramIndex++}`);
      values.push(updates.memoryContent);
    }
    if (updates.title !== undefined) {
      fields.push(`title = $${paramIndex++}`);
      values.push(updates.title);
    }
    if (updates.contextType !== undefined) {
      fields.push(`context_type = $${paramIndex++}`);
      values.push(updates.contextType);
    }
    if (updates.metadata !== undefined) {
      fields.push(`metadata = $${paramIndex++}`);
      values.push(updates.metadata);
    }
    if (updates.expiresAt !== undefined) {
      fields.push(`expires_at = $${paramIndex++}`);
      values.push(updates.expiresAt);
    }
    if (embedding !== undefined) {
      fields.push(`embedding = $${paramIndex++}`);
      values.push(embedding ? this.validateAndBuildVectorStr(embedding) : null);
    }

    values.push(id);
    const result = await this.pool.query(
      `UPDATE server_memory SET ${fields.join(', ')}, updated_at = NOW() WHERE id = $${paramIndex} RETURNING *`,
      values
    );

    const row = result.rows[0];
    return {
      id: row.id,
      serverId: row.server_id,
      userId: row.user_id,
      memoryContent: row.memory_content,
      title: row.title,
      contextType: row.context_type,
      metadata: row.metadata,
      expiresAt: row.expires_at ? new Date(row.expires_at) : undefined,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at)
    };
  }

  // User Preferences
  async getUserPreferences(userId: string): Promise<Record<string, string>> {
    const result = await this.pool.query(
      'SELECT key, value FROM user_preferences WHERE user_id = $1',
      [userId]
    );

    const preferences: Record<string, string> = {};
    for (const row of result.rows) {
      preferences[row.key] = row.value;
    }
    return preferences;
  }

  async getUserPreference(userId: string, key: string): Promise<UserPreference | null> {
    const result = await this.pool.query(
      'SELECT * FROM user_preferences WHERE user_id = $1 AND key = $2',
      [userId, key]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return {
      userId: row.user_id,
      key: row.key,
      value: row.value,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at)
    };
  }

  async setUserPreference(userId: string, key: string, value: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO user_preferences (user_id, key, value)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, key) DO UPDATE SET value = $3, updated_at = NOW()`,
      [userId, key, value]
    );
  }

  async deleteUserPreference(userId: string, key: string): Promise<void> {
    await this.pool.query('DELETE FROM user_preferences WHERE user_id = $1 AND key = $2', [
      userId,
      key
    ]);
  }

  // Conversation History
  // Legacy audit/command path. Model prompt assembly must use getPromptContext.
  async getConversationHistory(
    channelId: string,
    promptHash: string,
    limit = 20
  ): Promise<ConversationMessage[]> {
    const result = await this.pool.query<ConversationMessageRow>(
      `SELECT *
       FROM (
         SELECT *
         FROM conversation_messages
         WHERE channel_id = $1 AND prompt_hash = $2
         ORDER BY created_at DESC
         LIMIT $3
       ) AS recent
       ORDER BY created_at ASC,
         CASE role
           WHEN 'user' THEN 0
           WHEN 'assistant' THEN 1
           ELSE 2
         END`,
      [channelId, promptHash, limit]
    );

    return result.rows.map(row => this.mapConversationMessageRow(row));
  }

  async stageDiscordMessageDeletions(guildId: string, channelId: string, messageIds: string[]) {
    const result = await this.pool.query<{ message_id: string }>(
      'SELECT message_id FROM app_private.stage_discord_message_deletions($1, $2, $3::text[])',
      [guildId, channelId, messageIds]
    );
    return result.rows.map(row => row.message_id);
  }

  async listPendingDiscordMessageDeletions(
    guildId?: string,
    after?: { guild_id: string; channel_id: string; message_id: string }
  ) {
    const result = await this.pool.query<{
      guild_id: string;
      channel_id: string;
      message_id: string;
      conversation_pending: boolean;
      community_pending: boolean;
    }>(
      `SELECT guild_id, channel_id, message_id, conversation_pending, community_pending
       FROM app_private.conversation_message_deletions
       WHERE (conversation_pending OR community_pending)
         AND ($1::text IS NULL OR guild_id = $1)
         AND (guild_id, channel_id, message_id) > ($2, $3, $4)
       ORDER BY guild_id, channel_id, message_id LIMIT 100`,
      [guildId ?? null, after?.guild_id ?? '', after?.channel_id ?? '', after?.message_id ?? '']
    );
    return result.rows;
  }

  async forgetConversationMessages(
    guildId: string,
    channelId: string,
    ids: string[]
  ): Promise<void> {
    await this.pool.query('SELECT app_private.forget_conversation_messages($1,$2,$3::text[])', [
      guildId,
      channelId,
      ids
    ]);
  }

  async getPromptContext(query: PromptContextQuery): Promise<PromptContextResult> {
    const requestedMaxTurns =
      typeof query.maxTurns === 'number' && Number.isFinite(query.maxTurns)
        ? Math.trunc(query.maxTurns)
        : 5;
    const maxTurns = Math.min(Math.max(requestedMaxTurns, 1), 5);

    const requestedMaxAgeMs =
      typeof query.maxAgeMs === 'number' && Number.isFinite(query.maxAgeMs)
        ? Math.trunc(query.maxAgeMs)
        : 30 * 60 * 1000;
    const maxAgeMs = Math.min(Math.max(requestedMaxAgeMs, 60_000), 86_400_000);
    const visibleSource = `NOT EXISTS (SELECT FROM app_private.conversation_message_deletions d
      WHERE d.guild_id = message.guild_id AND d.channel_id = message.channel_id
        AND d.message_id = message.discord_message_id)`;
    // Replies fetch references from Discord. Stored quotations can outlive an edit or deletion.
    // Project before the same-user JSON aggregation and the direct reply read.
    const promptRows =
      '(SELECT id,guild_id,channel_id,user_id,discord_message_id,prompt_hash,role,content,' +
      'reply_to_message_id,reply_to_user_id,NULL::text AS referenced_content,image_summary,' +
      'turn_id,turn_sequence,requester_user_id,prompt_eligible,safety_state,safety_categories,' +
      'created_at FROM conversation_messages)';
    const promptMessage = (row: ConversationMessageRow) => ({
      ...this.mapConversationMessageRow(row),
      referencedContent: null
    });
    if (query.replyToMessageId) {
      const replyResult = await this.pool.query<ReplyPromptContextRow>(
        `WITH RECURSIVE eligible_turns AS (
           SELECT turn_id
           FROM conversation_messages message
           WHERE guild_id = $2
             AND ${visibleSource}
             AND channel_id = $3
             AND prompt_hash = $4
             AND prompt_eligible = TRUE
             AND turn_id IS NOT NULL
             AND created_at >= NOW() - ($6 * INTERVAL '1 millisecond')
           GROUP BY turn_id
           HAVING COUNT(*) FILTER (WHERE turn_sequence = 0 AND role = 'user') = 1
              AND COUNT(*) FILTER (WHERE turn_sequence = 1 AND role = 'assistant') = 1
              AND COUNT(*) = 2
              AND COUNT(DISTINCT requester_user_id) = 1
         ),
         reply_turns AS (
           SELECT seed.turn_id, 1 AS depth
           FROM (
             SELECT message.turn_id
             FROM conversation_messages message
             JOIN eligible_turns eligible ON eligible.turn_id = message.turn_id
             WHERE message.discord_message_id = $1
             ORDER BY message.turn_sequence DESC NULLS LAST
             LIMIT 1
           ) AS seed

           UNION ALL

           SELECT previous.turn_id, reply_turns.depth + 1
           FROM reply_turns
           JOIN conversation_messages current_user_message
             ON current_user_message.turn_id = reply_turns.turn_id
            AND current_user_message.turn_sequence = 0
           JOIN LATERAL (
             SELECT candidate.turn_id
             FROM conversation_messages candidate
             JOIN eligible_turns eligible ON eligible.turn_id = candidate.turn_id
             WHERE candidate.discord_message_id = current_user_message.reply_to_message_id
             ORDER BY candidate.turn_sequence DESC NULLS LAST
             LIMIT 1
           ) AS previous ON TRUE
           WHERE reply_turns.depth < $5
         ),
         selected_turns AS (
           SELECT turn_id, MAX(depth) AS depth
           FROM reply_turns
           GROUP BY turn_id
         ),
         oldest_selected_turn AS (
           SELECT turn_id, depth
           FROM reply_turns
           ORDER BY depth DESC, turn_id
           LIMIT 1
         ),
         blocked_reply_ancestor AS (
           SELECT 1 AS excluded_count
           FROM oldest_selected_turn oldest
           JOIN conversation_messages oldest_user
             ON oldest_user.turn_id = oldest.turn_id
            AND oldest_user.turn_sequence = 0
           JOIN conversation_messages candidate
             ON candidate.guild_id = $2
            AND candidate.channel_id = $3
            AND candidate.prompt_hash = $4
            AND candidate.discord_message_id = oldest_user.reply_to_message_id
           WHERE oldest.depth < $5
             AND oldest_user.reply_to_message_id IS NOT NULL
             AND NOT EXISTS (
               SELECT 1
               FROM eligible_turns eligible
               WHERE eligible.turn_id = candidate.turn_id
             )
           LIMIT 1
         )
         SELECT
           message.*,
           CASE
             WHEN EXISTS (SELECT 1 FROM blocked_reply_ancestor) THEN 1
             ELSE 0
           END AS reply_ancestor_excluded_count,
           CASE
             WHEN EXISTS (SELECT 1 FROM blocked_reply_ancestor)
               THEN 'reply_ancestor_ineligible'
             ELSE NULL
           END AS reply_ancestor_exclusion_reason
         FROM selected_turns
         JOIN ${promptRows} message ON message.turn_id = selected_turns.turn_id
         WHERE message.prompt_eligible = TRUE
         ORDER BY selected_turns.depth DESC, message.turn_sequence ASC`,
        [
          query.replyToMessageId,
          query.guildId,
          query.channelId,
          query.promptHash,
          maxTurns,
          maxAgeMs
        ]
      );

      if (replyResult.rows.length === 0) {
        return {
          messages: [],
          scope: 'none',
          selectedTurnCount: 0,
          excludedTurnCount: 1,
          exclusionReasons: { reply_target_ineligible: 1 }
        };
      }

      const turnIds = new Set(replyResult.rows.map(row => row.turn_id).filter(Boolean));
      const firstReplyRow = replyResult.rows[0];
      const excludedTurnCount = Math.max(
        0,
        Number(firstReplyRow?.reply_ancestor_excluded_count) || 0
      );
      const exclusionReason =
        firstReplyRow?.reply_ancestor_exclusion_reason || 'reply_ancestor_ineligible';
      return {
        messages: replyResult.rows.map(promptMessage),
        scope: 'reply_chain',
        selectedTurnCount: turnIds.size,
        excludedTurnCount,
        exclusionReasons: excludedTurnCount > 0 ? { [exclusionReason]: excludedTurnCount } : {}
      };
    }

    const sameUserResult = await this.pool.query<PromptContextAggregateRow>(
      `WITH scoped_rows AS (
         SELECT message.*
         FROM conversation_messages message
         WHERE message.guild_id = $1
           AND ${visibleSource}
           AND message.channel_id = $2
           AND message.prompt_hash = $3
           AND message.requester_user_id = $4
           AND message.created_at >= NOW() - ($5 * INTERVAL '1 millisecond')

         UNION ALL

         SELECT legacy.*
         FROM conversation_messages legacy
         WHERE legacy.guild_id = $1
           AND legacy.channel_id = $2
           AND legacy.prompt_hash = $3
           AND legacy.turn_id IS NULL
           AND legacy.requester_user_id IS NULL
           AND legacy.role = 'user'
           AND legacy.user_id = $4
           AND legacy.created_at >= NOW() - ($5 * INTERVAL '1 millisecond')
       ),
       candidate_turns AS (
         SELECT
           COALESCE(turn_id::text, 'legacy-row:' || id::text) AS context_key,
           MIN(turn_id::text)::uuid AS turn_id,
           MAX(created_at) AS turn_created_at,
           BOOL_OR(turn_id IS NULL OR safety_state = 'legacy') AS is_legacy,
           BOOL_AND(prompt_eligible) AS all_prompt_eligible,
           BOOL_AND(safety_state IN ('allowed', 'output_repaired', 'quality_repaired'))
             AS all_safety_states_eligible,
           COUNT(*) AS row_count,
           COUNT(*) FILTER (WHERE turn_sequence = 0 AND role = 'user') AS user_row_count,
           COUNT(*) FILTER (WHERE turn_sequence = 1 AND role = 'assistant')
             AS assistant_row_count,
           COUNT(DISTINCT requester_user_id) AS requester_count
         FROM scoped_rows
         GROUP BY COALESCE(turn_id::text, 'legacy-row:' || id::text)
       ),
       classified_turns AS (
         SELECT
           context_key,
           turn_id,
           turn_created_at,
           CASE
             WHEN is_legacy THEN 'legacy'
             WHEN row_count <> 2
               OR user_row_count <> 1
               OR assistant_row_count <> 1
               OR requester_count <> 1
               THEN 'incomplete_or_unpaired'
             WHEN NOT all_prompt_eligible OR NOT all_safety_states_eligible
               THEN 'unsafe_or_ineligible'
             ELSE NULL
           END AS exclusion_reason
         FROM candidate_turns
       ),
       ranked_safe_turns AS (
         SELECT
           context_key,
           turn_id,
           turn_created_at,
           ROW_NUMBER() OVER (ORDER BY turn_created_at DESC, context_key DESC) AS safe_rank
         FROM classified_turns
         WHERE exclusion_reason IS NULL
       ),
       final_classification AS (
         SELECT context_key, turn_id, turn_created_at, exclusion_reason
         FROM classified_turns
         WHERE exclusion_reason IS NOT NULL

         UNION ALL

         SELECT
           context_key,
           turn_id,
           turn_created_at,
           CASE WHEN safe_rank > $6 THEN 'over_limit' ELSE NULL END AS exclusion_reason
         FROM ranked_safe_turns
       ),
       selected_turns AS (
         SELECT context_key, turn_id, turn_created_at
         FROM final_classification
         WHERE exclusion_reason IS NULL
       ),
       selected_messages AS (
         SELECT COALESCE(
           jsonb_agg(
             to_jsonb(message)
             ORDER BY selected.turn_created_at ASC, selected.context_key ASC,
               message.turn_sequence ASC
           ),
           '[]'::jsonb
         ) AS messages
         FROM selected_turns selected
         JOIN ${promptRows} message ON message.turn_id = selected.turn_id
       ),
       exclusion_counts AS (
         SELECT exclusion_reason, COUNT(*)::int AS reason_count
         FROM final_classification
         WHERE exclusion_reason IS NOT NULL
         GROUP BY exclusion_reason
       )
       SELECT
         selected_messages.messages,
         (SELECT COUNT(*)::int FROM selected_turns) AS selected_turn_count,
         COALESCE((SELECT SUM(reason_count)::int FROM exclusion_counts), 0)
           AS excluded_turn_count,
         COALESCE(
           (SELECT jsonb_object_agg(exclusion_reason, reason_count) FROM exclusion_counts),
           '{}'::jsonb
         ) AS exclusion_reasons
       FROM selected_messages`,
      [query.guildId, query.channelId, query.promptHash, query.requesterUserId, maxAgeMs, maxTurns]
    );

    const aggregate = sameUserResult.rows[0];
    const rows = this.parseConversationMessageRows(aggregate?.messages);
    const selectedTurnCount = Math.max(0, Number(aggregate?.selected_turn_count) || 0);
    return {
      messages: rows.map(promptMessage),
      scope: selectedTurnCount > 0 ? 'same_user' : 'none',
      selectedTurnCount,
      excludedTurnCount: Math.max(0, Number(aggregate?.excluded_turn_count) || 0),
      exclusionReasons: this.parseExclusionReasons(aggregate?.exclusion_reasons)
    };
  }

  async storeConversationMessage(
    message: Omit<ConversationMessage, 'id' | 'createdAt'>
  ): Promise<ConversationMessage> {
    const result = await this.pool.query(
      `INSERT INTO conversation_messages (
         guild_id,
         channel_id,
         user_id,
         discord_message_id,
         prompt_hash,
         role,
         content,
         reply_to_message_id,
         reply_to_user_id,
         referenced_content,
         image_summary
       )
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
       WHERE app_private.conversation_write_allowed($1,$2,ARRAY[$4,$8]::text[],$12)
       RETURNING *`,
      [
        message.guildId,
        message.channelId,
        message.userId,
        message.discordMessageId ?? null,
        message.promptHash,
        message.role,
        message.content,
        message.replyToMessageId ?? null,
        message.replyToUserId ?? null,
        message.referencedContent ?? null,
        message.imageSummary ?? null,
        discordSourceCreatedAt(message.discordMessageId)
      ]
    );

    const row = result.rows[0] as ConversationMessageRow;
    if (!row) throw new Error('Conversation source expired or deleted');
    return this.mapConversationMessageRow(row);
  }

  async storeConversationTurn(turn: ConversationTurn): Promise<ConversationMessage[]> {
    if (turn.userMessage.role !== 'user' || turn.assistantMessage.role !== 'assistant') {
      throw new Error('Conversation turns require one user row followed by one assistant row');
    }
    if (turn.requesterUserId !== turn.userMessage.userId) {
      throw new Error('Conversation turn requester must match the user row author');
    }
    if (
      turn.userMessage.guildId !== turn.assistantMessage.guildId ||
      turn.userMessage.channelId !== turn.assistantMessage.channelId ||
      turn.userMessage.promptHash !== turn.assistantMessage.promptHash
    ) {
      throw new Error('Conversation turn rows must share guild, channel, and prompt scope');
    }
    if (
      turn.promptEligible &&
      !['allowed', 'output_repaired', 'quality_repaired'].includes(turn.safetyState)
    ) {
      throw new Error(`Conversation turn safety state ${turn.safetyState} is not prompt eligible`);
    }

    const client = await this.pool.connect();
    const userMessage = { ...turn.userMessage };
    const rows = [userMessage, { ...turn.assistantMessage }];

    let transactionStarted = false;
    try {
      await client.query('BEGIN');
      transactionStarted = true;
      const admission = await client.query<{ allowed: boolean }>(
        'SELECT app_private.conversation_write_allowed($1,$2,$3::text[],$4) AS allowed',
        [
          userMessage.guildId,
          userMessage.channelId,
          rows
            .flatMap(message => [message.discordMessageId, message.replyToMessageId])
            .filter(Boolean),
          turn.sourceCreatedAt ?? discordSourceCreatedAt(userMessage.discordMessageId)
        ]
      );
      if (admission.rows[0]?.allowed !== true) {
        await client.query('COMMIT');
        return [];
      }
      const result = await client.query<ConversationMessageRow>(
        `INSERT INTO conversation_messages (
           guild_id, channel_id, prompt_hash, turn_id, requester_user_id,
           prompt_eligible, safety_state, safety_categories, created_at, turn_sequence,
           user_id, discord_message_id, role, content, reply_to_message_id,
           reply_to_user_id, referenced_content, image_summary
         ) VALUES
           ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, transaction_timestamp(), 0,
            $9, $10, $11, $12, $13, $14, $15, $16),
           ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, transaction_timestamp(), 1,
            $17, $18, $19, $20, $21, $22, $23, $24)
         RETURNING *`,
        [
          userMessage.guildId,
          userMessage.channelId,
          userMessage.promptHash,
          turn.turnId,
          turn.requesterUserId,
          turn.promptEligible,
          turn.safetyState,
          JSON.stringify(turn.safetyCategories),
          ...rows.flatMap(message => [
            message.userId,
            message.discordMessageId ?? null,
            message.role,
            message.content,
            message.replyToMessageId ?? null,
            message.replyToUserId ?? null,
            message.referencedContent ?? null,
            message.imageSummary ?? null
          ])
        ]
      );

      // RETURNING does not guarantee row order.
      const user = result.rows.find(row => row.turn_sequence === 0);
      const assistant = result.rows.find(row => row.turn_sequence === 1);
      if (result.rows.length !== 2 || !user || !assistant) {
        throw new Error('Incomplete conversation turn');
      }

      await client.query('COMMIT');
      return [this.mapConversationMessageRow(user), this.mapConversationMessageRow(assistant)];
    } catch (error) {
      if (transactionStarted) {
        await client.query('ROLLBACK');
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async clearConversationHistory(channelId: string, promptHash?: string): Promise<void> {
    if (promptHash) {
      // Clear history for a specific prompt context in this channel
      await this.pool.query(
        'DELETE FROM conversation_messages WHERE channel_id = $1 AND prompt_hash = $2',
        [channelId, promptHash]
      );
    } else {
      // Clear all history for this channel
      await this.pool.query('DELETE FROM conversation_messages WHERE channel_id = $1', [channelId]);
    }
  }
}
