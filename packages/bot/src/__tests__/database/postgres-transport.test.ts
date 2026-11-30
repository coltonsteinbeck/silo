import { expect, spyOn, test } from 'bun:test';
import { logger } from '@silo/core';
import { Client } from 'pg';
import {
  assertSessionLeaseTarget,
  getPostgresClientTarget,
  PostgresAdapter,
  resolvePostgresTransport
} from '../../database/postgres';

test('idle pool errors log SQLSTATE without serializing client connection details', async () => {
  const adapter = new PostgresAdapter('postgresql://fixture:fixture@example.invalid/test_db');
  const log = spyOn(logger, 'error').mockImplementation(() => {});
  try {
    adapter.pool.emit(
      'error',
      Object.assign(new Error('connection ended'), {
        code: '57P01',
        client: { password: 'synthetic-diagnostics-fixture' }
      })
    );
    expect(log.mock.calls).toEqual([['Unexpected database pool error', { sqlState: '57P01' }]]);
  } finally {
    log.mockRestore();
    await adapter.disconnect();
  }
});

test('rejects malformed connection URLs without logging their credentials', () => {
  try {
    resolvePostgresTransport('postgresql://fixture:synthetic-password@[invalid-host/silo');
    throw new Error('Malformed URL was accepted');
  } catch (error) {
    expect((error as Error).message).toBe('Invalid PostgreSQL connection URL');
    expect(String(error)).not.toContain('synthetic-password');
  }
});

test('an explicit URL TLS flag overrides the environment default', () => {
  expect(
    resolvePostgresTransport('postgresql://db.example.invalid/silo?ssl=1', false, {
      PGSSLMODE: 'disable'
    }).ssl
  ).toEqual({ rejectUnauthorized: true });
  expect(
    resolvePostgresTransport('postgresql://db.example.invalid/silo?ssl=false', false, {
      PGSSLMODE: 'verify-full'
    }).ssl
  ).toBe(false);
  expect(() =>
    resolvePostgresTransport('postgresql://db.example.invalid/silo?ssl=1&sslmode=disable')
  ).toThrow('requires server certificate verification');
});

test('requires verification for the effective host and checks the effective lease port', () => {
  const transport = resolvePostgresTransport('postgresql:///silo?port=6543', false, {
    PGHOST: 'db.example.pooler.supabase.com'
  });
  expect(transport.ssl).toEqual({ rejectUnauthorized: true });
  const client = new Client(transport);
  expect(getPostgresClientTarget(client)).toMatchObject({
    host: 'db.example.pooler.supabase.com',
    port: 6543,
    database: 'silo'
  });
  expect(() => assertSessionLeaseTarget(client)).toThrow('session-mode pooler');
  expect(() =>
    assertSessionLeaseTarget(
      new Client(
        resolvePostgresTransport('postgresql://db.example.pooler.supabase.com:6543/silo?port=5432')
      )
    )
  ).not.toThrow();
});

test('preserves credentials with a host supplied by the environment or query', () => {
  const password = 'fixture+value';
  const uri = 'postgresql://fixture:' + encodeURIComponent(password) + '@/silo';
  const host = 'db.example.pooler.supabase.com';
  const transport = resolvePostgresTransport(uri, false, { PGHOST: host });
  const configured = new Client(transport);
  expect(getPostgresClientTarget(configured)).toMatchObject({ host, user: 'fixture', password });
  expect(transport.ssl).toEqual({ rejectUnauthorized: true });
  expect(configured.ssl).not.toBe(false);

  const local = new Client(
    resolvePostgresTransport(uri + '?host=db.example.test', false, { PGHOST: host })
  );
  expect(getPostgresClientTarget(local)).toMatchObject({
    host: 'db.example.test',
    user: 'fixture',
    password
  });
  expect(local.ssl).toBe(false);
});

test('rejects certificate settings when the environment explicitly disables TLS', () => {
  expect(() =>
    resolvePostgresTransport('postgresql://db.example.test/silo?sslrootcert=fixture.pem', false, {
      PGSSLMODE: 'disable'
    })
  ).toThrow('certificate settings conflict');
});

test('preserves an explicit PostgreSQL startup role in the settlement target', () => {
  const options = '-c role=fixture_backend';
  const uri = 'postgresql://db.example.test/silo?options=' + encodeURIComponent(options);
  const client = new Client(resolvePostgresTransport(uri));
  expect(getPostgresClientTarget(client).options).toBe(options);
});

test('retains client authentication when serializing the settlement target', () => {
  const client = new Client({
    host: 'db.example.test',
    ssl: { rejectUnauthorized: true, cert: 'fixture-certificate', key: 'fixture-key' }
  });
  expect(JSON.parse(JSON.stringify(client.ssl))).not.toHaveProperty('key');
  expect(JSON.parse(JSON.stringify(getPostgresClientTarget(client))).ssl).toEqual({
    rejectUnauthorized: true,
    cert: 'fixture-certificate',
    key: 'fixture-key'
  });
});

test('enforces verified PostgreSQL TLS and preserves an explicit certificate path', () => {
  const options = resolvePostgresTransport(
    'postgresql://db.example.test/silo?sslmode=require&sslrootcert=local-ca.pem',
    true
  );
  expect(options.ssl).toEqual({ rejectUnauthorized: true });
  const url = new URL(options.connectionString);
  expect(url.searchParams.get('sslmode')).toBe('verify-full');
  expect(url.searchParams.get('sslrootcert')).toBe('local-ca.pem');
});

