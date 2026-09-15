import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getPublicQueue } from '../../backend/src/services/queue-reads.js';

function pagedStore() {
  const queue = {
    queueId: 'q-1', orgId: 'org-1', name: 'Main Queue', status: 'OPEN', paused: false,
    padWidth: 3, prefix: 'A-', avgServiceMs: 300000,
  };
  let countCalls = 0;
  return {
    async get(key) {
      if (key.PK === 'Q#q-1' && key.SK === 'META') return queue;
      return null;
    },
    async query(args) {
      if (args.Select !== 'COUNT') throw new Error('unexpected query');
      countCalls += 1;
      if (countCalls === 1) return { items: [], count: 100, nextCursor: { PK: 'Q#q-1', SK: 'cursor-1' } };
      return { items: [], count: 37, nextCursor: null };
    },
  };
}

test('public queue waiting count follows DynamoDB pagination', async () => {
  const result = await getPublicQueue('q-1', { store: pagedStore() });
  assert.equal(result.waitingCount, 137);
  assert.equal(result.avgServiceMinutes, 5);
});
