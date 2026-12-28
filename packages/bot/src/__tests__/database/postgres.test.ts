import { expect, mock, test } from 'bun:test';
import { PostgresAdapter } from '../../database/postgres';

test('history reads and scoped deletes bind the same channel and prompt', async () => {
  const query = mock(async (_sql: string, _params: unknown[]) => ({ rows: [] }));
  const adapter = Object.assign(Object.create(PostgresAdapter.prototype), {
    pool: { query }
  }) as PostgresAdapter;

  await adapter.getConversationHistory('channel', 'prompt', 7);
  await adapter.clearConversationHistory('channel', 'prompt');
  await adapter.clearConversationHistory('channel');

  expect(query.mock.calls).toEqual([
    [
      expect.stringMatching(/WHERE channel_id = \$1 AND prompt_hash = \$2[\s\S]+LIMIT \$3/),
      ['channel', 'prompt', 7]
    ],
    [
      expect.stringMatching(
        /DELETE FROM conversation_messages WHERE channel_id = \$1 AND prompt_hash = \$2/
      ),
      ['channel', 'prompt']
    ],
    [
      expect.stringMatching(/DELETE FROM conversation_messages WHERE channel_id = \$1$/),
      ['channel']
    ]
  ]);
});
