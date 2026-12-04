import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { FollowOutbox } from '../src/follow-outbox.ts';
import { withChatPageLock, waitForAccountAction } from '../scripts/follow/account-outbox-lock.ts';

for (const status of [429, 402]) test(`worker preserves the queue after HTTP ${status}`, { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'follow-queue-'));
  await mkdir(join(dir, '.data'));
  const dbPath = join(dir, '.data/following.sqlite');
  const box = new FollowOutbox(dbPath);
  box.enqueue('1', [{ id: '2', username: 'one', source: 'reply' }, { id: '3', username: 'two', source: 'fans' }, { id: '4', username: 'three', source: 'fans' }]);
  box.close();
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    res.setHeader('Content-Type', 'application/json');
    if (calls === 1) res.end(JSON.stringify({ data: { following: true } }));
    else { res.statusCode = status; res.end(JSON.stringify({ error: 'request rejected' })); }
  });
  await new Promise<void>(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  const port = (server.address() as { port: number }).port;
  const child = spawn(process.execPath, [resolve('scripts/follow/outbox-worker.ts'), '1'], { cwd: dir, env: { ...process.env, PORT: String(port), X_API_ENABLED: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let warnings = '';
  child.stderr.on('data', chunk => { warnings += String(chunk); });
  const exit = new Promise(resolvePromise => child.once('exit', resolvePromise));
  try {
    const deadline = Date.now() + 8000;
    while (calls < 2 && Date.now() < deadline) await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
    assert.equal(calls, 2);
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
    assert.doesNotMatch(warnings, /浏览器关注本批暂停/);
    const verify = new FollowOutbox(dbPath);
    try {
      const rows = verify.db.prepare('SELECT target_id,status FROM follow_outbox ORDER BY target_id').all();
      assert.deepEqual(rows.map(row => [row.target_id, row.status]), [['2', 'done'], ['3', 'queued'], ['4', 'queued']]);
      assert.ok(verify.nextBatch('1') > Date.now());
    } finally { verify.close(); }
  } finally {
    if (child.exitCode === null) { child.kill('SIGINT'); await exit; }
    await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('stopping a follow worker during throttle wait preserves an unsent target in the queue', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'follow-throttle-abort-'));
  const root = join(dir, '.data');
  await mkdir(root);
  const box = new FollowOutbox(join(root, 'following.sqlite'));
  box.enqueue('1', [{ id: '2', username: 'one', source: 'fans' }]);
  await waitForAccountAction('1', { root, minMs: 60_000, maxMs: 60_000 });
  let calls = 0;
  const server = createServer((_req, res) => { calls++; res.end('{}'); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const child = spawn(process.execPath, [resolve('scripts/follow/outbox-worker.ts'), '1'], { cwd: dir,
    env: { ...process.env, PORT: String((server.address() as { port: number }).port), X_API_ENABLED: 'true' }, stdio: 'ignore' });
  const exit = new Promise(done => child.once('exit', done));
  const status = () => box.db.prepare("SELECT status FROM follow_outbox WHERE account_id='1' AND target_id='2'").get()?.status;
  try {
    const deadline = Date.now() + 5000;
    while (status() !== 'processing' && Date.now() < deadline) await new Promise(done => setTimeout(done, 20));
    assert.equal(status(), 'processing');
    child.kill('SIGINT'); await exit;
    assert.equal(calls, 0);
    assert.equal(status(), 'queued');
  } finally {
    if (child.exitCode === null) { child.kill('SIGTERM'); await exit; }
    box.close();
    await new Promise<void>(done => server.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('default browser worker attempts the script directly without querying or following through API', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'follow-browser-'));
  await mkdir(join(dir, '.data'));
  const box = new FollowOutbox(join(dir, '.data/following.sqlite'));
  box.enqueue('1', [{ id: '@one', username: 'one', source: 'fans' }]);
  box.close();
  let calls = 0;
  const server = createServer((_req, res) => { calls++; res.end('{}'); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const chatEntered = Promise.withResolvers<void>(), releaseChat = Promise.withResolvers<void>();
  const chatBusy = withChatPageLock('1', async () => { chatEntered.resolve(); await releaseChat.promise; }, join(dir, '.data'));
  await chatEntered.promise;
  const child = spawn(process.execPath, [resolve('scripts/follow/outbox-worker.ts'), '1'], { cwd: dir,
    env: { ...process.env, PORT: String((server.address() as { port: number }).port), X_API_ENABLED: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = new Promise(done => child.once('exit', done));
  let output = '';
  child.stdout.on('data', chunk => { output += String(chunk); });
  child.stderr.on('data', chunk => { output += String(chunk); });
  try {
    const deadline = Date.now() + 8000;
    while (!output.includes('浏览器关注本批暂停') && Date.now() < deadline) await new Promise(done => setTimeout(done, 50));
    assert.match(output, /关注执行方式：Playwright/);
    assert.match(output, /浏览器关注本批暂停/);
    assert.equal(calls, 0);
    const verify = new FollowOutbox(join(dir, '.data/following.sqlite'));
    try { assert.equal(verify.queued('1', '@one')?.status, 'queued'); } finally { verify.close(); }
  } finally {
    releaseChat.resolve(); await chatBusy;
    if (child.exitCode === null) { child.kill('SIGINT'); await exit; }
    await new Promise<void>(done => server.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  }
});
