import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { receiveFollowEvents, type FollowEvent } from '../scripts/follow/activity-stream.ts';
import { createFollowerRecovery, syncFollowers } from '../scripts/follow/follower-recovery.ts';
import { completedInboundFollows, queueInboundFollow } from '../scripts/follow/inbound-follow.ts';
import { FollowOutbox } from '../src/follow-outbox.ts';
import { FollowStore, type FollowerRelationship } from '../src/follow-store.ts';

const follow = { event_type: 'follow.follow', event_uuid: 'delivery-1', payload: { source: { data: { id: '2', username: 'alice' } }, target: { data: { id: '1' } } } };

test('requests official short backfill and switches to follower sync after a long gap', { timeout: 7000 }, async t => {
  const startedAt = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'], now: startedAt });
  const controller = new AbortController();
  const paths: string[] = [], follows: string[] = [], chats: string[] = [];
  let syncs = 0;

  await receiveFollowEvents(async path => {
    paths.push(path);
    if (paths.length !== 2) return new Response('\r\n');
    const chat = { event_type: 'chat.received', event_uuid: 'chat-1', filter: { user_id: '1' }, payload: { id: 'old', sender_id: '2', conversation_id: '1:2' } };
    const data = [
      follow,
      { ...chat, created_at: new Date(startedAt).toISOString() },
      { ...chat, created_at: new Date().toISOString(), payload: { ...chat.payload, id: 'live' } },
    ];
    return new Response(data.map(event => JSON.stringify({ data: event })).join('\n') + '\n');
  }, controller, event => follows.push(event.eventId), state => {
    if (state !== '连接关注事件流') return;
    if (paths.length === 1) t.mock.timers.setTime(startedAt + 61_000);
    if (paths.length === 2) t.mock.timers.setTime(startedAt + 362_000);
  }, () => {}, event => chats.push(event.messageId), () => {
    if (++syncs === 2) controller.abort();
  });

  assert.deepEqual(paths, ['/stream', '/stream?backfill_minutes=2', '/stream']);
  assert.deepEqual(follows, ['delivery-1']);
  assert.deepEqual(chats, ['live']);
  assert.equal(syncs, 2);
});

test('an app denied backfill reconnects without the option and requests follower sync', { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const paths: string[] = [];
  let syncs = 0;
  await receiveFollowEvents(async path => {
    paths.push(path);
    if (path.includes('backfill_minutes')) throw new Error('X API HTTP 403: GET /stream: unavailable');
    return new Response('\n');
  }, controller, () => {}, undefined, undefined, undefined, () => {
    if (++syncs === 2) controller.abort();
  });
  assert.deepEqual(paths, ['/stream', '/stream?backfill_minutes=1', '/stream']);
  assert.equal(syncs, 2);
});

test('hands off an unavailable Activity stream promptly when browser fallback is enabled', async () => {
  for (const status of [402, 429]) {
    const controller = new AbortController();
    let attempts = 0;
    const failure = new Error(`X API HTTP ${status}: GET /stream`);
    await assert.rejects(receiveFollowEvents(async () => { attempts++; throw failure; }, controller, () => {},
      undefined, undefined, undefined, undefined, true), error => error === failure);
    assert.equal(attempts, 1);
  }
});

test('keeps short API reconnects and hands off after three consecutive interruptions', { timeout: 5000 }, async () => {
  let attempts = 0;
  await assert.rejects(receiveFollowEvents(async () => { attempts++; return new Response('\n'); }, new AbortController(),
    () => {}, undefined, undefined, undefined, undefined, true), /Activity 流连接已结束/);
  assert.equal(attempts, 3);
});

test('serializes and merges reconnects while a follower recovery is in progress', async () => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<AbortSignal>();
  let attempts = 0;
  const recovery = createFollowerRecovery(new AbortController().signal, async signal => {
    if (++attempts === 1) await first.promise;
    else second.resolve(signal);
  }, error => assert.fail(String(error)));
  recovery.request();
  recovery.request();
  recovery.request();
  assert.equal(attempts, 1);
  first.resolve();
  const signal = await second.promise;
  await recovery.close();
  recovery.request();
  assert.equal(attempts, 2);
  assert.equal(signal.aborted, true);
});

function databasePath(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'follower-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accounts = new DatabaseSync(join(dir, 'accounts.sqlite'));
  try { accounts.exec("CREATE TABLE accounts (uuid TEXT UNIQUE); INSERT INTO accounts VALUES ('1'), ('2'), ('5'), ('9')"); }
  finally { accounts.close(); }
  return join(dir, 'following.sqlite');
}

function page(ids: string[], next_token?: string) {
  return { data: ids.map(id => ({ id, username: `user${id}` })), meta: { result_count: ids.length, next_token } };
}

