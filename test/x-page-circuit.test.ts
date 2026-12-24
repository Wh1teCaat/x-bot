import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { xTaskResponse } from '../scripts/browser/x-task-response.ts';
import { EXPORTER24_EXTENSION_ID } from '../scripts/browser/exporter24.ts';
import { XPORTER_EXTENSION_ID } from '../scripts/browser/extension-packages.ts';
import type { Page, Response } from 'playwright';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { XPageCircuit } from '../scripts/browser/x-page-circuit.ts';

function taskWindow() {
  const context = new EventEmitter();
  const frame = { page: () => page, url: () => 'https://x.com/example' };
  const page = { context: () => context, mainFrame: () => frame } as unknown as Page;
  const response = (path: string, status = 429, workerUrl = '', navigation = false) => ({
    url: () => new URL(path, 'https://x.com').href, status: () => status, frame: () => frame,
    request: () => ({ serviceWorker: () => workerUrl ? { url: () => workerUrl } : null, isNavigationRequest: () => navigation }),
  } as unknown as Response);
  return { context, page, response };
}

test('only the active task page and corresponding extension operations count', () => {
  const { page, response } = taskWindow();
  const other = taskWindow();
  const path = '/i/api/graphql/id/Followers';
  const worker = `chrome-extension://${XPORTER_EXTENSION_ID}/background/service-worker.js`;
  const oldWorker = `chrome-extension://${EXPORTER24_EXTENSION_ID}/background.js`;
  assert.equal(xTaskResponse(response(path), page, 'qualify'), undefined);
  assert.equal(xTaskResponse(other.response(path), page, 'followers-export'), undefined);
  assert.equal(xTaskResponse(response(path, 429, worker), page, 'followers-export'), 'Followers');
  assert.equal(xTaskResponse(response(path, 429, worker), page, 'search'), undefined);
  assert.equal(xTaskResponse(response(path, 429, oldWorker), page, 'followers-export'), undefined);
  assert.equal(xTaskResponse(response('/i/api/graphql/id/UserByScreenName', 429, oldWorker), page, 'qualify'), undefined);
  assert.equal(xTaskResponse(response('/i/api/graphql/id/UserByScreenName'), page, 'qualify'), 'UserByScreenName');
  assert.equal(xTaskResponse(response('/VogueKorea', 429, '', true), page, 'search'), 'document');
  assert.equal(xTaskResponse(response('/i/api/1.1/followers/list.json'), page, 'followers-export'), 'followers/list.json');
});

