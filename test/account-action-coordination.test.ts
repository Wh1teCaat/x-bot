import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { waitForAccountAction, withChatPageLock } from '../scripts/follow/account-outbox-lock.ts';

test('waiting for an account action leaves the chat lock and other accounts available', async () => {
  const root = await mkdtemp(join(tmpdir(), 'account-throttle-'));
  const waiting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let now = 1000;
  const options = { root, minMs: 1000, maxMs: 1000, now: () => now };
  let pending: Promise<void> | undefined;
  try {
    await waitForAccountAction('1', options);
    pending = waitForAccountAction('1', { ...options, wait: async ms => {
      assert.equal(ms, 1000); waiting.resolve(); await resume.promise;
    } });
    await waiting.promise;
    let read = false;
    await withChatPageLock('1', async () => { read = true; }, root);
    assert.equal(read, true);
    await waitForAccountAction('2', options);
  } finally {
    now = 2000; resume.resolve(); await pending;
    await rm(root, { recursive: true, force: true });
  }
});

test('a long follow action can overlap a later DM action while their starts remain paced', async () => {
  const root = await mkdtemp(join(tmpdir(), 'account-overlap-'));
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const order: string[] = [];
  let now = 1000;
  const options = { root, minMs: 1000, maxMs: 1000, now: () => now };
  const follow = (async () => {
    await waitForAccountAction('1', options);
    order.push('follow started'); started.resolve();
    await release.promise; order.push('follow finished');
  })();
  try {
    await started.promise;
    now = 2000;
    await withChatPageLock('1', async () => {
      await waitForAccountAction('1', options); order.push('DM started');
    }, root);
    assert.deepEqual(order, ['follow started', 'DM started']);
  } finally { release.resolve(); await follow; await rm(root, { recursive: true, force: true }); }
});

test('action timing persists between calls and uses the configured random interval', async () => {
  const root = await mkdtemp(join(tmpdir(), 'account-timing-'));
  let now = 1000;
  const waits: number[] = [];
  const options = { root, minMs: 500, maxMs: 1000, now: () => now, wait: async (ms: number) => { waits.push(ms); now += ms; } };
  try {
    await waitForAccountAction('1', { ...options, random: () => 0 });
    now = 1200;
    await waitForAccountAction('1', { ...options, random: () => 0.999 });
    await waitForAccountAction('1', options);
    assert.deepEqual(waits, [300, 1000]);
    const aborted = new AbortController(); aborted.abort();
    await assert.rejects(waitForAccountAction('1', { ...options, signal: aborted.signal }), { name: 'AbortError' });
    await assert.rejects(waitForAccountAction('../1', options), /账号 ID/);
    await assert.rejects(waitForAccountAction('1', { ...options, maxMs: 1 }), /操作间隔/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('concurrent processes share an account throttle without holding a lock through actions', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'account-process-throttle-'));
  const module = pathToFileURL(resolve('scripts/follow/account-outbox-lock.ts')).href;
  const code = `import { waitForAccountAction } from ${JSON.stringify(module)};
    await waitForAccountAction('1', { root: process.argv[1], minMs: 150, maxMs: 150 });
    process.stdout.write(String(Date.now()));`;
  try {
    const results = await Promise.all(Array.from({ length: 3 }, () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, root])));
    const times = results.map(result => Number(result.stdout)).sort((a, b) => a - b);
    assert.ok(times[1] - times[0] >= 145);
    assert.ok(times[2] - times[1] >= 145);
  } finally { await rm(root, { recursive: true, force: true }); }
});
