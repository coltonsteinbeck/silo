// Keep database credentials out of process arguments and verify remote server identities.
import { spawnSync } from 'node:child_process';

import { lookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';

const [target, command, ...args] = process.argv.slice(2);
if (!['psql', 'pg_dump'].includes(command)) throw new Error('Unsupported PostgreSQL client');

async function connectionEnvironment() {
  const url = new URL(process.env.SILO_CLIENT_URL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.hash) {
    throw new Error();
  }
  const env = { ...process.env };
  delete env.SILO_CLIENT_URL;
  for (const name of ['PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE']) delete env[name];
  env.PGHOST = url.hostname.replace(/^\[|\]$/g, '');
  env.PGPORT = url.port || '5432';
  env.PGDATABASE = decodeURIComponent(url.pathname.slice(1)) || 'postgres';
  if (url.username) env.PGUSER = decodeURIComponent(url.username);
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  const options = {
    sslmode: 'PGSSLMODE',
    sslrootcert: 'PGSSLROOTCERT',
    connect_timeout: 'PGCONNECT_TIMEOUT',
    application_name: 'PGAPPNAME',
    sslcert: 'PGSSLCERT',
    sslkey: 'PGSSLKEY'
  };
  for (const [key, value] of url.searchParams) {
    if (!Object.hasOwn(options, key)) throw new Error();
    env[options[key]] = value;
  }
  if (target === 'local') {
    const internal = new Set(
      Object.values(networkInterfaces())
        .flat()
        .filter(entry => entry?.internal)
        .map(entry => entry.address)
    );
    const addresses = await lookup(env.PGHOST, { all: true });
    if (!addresses.length || !addresses.every(entry => internal.has(entry.address)))
      throw new Error();
    env.PGHOSTADDR = (addresses.find(entry => entry.family === 4) ?? addresses[0]).address;
  } else {
    env.PGSSLMODE = 'verify-full';
    env.PGGSSENCMODE = 'disable';
  }
  return env;
}

let env;
try {
  env = await connectionEnvironment();
} catch {
  throw new Error('Invalid PostgreSQL connection settings');
}
const result = spawnSync(command, args, { env, stdio: 'inherit' });
process.exit(result.status ?? 1);