test('X page 429 opens a persisted circuit while unrelated responses do not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-page-circuit-'));
  try {
    const file = join(dir, 'loop.sqlite');
    const { context, page, response } = taskWindow();
    const circuit = new XPageCircuit('x:101', file); circuit.attach(page, 'search');
    for (const path of ['https://exporter24.net/a', '/i/api/graphql/id/ViewerBadgeCounts', '/i/api/graphql/id/Followers']) {
      context.emit('response', response(path));
      for (let i = 0; i < 3; i++) context.emit('response', response(path, 503));
    }
    context.emit('response', taskWindow().response('/i/api/graphql/id/UserTweets'));
    assert.equal(circuit.isBlocked(), false);
    context.emit('response', response('/i/api/graphql/id/UserTweets'));
    assert.throws(() => circuit.guard(), /熔断/); circuit.close();
    const restored = new XPageCircuit('x:101', file); assert.equal(restored.isBlocked(), true); restored.close();
    const otherAccount = new XPageCircuit('x:102', file);
    try { assert.equal(otherAccount.isBlocked(), false); otherAccount.checkStartup(); } finally { otherAccount.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only one read-only BitBrowser startup check can recover an expired account circuit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-page-startup-'));
  const file = join(dir, 'loop.sqlite');
  const circuit = new XPageCircuit('x:101', file), other = new XPageCircuit('x:101', file), db = new DatabaseSync(file);
  try {
    const old = new Date(Date.now() - 16 * 60_000).toISOString();
    db.prepare("INSERT INTO circuits VALUES ('x','open','历史全局 429',?)").run(new Date().toISOString());
    db.prepare("INSERT INTO circuits VALUES ('x:101','open','X 页面返回 HTTP 429',?)").run(old);
    db.prepare("INSERT INTO cooldowns VALUES ('x:101',?)").run(Date.now() + 60_000);
    await assert.rejects(circuit.verifyStartup(async () => assert.fail('checked during cooldown')), /正在冷却/);
    db.prepare("UPDATE cooldowns SET next_at=? WHERE scope='x:101'").run(Date.now() - 1000);
    db.exec("CREATE TABLE loop_jobs (id TEXT PRIMARY KEY, status TEXT, owner_pid INTEGER, page_scope TEXT)");
    db.prepare("INSERT INTO loop_jobs VALUES ('run','cooldown',?,'x:101')").run(process.pid);
    assert.throws(() => circuit.checkStartup(), /已有采集任务/);
    db.exec("UPDATE loop_jobs SET page_scope='x:102'");
    await assert.rejects(circuit.verifyStartup(async () => { throw new Error('账号不匹配'); }), /账号不匹配/);
    assert.equal(circuit.isBlocked(), true);
    await circuit.verifyStartup(async () => {
      assert.throws(() => other.guard(), /熔断中/);
      await assert.rejects(other.verifyStartup(async () => assert.fail('concurrent probe')), /正在探测/);
    });
    assert.equal(other.isBlocked(), false);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM cooldown_probes').get()?.count, 0);
  } finally {
    circuit.close(); other.close(); db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh 429 during the startup check keeps the circuit open even if the homepage renders', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-page-startup-'));
  const file = join(dir, 'loop.sqlite');
  const circuit = new XPageCircuit('x:101', file), db = new DatabaseSync(file);
  try {
    const { context, page, response } = taskWindow();
    circuit.attach(page, 'login');
    db.prepare("INSERT INTO circuits VALUES ('x:101','open','X 页面返回 HTTP 429',?)")
      .run(new Date(Date.now() - 16 * 60_000).toISOString());
    await assert.rejects(circuit.verifyStartup(async () => {
      context.emit('response', response('/home', 429, '', true));
    }), /熔断状态已变化/);
    assert.throws(() => circuit.checkStartup(), /正在冷却/);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM cooldown_probes').get()?.count, 0);
  } finally {
    circuit.close(); db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startup reports a viewer rate limit before a generic login verification error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-page-startup-'));
  const circuit = new XPageCircuit('x:101', join(dir, 'loop.sqlite'));
  try {
    const { context, page, response } = taskWindow();
    circuit.attach(page, 'login');
    await assert.rejects(circuit.verifyStartup(async () => {
      context.emit('response', response('/home', 200, '', true));
      context.emit('response', response('https://api.x.com/1.1/graphql/viewer_context.json'));
      throw new Error('无法确认 X 登录');
    }), /正在冷却.*HTTP 429/);
    await assert.rejects(circuit.verifyStartup(async () => assert.fail('retried during cooldown')), /正在冷却/);
  } finally { circuit.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('startup reports a forbidden homepage without opening a rate-limit circuit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-page-startup-'));
  const circuit = new XPageCircuit('x:101', join(dir, 'loop.sqlite'));
  try {
    const { context, page, response } = taskWindow();
    circuit.attach(page, 'login');
    await assert.rejects(circuit.verifyStartup(async () => {
      context.emit('response', response('/home', 403, '', true));
      throw new Error('page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE');
    }), /X 拒绝了首页请求（HTTP 403）/);
    assert.equal(circuit.isBlocked(), false);
  } finally { circuit.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('manual page circuit reset honors the cooldown and keeps stopped jobs resumable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-page-circuit-'));
  mkdirSync(join(dir, '.data'));
  const db = new DatabaseSync(join(dir, '.data', 'loop.sqlite'));
  const cli = () => spawnSync(process.execPath, [resolve('scripts/browser/x-page-circuit-reset.ts'), '101'], { cwd: dir, encoding: 'utf8' });
  try {
    db.exec(`CREATE TABLE circuits (scope TEXT PRIMARY KEY, state TEXT, reason TEXT, updated_at TEXT);
      CREATE TABLE cooldowns (scope TEXT PRIMARY KEY, next_at INTEGER);
      CREATE TABLE loop_jobs (id TEXT PRIMARY KEY, status TEXT, owner_pid INTEGER, page_scope TEXT);
      INSERT INTO loop_jobs VALUES ('run', 'cooldown', NULL, 'x:101');`);
    const now = Date.now();
    db.prepare('INSERT INTO circuits VALUES (?, ?, ?, ?)').run('x:101', 'open', 'X 页面返回 HTTP 429', new Date(now - 16 * 60_000).toISOString());
    db.prepare('INSERT INTO circuits VALUES (?, ?, ?, ?)').run('x:102', 'open', 'X 页面返回 HTTP 429', new Date(now).toISOString());
    db.prepare('INSERT INTO cooldowns VALUES (?, ?)').run('x:101', now + 60_000);
    assert.match(cli().stderr, /冷却尚未到期/);
    db.prepare('UPDATE cooldowns SET next_at=?').run(now - 60_000);
    db.prepare('UPDATE loop_jobs SET owner_pid=?').run(process.pid);
    assert.match(cli().stderr, /存在运行中的采集任务/);
    db.prepare("UPDATE loop_jobs SET page_scope='x:102'").run();
    const result = cli();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(db.prepare("SELECT state FROM circuits WHERE scope='x:101'").get()?.state, 'closed');
    assert.equal(db.prepare("SELECT state FROM circuits WHERE scope='x:102'").get()?.state, 'open');
    assert.equal(db.prepare('SELECT status FROM loop_jobs').get()?.status, 'cooldown');
    assert.equal(db.prepare('SELECT next_at FROM cooldowns').get()?.next_at, now - 60_000);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
