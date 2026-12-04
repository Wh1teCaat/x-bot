import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FollowOutbox } from '../src/follow-outbox.ts';

test('deduplicates by account and target, limits each batch and survives interruption', () => {
  const q = new FollowOutbox(':memory:');
  try {
    const entries = Array.from({ length: 25 }, (_, i) => ({ id: String(i + 1), username: `u${i}`, source: 'replies' }));
    assert.equal(q.enqueue('1', entries), 25);
    assert.equal(q.enqueue('1', [{ ...entries[0], source: 'followers' }]), 0);
    assert.equal(q.enqueue('2', [entries[0]]), 1);
    const batch = q.pending('1'); assert.equal(batch.length, 10);
    assert.equal(q.begin('1', batch[0].target_id), true);
    assert.equal(q.begin('1', batch[0].target_id), false);
    q.recover('1');
    assert.equal(q.db.prepare('SELECT status FROM follow_outbox WHERE account_id=? AND target_id=?').get('1', batch[0].target_id).status, 'manual');
    assert.equal(q.pending('1').length, 10);
    q.schedule('1', 12345); assert.equal(q.nextBatch('1'), 12345); assert.equal(q.nextBatch('2'), 0);
  } finally { q.close(); }
});

test('resolves a username-only target without repeating a known numeric target', () => {
  const queue = new FollowOutbox(':memory:');
  try {
    queue.enqueue('1', [{ id: '@alice', username: 'Alice', source: 'reply' }, { id: '2', username: 'ALICE', source: 'followers' }]);
    assert.equal(queue.bindTarget(queue.queued('1', '@alice')!, '2'), undefined);
    assert.deepEqual(queue.pending('1').map(item => item.target_id), ['2']);
    assert.deepEqual(queue.sources('1', '2'), ['followers', 'reply']);
    assert.equal(queue.enqueue('1', [{ id: '@alice', username: 'alice', source: 'second-reply' }]), 0);
    assert.deepEqual(queue.sources('1', '2'), ['followers', 'reply', 'second-reply']);
  } finally { queue.close(); }
});
