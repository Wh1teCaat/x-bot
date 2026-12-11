import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('inbound follows move ahead of older ordinary tasks and keep FIFO within their priority', () => {
  const q = new FollowOutbox(':memory:');
  try {
    q.enqueue('1', [
      { id: '10', username: 'old', source: 'reply' },
      { id: '11', username: 'promoted', source: 'followers' },
      { id: '12', username: 'inbound', source: 'inbound-follow' },
      { id: '13', username: 'later', source: 'reply' },
    ]);
    const time = q.db.prepare('UPDATE follow_outbox SET updated_at=? WHERE account_id=? AND target_id=?');
    for (const [id, at] of [['10', 1], ['11', 2], ['12', 3], ['13', 4]] as const) time.run(at, '1', id);
    assert.equal(q.enqueue('1', [{ id: '11', username: 'promoted', source: 'inbound-follow' }]), 0);
    assert.deepEqual(q.sources('1', '11'), ['followers', 'inbound-follow']);
    assert.deepEqual(q.pending('1').map(row => [row.target_id, row.priority]), [['11', 1], ['12', 1], ['10', 0], ['13', 0]]);
    const plan = q.db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM follow_outbox WHERE account_id=? AND status='queued'
      ORDER BY priority DESC, updated_at, target_id LIMIT ?`).all('1', 10).map(row => row.detail).join('\n');
    assert.match(plan, /USING INDEX follow_outbox_pending_priority/);
    assert.doesNotMatch(plan, /TEMP B-TREE/);
  } finally { q.close(); }
});

test('numeric target inherits the inbound priority when a username alias is merged', () => {
  const q = new FollowOutbox(':memory:');
  try {
    q.enqueue('1', [{ id: '@alice', username: 'alice', source: 'inbound-follow' }]);
    q.enqueue('1', [{ id: '2', username: 'Alice', source: 'reply' }]);
    assert.equal(q.bindTarget(q.queued('1', '@alice')!, '2'), undefined);
    assert.deepEqual(q.pending('1').map(item => [item.target_id, item.priority]), [['2', 1]]);
    assert.deepEqual(q.sources('1', '2'), ['reply', 'inbound-follow']);
  } finally { q.close(); }
});

test('migrates saved inbound sources and accepts writes from older workers', t => {
  const root = mkdtempSync(join(tmpdir(), 'outbox-priority-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'following.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE follow_outbox (
    account_id TEXT NOT NULL, target_id TEXT NOT NULL, username TEXT NOT NULL, source TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued', updated_at INTEGER NOT NULL, error TEXT, PRIMARY KEY(account_id, target_id)
  ); CREATE TABLE follow_outbox_sources (
    account_id TEXT NOT NULL, target_id TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY(account_id, target_id, source)
  ); INSERT INTO follow_outbox VALUES ('1','2','alice','reply','queued',100,NULL), ('1','3','bob','inbound-follow','queued',110,NULL);
  INSERT INTO follow_outbox_sources VALUES ('1','2','inbound-follow');`);
  const q = new FollowOutbox(path);
  try {
    assert.deepEqual(q.pending('1').map(item => [item.target_id, item.priority]), [['2', 1], ['3', 1]]);
    assert.ok(q.sources('1', '2').includes('reply'));
    assert.deepEqual(q.sources('1', '3'), ['inbound-follow']);
    old.exec(`INSERT INTO follow_outbox VALUES ('1','4','charlie','followers','queued',50,NULL), ('1','5','dora','reply','done',40,NULL);
      INSERT INTO follow_outbox_sources VALUES ('1','4','inbound-follow');`);
    assert.deepEqual(q.pending('1').map(item => [item.target_id, item.priority]), [['4', 1], ['2', 1], ['3', 1]]);
  } finally { q.close(); old.close(); }
});