test('requires verified TLS for hosted Supabase and permits plain local development', () => {
  expect(resolvePostgresTransport('postgresql://db.example.supabase.co/silo').ssl).toEqual({
    rejectUnauthorized: true
  });
  expect(() =>
    resolvePostgresTransport('postgresql://db.example.supabase.co/silo?sslmode=disable')
  ).toThrow('server certificate verification');
  expect(resolvePostgresTransport('postgresql://127.0.0.1/silo').ssl).toBe(false);
});

test('explicit database TLS overrides PGSSLMODE without relaxing URL conflicts', () => {
  const environment = { PGSSLMODE: 'disable' };
  const url = 'postgresql://db.example.test/silo';
  expect(resolvePostgresTransport(url, true, environment).ssl).toEqual({
    rejectUnauthorized: true
  });
  expect(() => resolvePostgresTransport(url + '?sslmode=disable', true, environment)).toThrow(
    'server certificate verification'
  );
});

test.each(['false', '0'])('normalizes ssl=%s to disabled for local PostgreSQL', value => {
  const url = `postgresql://db.example.test/silo?ssl=${value}&sslmode=disable`;
  expect(new Client(resolvePostgresTransport(url)).ssl).toBe(false);
  expect(() =>
    resolvePostgresTransport(`postgresql://db.example.supabase.co/silo?ssl=${value}`)
  ).toThrow('server certificate verification');
});

test('prefers plaintext for a socket without an explicit TLS requirement', () => {
  const socket = 'socket:///var/run/postgresql?db=silo&sslmode=prefer';
  expect(new Client(resolvePostgresTransport(socket)).ssl).toBe(false);
  expect(resolvePostgresTransport(socket, true).ssl).toEqual({ rejectUnauthorized: true });
});

test('requires effective verified TLS when a socket URL contains an empty ssl parameter', () => {
  const socket = 'socket:///var/run/postgresql?db=silo&ssl=';
  expect(new Client(resolvePostgresTransport(socket)).ssl).toBe(false);
  expect(new Client(resolvePostgresTransport(socket, true)).ssl as unknown).toEqual({
    rejectUnauthorized: true
  });
});

test('keeps Unix socket paths out of hosted TCP policy', () => {
  const client = new Client(
    resolvePostgresTransport('postgresql:///silo?host=%2Ftmp%2Ffixture.supabase.co&port=6543')
  );
  expect(client.host).toBe('/tmp/fixture.supabase.co');
  expect(client.ssl).toBe(false);
  expect(() => assertSessionLeaseTarget(client)).not.toThrow();
});

test('keeps encoded values and a literal trailing query value space', () => {
  const client = new Client(
    resolvePostgresTransport('postgresql://db.example.test/silo?user=fixture%2Bname ')
  );
  expect(client.user).toBe('fixture+name ');
});

test('keeps local allow mode plaintext and upgrades a required TLS connection', () => {
  const environment = { PGSSLMODE: 'allow' };
  const uriTransport = resolvePostgresTransport(
    'postgresql://db.example.test/silo?sslmode=allow',
    false,
    environment
  );
  expect(uriTransport.ssl).toEqual({ rejectUnauthorized: true });
  expect(new URL(uriTransport.connectionString).searchParams.get('sslmode')).toBe('verify-full');
  expect(
    new Client(resolvePostgresTransport('postgresql://db.example.test/silo', false, environment))
      .ssl
  ).toBe(false);
  expect(
    resolvePostgresTransport('postgresql://db.example.supabase.co/silo', false, environment).ssl
  ).toEqual({ rejectUnauthorized: true });
  expect(
    resolvePostgresTransport('postgresql://db.example.test/silo', true, environment).ssl
  ).toEqual({ rejectUnauthorized: true });
});

test('uses the effective driver host and honors verified environment TLS', () => {
  expect(
    resolvePostgresTransport('postgresql://local/silo?host=db.example.supabase.co').ssl
  ).toEqual({ rejectUnauthorized: true });
  expect(
    resolvePostgresTransport('postgresql://db.example.test/silo', false, {
      PGSSLMODE: 'verify-full'
    }).ssl
  ).toEqual({ rejectUnauthorized: true });
  expect(
    resolvePostgresTransport('postgresql://dev.example.test/silo', false, { PGSSLMODE: 'disable' })
      .ssl
  ).toBe(false);
});

test('refuses TLS transports when process-wide certificate verification is disabled', () => {
  const environment = { NODE_TLS_REJECT_UNAUTHORIZED: '0' };
  for (const url of [
    'postgresql://db.example.supabase.co/silo',
    'postgresql://db.example.test/silo?sslmode=require',
    'postgresql://db.example.test/silo?sslrootcert=local-ca.pem'
  ]) {
    expect(() => resolvePostgresTransport(url, false, environment)).toThrow(
      'server certificate verification'
    );
  }
  expect(
    resolvePostgresTransport('postgresql://db.example.test/silo', false, environment).ssl
  ).toBe(false);
});

test.each(['?ssl=no-verify', '?sslmode=no-verify'])(
  'rejects insecure TLS URL options %s',
  query => {
    expect(() => resolvePostgresTransport(`postgresql://db.example.test/silo${query}`)).toThrow(
      'server certificate verification'
    );
  }
);
