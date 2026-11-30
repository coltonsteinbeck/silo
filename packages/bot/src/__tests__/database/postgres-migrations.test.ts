import { describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PostgresAdapter } from '../../database/postgres';

describe('PostgresAdapter migrations', () => {
  test('fails startup when migration discovery or execution fails', async () => {
    const adapter = new PostgresAdapter('postgresql://user:pass@localhost:5432/test_db');
    const missingDirectory = resolve(import.meta.dir, 'missing-migrations-directory');
    (adapter as any).resolveMigrationsDir = () => missingDirectory;

    await expect((adapter as any).runMigrations()).rejects.toThrow();
    expect(adapter.getLastMigrationSummary()).toEqual({
      totalFiles: 0,
      applied: 0,
      skipped: 0,
      baselineMarked: 0,
      succeeded: false
    });

    await adapter.disconnect();
  });

  test('applies and tracks each migration atomically without guessing from already-exists errors', () => {
    const source = readFileSync(resolve(import.meta.dir, '../../database/postgres.ts'), 'utf8');

    expect(source).toContain("await client.query('BEGIN')");
    expect(source).toContain("await client.query('COMMIT')");
    expect(source).toContain("await client.query('ROLLBACK')");
    expect(source).not.toContain('Migration appears already applied');
    expect(source).not.toContain('isAlreadyAppliedMigrationError');
  });

  test('unrelated Supabase keys do not prevent baselining a legacy Silo schema', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'silo-migration-baseline-'));
    const adapter = new PostgresAdapter('postgresql://fixture:fixture@example.invalid/test_db');
    const query = mock(async (sql: string) => {
      if (sql.includes('FROM pg_namespace ns'))
        return {
          rows: [
            {
              table_schema: 'supabase_migrations',
              table_name: 'migrations',
              column_name: 'version',
              readable: true
            }
          ]
        };
      if (sql.includes('AS migration_key')) return { rows: [{ migration_key: 'unrelated' }] };
      if (sql.includes('AS user_memory')) {
        return { rows: [{ user_memory: 'user_memory', server_memory: 'server_memory' }] };
      }
      if (sql === 'LEGACY MIGRATION') throw new Error('Legacy migration was replayed');
      return { rows: [] };
    });
    try {
      writeFileSync(join(directory, '001_legacy.sql'), 'LEGACY MIGRATION');
      writeFileSync(join(directory, '999_forward.sql'), 'FORWARD MIGRATION');
      const fixture = adapter as any;
      fixture.resolveMigrationsDir = () => directory;
      fixture.prepareMigrationTracker = async () => true;
      fixture.assertControlTableSecurity = async () => {};
      fixture.pool.connect = async () => ({ query, release: () => {} });
      await fixture.runMigrations();
      expect(adapter.getLastMigrationSummary()).toMatchObject({
        baselineMarked: 1,
        skipped: 1,
        applied: 1,
        succeeded: true
      });
      expect(query).toHaveBeenCalledWith('FORWARD MIGRATION');
    } finally {
      await adapter.disconnect();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([true, false])(
    'an unreadable secondary ledger matters only while migrations are pending (complete %s)',
    async complete => {
      const directory = mkdtempSync(join(tmpdir(), 'silo-migration-ledgers-'));
      const adapter = new PostgresAdapter('postgresql://fixture:fixture@example.invalid/test_db');
      const migration = '999_forward.sql';
      const query = mock(async (sql: string, values: string[] = []) => {
        if (sql.includes('FROM pg_namespace ns')) {
          const table_schema = values[0];
          const publicLedger = table_schema === 'public';
          return {
            rows: [
              {
                table_schema,
                table_name: 'schema_migrations',
                column_name: publicLedger ? 'filename' : 'version',
                readable: publicLedger
              }
            ]
          };
        }
        if (sql.includes('AS migration_key'))
          return { rows: complete ? [{ migration_key: migration }] : [] };
        return { rows: [] };
      });
      try {
        writeFileSync(join(directory, migration), 'PENDING SQL');
        const fixture = adapter as any;
        fixture.resolveMigrationsDir = () => directory;
        fixture.prepareMigrationTracker = async () => false;
        fixture.assertControlTableSecurity = async () => {};
        fixture.pool.connect = async () => ({ query, release: () => {} });
        if (complete) {
          await fixture.runMigrations();
          expect(query.mock.calls.some(([, args]) => args?.[0] === 'supabase_migrations')).toBe(
            false
          );
          expect(adapter.getLastMigrationSummary()).toMatchObject({ applied: 0, skipped: 1 });
        } else {
          await expect(fixture.runMigrations()).rejects.toThrow(
            'Cannot read the supabase_migrations migration ledger'
          );
          expect(query).not.toHaveBeenCalledWith('PENDING SQL');
        }
      } finally {
        await adapter.disconnect();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  test.each([false, true])(
    'the legacy image rewrite and retry scope share one transaction (%s failure)',
    async failScope => {
      const directory = mkdtempSync(join(tmpdir(), 'silo-migration-companions-'));
      const adapter = new PostgresAdapter('postgresql://fixture:fixture@example.invalid/test_db');
      const rewrite = '20261129180106_validate_image_rejection_evidence.sql';
      const compatibility = '20261129235900_confirm_quota_recovery.sql';
      const scope = '20261130145900_scope_quota_receipt_visibility.sql';
      const provenance = '20261130190000_record_quota_acl_grantors.sql';
      const unrelated = '20261129190000_unrelated_upgrade.sql';
      const commits: string[][] = [];
      let pending: string[] = [];
      const query = mock(async (sql: string, values: string[] = []) => {
        if (sql === 'BEGIN' || sql === 'ROLLBACK') pending = [];
        if (sql === scope && failScope) throw new Error('scope could not be installed');
        if (sql.startsWith('INSERT INTO public.schema_migrations')) pending.push(values[0]!);
        if (sql === 'COMMIT') commits.push(pending);
        return { rows: [] };
      });
      try {
        for (const file of [rewrite, compatibility, scope, provenance, unrelated]) {
          writeFileSync(join(directory, file), file);
        }
        const fixture = adapter as any;
        fixture.resolveMigrationsDir = () => directory;
        fixture.prepareMigrationTracker = async () => true;
        fixture.assertControlTableSecurity = async () => {};
        fixture.pool.connect = async () => ({ query, release: () => {} });
        if (failScope) {
          await expect(fixture.runMigrations()).rejects.toThrow('scope could not be installed');
          expect(commits).toEqual([]);
          expect(query).toHaveBeenCalledWith('ROLLBACK');
        } else {
          await fixture.runMigrations();
          expect(commits).toEqual([[rewrite, compatibility, scope], [unrelated], [provenance]]);
          expect(adapter.getLastMigrationSummary()).toMatchObject({ applied: 5, skipped: 0 });
        }
      } finally {
        await adapter.disconnect();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  test('protects internal migration and ingress tables from Data API roles', () => {
    const adapterSource = readFileSync(
      resolve(import.meta.dir, '../../database/postgres.ts'),
      'utf8'
    );
    const migrationScript = readFileSync(
      resolve(import.meta.dir, '../../../../../scripts/migrate.sh'),
      'utf8'
    );
    for (const source of [adapterSource, migrationScript]) {
      expect(source).toContain('ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY');
      expect(source).toContain('REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC');
      expect(source).toContain('schema_migrations_backend_acl');
      for (const role of ['anon', 'authenticated', 'service_role', 'authenticator']) {
        expect(source).toContain(`'${role}'`);
      }
    }

    const followUpMigration = readFileSync(
      resolve(
        import.meta.dir,
        '../../../../../supabase/migrations/20261011210000_harden_internal_control_tables.sql'
      ),
      'utf8'
    );
    expect(followUpMigration).toContain(
      'ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY'
    );
    expect(followUpMigration).toContain(
      'ALTER TABLE public.assistant_message_ingress ENABLE ROW LEVEL SECURITY'
    );
    expect(followUpMigration).toContain('schema_migrations_backend_acl');
    expect(followUpMigration).toContain('assistant_message_ingress_backend_acl');
    for (const role of ['anon', 'authenticated', 'service_role', 'authenticator']) {
      expect(followUpMigration).toContain(`'${role}'`);
    }
  });

  test('a non-owner runtime verifies an installed tracker boundary without owner-only DDL', async () => {
    const query = mock(async (sql: string) => {
      if (sql.includes('SELECT pg_has_role')) {
        return { rows: [{ can_alter: false }], rowCount: 1 };
      }
      if (sql.includes('AS acl_policy')) {
        return {
          rows: [
            {
              row_security: true,
              api_roles_blocked: true,
              backend_select: true,
              backend_insert: true,
              backend_delete: false,
              acl_policy: true
            }
          ],
          rowCount: 1
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
    const adapter = new PostgresAdapter('postgresql://fixture:fixture@example.invalid/test_db');

    await expect((adapter as any).prepareMigrationTracker({ query })).resolves.toBe(false);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls.map(call => String(call[0])).join('\n')).not.toContain(
      'ALTER TABLE public.schema_migrations'
    );

    await adapter.disconnect();
  });
});