test('builds an account baseline, then recovers additions across pages through the existing queue', async t => {
  const path = databasePath(t);
  const events: FollowEvent[] = [];
  const opts = { accountId: '1', path, signal: new AbortController().signal, onFollow: (event: FollowEvent) => {
    events.push(event);
    queueInboundFollow(event, path);
  } };
  assert.deepEqual(await syncFollowers({ ...opts, fetchPage: async () => page(['2']) }), {
    baseline: true, count: 1, recovered: 0, relationships: { mutual: 0, inbound_only: 0, pending: 0, unknown: 1 },
  });
  const tokens: (string | undefined)[] = [];
  const fetchPage = async (token?: string) => {
    tokens.push(token);
    return token ? page(['3', '4']) : page(['2', '3'], 'next');
  };
  queueInboundFollow({ eventId: 'live-3', accountId: '1', followerId: '3', followerUsername: 'user3' }, path);
  assert.deepEqual(await syncFollowers({ ...opts, fetchPage }), {
    baseline: false, count: 3, recovered: 2, relationships: { mutual: 0, inbound_only: 0, pending: 0, unknown: 3 },
  });
  assert.deepEqual(tokens, [undefined, 'next']);
  assert.deepEqual(events.map(event => [event.eventId, event.followerUsername, event.occurredAt]), [
    ['followers-sync:1:3', 'user3', undefined], ['followers-sync:1:4', 'user4', undefined],
  ]);
  const box = new FollowOutbox(path);
  try { assert.deepEqual(box.pending('1').map(row => row.target_id), ['3', '4']); }
  finally { box.close(); }
  assert.equal((await syncFollowers({ ...opts, fetchPage })).recovered, 0);
  assert.equal((await syncFollowers({ ...opts, accountId: '5', fetchPage })).baseline, true);
});

test('the initial snapshot sends verified relationships through the existing follow and welcome paths', async t => {
  const path = databasePath(t);
  const welcomes: string[] = [];
  const result = await syncFollowers({ accountId: '1', path, signal: new AbortController().signal,
    onFollow: event => { if (queueInboundFollow(event, path).confirmedMutual) welcomes.push(event.followerId); },
    fetchPage: async token => token ? { data: [
      { id: '4', connection_status: ['followed_by', 'follow_request_sent'] }, { id: '5' },
    ], meta: { result_count: 2 } } : { data: [
      { id: '2', connection_status: ['followed_by', 'following'] }, { id: '3', connection_status: ['followed_by'] },
    ], meta: { result_count: 2, next_token: 'next' } },
  });
  assert.deepEqual(result, { baseline: true, count: 4, recovered: 3, relationships: { mutual: 1, inbound_only: 1, pending: 1, unknown: 1 } });
  assert.deepEqual(welcomes, ['2']);
  const box = new FollowOutbox(path);
  try { assert.deepEqual(box.pending('1').map(item => item.target_id), ['3']); }
  finally { box.close(); }
  const store = new FollowStore(path);
  try {
    assert.deepEqual(store.followerSnapshot('1'), new Map([
      ['2', 'mutual'], ['3', 'inbound_only'], ['4', 'pending'], ['5', 'unknown'],
    ]));
    assert.equal(store.status('1', '2'), 'following');
    assert.equal(store.status('1', '4'), 'pending');
    assert.equal(store.followerSnapshot('9'), undefined);
  } finally { store.close(); }
});

test('reconciliation picks up a stored baseline and hands a completed follow-back to welcomes', async t => {
  const path = databasePath(t);
  const store = new FollowStore(path);
  const box = new FollowOutbox(path);
  try {
    store.replaceFollowerSnapshot('1', new Map([['2', 'mutual'], ['3', 'inbound_only']]));
    const opts = { accountId: '1', path, signal: new AbortController().signal, fetchPage: async () => ({ data: [
      { id: '2', connection_status: ['followed_by', 'following'] }, { id: '3', connection_status: ['followed_by'] },
    ], meta: { result_count: 2 } }) };
    const mutual: string[] = [], queued: string[] = [];
    const onFollow = (event: FollowEvent) => {
      const result = queueInboundFollow(event, path);
      if (result.confirmedMutual) mutual.push(event.followerId);
      if (result.queued) queued.push(event.followerId);
    };
    assert.equal((await syncFollowers({ ...opts, onFollow })).baseline, false);
    assert.deepEqual(mutual, ['2']);
    assert.deepEqual(queued, ['3']);
    await syncFollowers({ ...opts, onFollow });
    assert.deepEqual(queued, ['3']);
    assert.equal(box.begin('1', '3'), true);
    box.finish('1', '3', 'done');
    store.record('1', '3', 'pending');
    assert.deepEqual(completedInboundFollows(path), []);
    store.record('1', '3', 'following');
    assert.deepEqual(completedInboundFollows(path).map(item => item.target_id), ['3']);
    assert.equal(queueInboundFollow({ accountId: '1', followerId: '3', followerUsername: '', eventId: 'stale', verifiedRelationship: 'inbound_only' }, path).confirmedMutual, false);
  } finally { box.close(); store.close(); }
});

