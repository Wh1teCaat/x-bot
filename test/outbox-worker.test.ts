import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { FOLLOW_BATCH_INTERVAL_MS, FollowOutbox } from '../src/follow-outbox.ts';
import { withChatPageLock } from '../scripts/follow/account-outbox-lock.ts';

for (const apiEnabled of ['false', 'true']) {
  test(`Outbox dispatches browser follows with X_API_ENABLED=${apiEnabled} and retains the queue if BitBrowser cannot start`, { timeout: 15000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'follow-browser-'));
    const root = join(dir, '.data');
    await mkdir(root);
    const box = new FollowOutbox(join(root, 'following.sqlite'));
    box.enqueue('1', [{ id: '@one', username: 'one', source: 'fans' }]);
    let calls = 0;
    const server = createServer((_req, res) => { calls++; res.end('{}'); });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const chatEntered = Promise.withResolvers<void>(), releaseChat = Promise.withResolvers<void>();
    const chatBusy = withChatPageLock('1', async () => { chatEntered.resolve(); await releaseChat.promise; }, root);
    await chatEntered.promise;
    const started = Date.now();
    const child = spawn(process.execPath, [resolve('scripts/follow/outbox-worker.ts'), '1'], { cwd: dir,
      env: { ...process.env, PORT: String((server.address() as { port: number }).port), X_API_ENABLED: apiEnabled }, stdio: ['ignore', 'pipe', 'pipe'] });
    const exit = new Promise(done => child.once('exit', done));
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    try {
      const deadline = Date.now() + 8000;
      while (!output.includes('浏览器关注本批暂停') && Date.now() < deadline) await new Promise(done => setTimeout(done, 50));
      assert.match(output, /关注执行方式：Playwright 打开目标主页/);
      assert.match(output, /浏览器关注本批暂停/);
      assert.equal(calls, 0);
      assert.equal(box.queued('1', '@one')?.status, 'queued');
      assert.ok(box.nextBatch('1') >= started + FOLLOW_BATCH_INTERVAL_MS);
    } finally {
      releaseChat.resolve(); await chatBusy;
      if (child.exitCode === null) { child.kill('SIGINT'); await exit; }
      box.close();
      await new Promise<void>(done => server.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  });
}
