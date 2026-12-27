// Bun --no-env-file, disposable pgvector database with Silo migrations applied.
// Only temporary tables. Counts PostgreSQL response bytes, excluding client uploads.
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Socket } from 'node:net';
import { Client } from 'pg';
import { PostgresAdapter } from '../../database/postgres';

const target = new URL(process.env.SILO_REGRESSION_DATABASE_URL ?? 'about:blank');
if (
  !/^postgres(ql)?:$/.test(target.protocol) ||
  target.hostname !== '127.0.0.1' ||
  !target.port ||
  target.search ||
  target.hash ||
  !/^\/silo_regression_[a-f0-9]{32}$/.test(target.pathname)
)
  throw new Error('Expected a disposable loopback regression database');

const socket = new Socket();
const client = new Client({ connectionString: target.href, stream: () => socket, ssl: false });
const db = Object.create(PostgresAdapter.prototype) as PostgresAdapter;
Object.defineProperty(db, 'pool', { value: client });
await client.connect();
try {
  await client.query(`
    CREATE TEMP TABLE user_memory AS SELECT * FROM public.user_memory WITH NO DATA;
    CREATE TEMP TABLE server_memory AS SELECT * FROM public.server_memory WITH NO DATA;
    INSERT INTO pg_temp.user_memory
      (id,user_id,memory_content,context_type,metadata,expires_at,created_at,updated_at,embedding)
    SELECT md5(i::text)::uuid, 'user', 'A red comet with a bright tail was seen from platform '||i,
      'preference','{}','2099-01-01','2026-01-01'::timestamp-i*interval '1 minute','2026-01-01',
      ARRAY(SELECT sin(j*0.047+i)::real/20 FROM generate_series(1,1536) j)::vector
    FROM generate_series(1,50) i;
    INSERT INTO pg_temp.server_memory
      (id,user_id,memory_content,context_type,metadata,expires_at,created_at,updated_at,server_id,title,embedding)
    SELECT md5(id::text)::uuid,user_id,memory_content,'fact',metadata,NULL,created_at,updated_at,
      'guild','Comet',embedding FROM pg_temp.user_memory;
  `);
  const vector = Array.from({ length: 1536 }, (_, j) => Math.sin((j + 1) * 0.047 + 12) / 20);
  const reads = {
    userList: () => db.getUserMemories('user'),
    serverList: () => db.getServerMemories('guild'),
    userSearch: () => db.searchUserMemoriesByEmbedding('user', vector, undefined, 12),
    serverSearch: () => db.searchServerMemoriesByEmbedding('guild', vector, undefined, 12)
  };
  for (const [name, read] of Object.entries(reads)) {
    const times = [];
    for (let i = 0; i < 6; i++) {
      const before = socket.bytesRead;
      const start = performance.now();
      const rows = await read();
      if (i) times.push(performance.now() - start);
      if (rows.length !== (name.endsWith('List') ? 50 : 12))
        throw new Error('Unexpected row count');
      if (i === 5)
        console.info({
          name,
          bytes: socket.bytesRead - before,
          medianMs: times.sort((a, b) => a - b)[2],
          fingerprint: createHash('sha256').update(JSON.stringify(rows)).digest('hex')
        });
    }
  }
} finally {
  await client.end();
}