for (const splitSchema of [false, true]) {
  test(`migrates ${splitSchema ? 'split' : 'ID-only'} snapshots without losing members or empty baselines`, t => {
    const path = databasePath(t);
    const old = new DatabaseSync(path);
    try {
      old.exec(`CREATE TABLE follower_sync (account_id TEXT PRIMARY KEY);
        INSERT INTO follower_sync VALUES ('1'), ('2');
        CREATE TABLE follower_snapshot (account_id TEXT, follower_id TEXT, PRIMARY KEY(account_id, follower_id));
        INSERT INTO follower_snapshot VALUES ('1', '4'), ('1', '5');`);
      if (splitSchema) old.exec(`CREATE TABLE follower_snapshot_relationships (
        account_id TEXT, follower_id TEXT, relationship TEXT, PRIMARY KEY(account_id, follower_id)
      ); INSERT INTO follower_snapshot_relationships VALUES ('1', '4', 'mutual');`);
    } finally { old.close(); }

    const store = new FollowStore(path);
    try {
      assert.deepEqual(store.followerSnapshot('1'), new Map([['4', splitSchema ? 'mutual' : 'unknown'], ['5', 'unknown']]));
      assert.deepEqual(store.followerSnapshot('2'), new Map());
      store.replaceFollowerSnapshot('1', new Map([['4', 'pending']]));
    } finally { store.close(); }

    const migrated = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(migrated.prepare("SELECT name FROM sqlite_master WHERE name IN ('follower_snapshot_relationships', 'follower_sync')").all(), []);
      const rows = migrated.prepare("SELECT follower_id, relationship FROM follower_snapshot WHERE account_id='1'").all();
      assert.deepEqual(rows.map(row => [row.follower_id, row.relationship]), [['4', 'pending']]);
    } finally { migrated.close(); }
    const accounts = new DatabaseSync(join(dirname(path), 'accounts.sqlite'), { readOnly: true });
    try {
      const rows = accounts.prepare('SELECT uuid FROM accounts WHERE follower_baseline_initialized=1 ORDER BY uuid').all();
      assert.deepEqual(rows.map(row => row.uuid), ['1', '2']);
    } finally { accounts.close(); }
  });
}

test('a failed snapshot write rolls back the initialized marker in the account database', t => {
  const path = databasePath(t);
  const store = new FollowStore(path);
  try {
    assert.throws(() => store.replaceFollowerSnapshot('1', new Map([
      ['2', 'mutual'], ['3', 'invalid' as FollowerRelationship],
    ])), /CHECK constraint/);
    assert.equal(store.followerSnapshot('1'), undefined);
  } finally { store.close(); }
  const snapshots = new DatabaseSync(path, { readOnly: true });
  try { assert.deepEqual(snapshots.prepare("SELECT follower_id FROM follower_snapshot WHERE account_id='1'").all(), []); }
  finally { snapshots.close(); }
});

test('incomplete pages and failed dispatch do not advance even an empty baseline', async t => {
  const path = databasePath(t);
  const opts = { accountId: '1', path, signal: new AbortController().signal, onFollow: () => assert.fail('incomplete scan must not dispatch') };
  const empty = await syncFollowers({ ...opts, fetchPage: async () => ({ meta: { result_count: 0 } }) });
  assert.equal(empty.baseline, true);
  assert.deepEqual(empty.relationships, { mutual: 0, inbound_only: 0, pending: 0, unknown: 0 });
  await assert.rejects(syncFollowers({ ...opts, fetchPage: async token => token ? { ...page(['3']), errors: [{ detail: 'partial' }] } : page(['2'], 'next') }), /不完整/);
  await assert.rejects(syncFollowers({ ...opts, fetchPage: async () => page(['2'], 'repeat') }), /游标/);
  const onFollow = () => { throw new Error('outbox unavailable'); };
  await assert.rejects(syncFollowers({ ...opts, fetchPage: async () => page(['2']), onFollow }), /outbox unavailable/);
  const store = new FollowStore(path);
  try { assert.deepEqual(store.followerSnapshot('1'), new Map()); }
  finally { store.close(); }
  assert.equal((await syncFollowers({ ...opts, fetchPage: async () => page(['2']), onFollow: () => {} })).recovered, 1);
});
