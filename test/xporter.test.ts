import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import type { Page } from 'playwright';
import { readOwnXPorterFollowers, readXPorterFollowerBatch } from '../scripts/browser/xporter.ts';

test('XPorter resumes across chunks and advances past private accounts without returning them', async () => {
  const rows = Array.from({ length: 205 }, (_, i) => ({
    id: String(i + 1), username: `user_${i + 1}`, followers_count: 100, following_count: 110,
    protected: i === 204 ? undefined : i === 201 || i === 203,
  }));
  const status = {
    startedAt: 123, tweetCount: 200, username: 'Alice', exportMode: 'followers',
    running: false, status: 'complete', completionReason: 'limit_reached',
  };
  const starts = [0, 47, 94, 141, 188, 203, 205];
  const storage = {
    xbot_xporter_owner: { account: '99', startedAt: 123 },
    xporter_export_state: { ...status, totalBatches: starts.length - 1 },
    ...Object.fromEntries(starts.slice(0, -1).map((start, index) => [
      `xporter_tweets_batch_${index}`, rows.slice(start, starts[index + 1]),
    ])),
  };
  const chrome = {
    runtime: {
      async sendMessage(message) {
        if (message.type === 'GET_STATUS') return status;
        assert.equal(message.type, 'RESUME_EXPORT');
        assert.equal(message.extraItems, 200);
        Object.assign(status, { tweetCount: 205, completionReason: 'source_exhausted' });
        Object.assign(storage.xporter_export_state, status);
        return { success: true };
      },
    },
    storage: { local: { async get(key) { return { [key]: storage[key] }; } } },
  };
  const page = {
    evaluate: (fn, argument) => runInNewContext(`(${fn})(argument)`, { chrome, argument }),
  } as Page;
  const checkpoint = { taskId: 'xporter:123', offset: 200, due: 0, done: false };
  const result = await readXPorterFollowerBatch(page, '99', 'alice', checkpoint, () => {});
  assert.deepEqual(Array.from(result.candidates, user => user.userId), ['201', '203', '205']);
  assert.equal(result.scannedCount, 5);
  assert.equal(result.skippedProtected, 2);
  assert.equal(result.candidates[0].following, 110);
  assert.equal(result.nextOffset, 205);
  assert.equal(result.done, true);
  assert.equal(checkpoint.offset, 200);
});

function ownExport(followerCount: number, owner = '99', failed = false) {
  const rows = Array.from({ length: followerCount }, (_, i) => ({ id: String(100 + i), username: `user_${i}`, protected: i === 200 }));
  let status: Record<string, unknown> = { running: false, status: 'idle' };
  const storage: Record<string, unknown> = {};
  const requests: string[] = [];
  function writeExport(count: number) {
    const totalBatches = Math.ceil(count / 50);
    status = { startedAt: 123, tweetCount: count, username: 'owner', userInfo: { id: owner }, exportMode: 'followers',
      running: false, status: failed && count > 200 ? 'error' : 'complete',
      completionReason: count === rows.length ? 'source_exhausted' : 'limit_reached' };
    storage.xporter_export_state = { ...status, totalBatches };
    for (let i = 0; i < totalBatches; i++) storage[`xporter_tweets_batch_${i}`] = rows.slice(i * 50, Math.min((i + 1) * 50, count));
  }
  const chrome = {
    runtime: { async sendMessage(message) {
      if (message.type === 'GET_STATUS') return status;
      requests.push(message.type);
      if (message.type === 'START_EXPORT') {
        assert.equal(message.username, 'owner');
        assert.equal(message.exportMode, 'followers');
        writeExport(Math.min(200, rows.length));
      }
      if (message.type === 'RESUME_EXPORT') writeExport(rows.length);
      return { success: true };
    } },
    storage: { local: {
      async get(key) { return { [key]: storage[key] }; },
      async set(values) { Object.assign(storage, values); },
    } },
  };
  const page = { evaluate: (fn, argument) => runInNewContext(`(${fn})(argument)`, { chrome, argument }) } as Page;
  return { requests, read: () => readOwnXPorterFollowers(page, '99', 'owner', () => {}) };
}

test('own follower export starts fresh and reads private followers past the first batch', async () => {
  const { read, requests } = ownExport(202);
  const followers = await read();
  assert.equal(followers.size, 202);
  assert.equal(followers.get('300'), 'user_200');
  assert.deepEqual(requests, ['SAVE_SETTINGS', 'START_EXPORT', 'RESUME_EXPORT']);
});

test('own follower export accepts a verified empty list and rejects another owner or an incomplete last batch', async () => {
  assert.deepEqual(await ownExport(0).read(), new Map());
  await assert.rejects(ownExport(0, '98').read(), /未确认本账号/);
  await assert.rejects(ownExport(202, '99', true).read(), /未确认本账号/);
});
