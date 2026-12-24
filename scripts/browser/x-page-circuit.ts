import { xTaskResponse, type XPageTask } from './x-task-response.ts';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BrowserContext, Page, Response } from 'playwright';
import { ResilienceStore } from '../loop/resilience.ts';
import { hasActivePageJob, X_PAGE_COOLDOWN_MS } from './x-page-scope.ts';

const STARTUP_PROBE_LEASE_MS = 90_000;
type CircuitRecord = { state: string; reason: string | null; updated_at: string };

/** 在同一账号的浏览器和采集调度器之间共享 X 页面熔断。 */
export class XPageCircuit {
  private db: DatabaseSync;
  private resilience: ResilienceStore;
  private failures = 0;
  private context?: BrowserContext;
  private listener?: (response: Response) => void;
  private loginFailure?: 403 | 429;
  private scope: string;
  constructor(scope: string, path = '.data/loop.sqlite') {
    this.scope = scope;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=10000');
    this.resilience = new ResilienceStore(this.db);
    this.db.exec(`CREATE TABLE IF NOT EXISTS cooldowns (scope TEXT PRIMARY KEY, next_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cooldown_probes (
        scope TEXT PRIMARY KEY, token TEXT NOT NULL, lease_until INTEGER NOT NULL, invalidated INTEGER NOT NULL DEFAULT 0
      )`);
  }
  attach(page: Page, task: XPageTask) {
    this.detach();
    this.context = page.context();
    this.listener = response => {
      try {
        const operation = xTaskResponse(response, page, task);
        if (!operation) return;
        const status = response.status();
        if (task === 'login' && (status === 429 || status === 403 && operation === 'document')) this.loginFailure = status;
        if (status === 429) this.recordPageLimit(`X 页面返回 HTTP 429（${operation}）`);
        else if (status >= 500) { if (++this.failures >= 3) this.resilience.open(this.scope, 'X 页面请求连续出现服务端错误'); }
        else if (status < 400) this.failures = 0;
      } catch { /* 与页面状态无关的请求忽略 */ }
    };
    this.context.on('response', this.listener);
  }
  detach() {
    if (this.listener) this.context?.off('response', this.listener);
    this.context = undefined;
    this.listener = undefined;
    this.failures = 0;
    this.loginFailure = undefined;
  }
  private blockedCircuit() {
    return this.db.prepare("SELECT state, reason, updated_at FROM circuits WHERE scope=? AND state IN ('open','half_open')").get(this.scope) as CircuitRecord | undefined;
  }
  isBlocked() { return !!this.blockedCircuit(); }
  guard() {
    if (this.isBlocked()) throw new Error('X 页面熔断中，停止页面操作并等待恢复');
  }
  /** 尚在冷却或已有恢复任务时，在启动浏览器之前结束。 */
  checkStartup() {
    const circuit = this.blockedCircuit();
    if (!circuit) return;
    const cooldown = this.db.prepare("SELECT next_at FROM cooldowns WHERE scope=?").get(this.scope);
    const nextAt = Math.max(Number(cooldown?.next_at ?? 0), (Date.parse(circuit.updated_at) || 0) + X_PAGE_COOLDOWN_MS);
    if (nextAt > Date.now()) {
      throw new Error(`本地 X 页面熔断正在冷却（${circuit.reason || '原因未记录'}），${new Date(nextAt).toLocaleString()} 后可探测恢复`);
    }
    const probe = this.db.prepare("SELECT 1 FROM cooldown_probes WHERE scope=? AND lease_until>?").get(this.scope, Date.now());
    if (probe) throw new Error('已有其他启动正在探测 X 页面恢复');
    if (hasActivePageJob(this.db, this.scope, ['cooldown'])) throw new Error('该账号已有采集任务负责 X 页面冷却恢复，请等待其探测结果');
    return circuit;
  }
  recordPageLimit(reason = 'X 页面显示速率限制') { this.resilience.open(this.scope, reason); }

  private async verifyLoginPage(verify: () => Promise<void>) {
    try { await verify(); }
    catch (error) {
      if (this.loginFailure === 429) this.checkStartup();
      if (this.loginFailure === 403 && error instanceof Error && /ERR_HTTP_RESPONSE_CODE_FAILURE|HTTP 403/.test(error.message)) {
        throw new Error('X 拒绝了首页请求（HTTP 403），请在 X 浏览器检查账号访问状态', { cause: error });
      }
      throw error;
    }
  }

  /** 允许唯一的只读首页检查探测已到期的熔断，成功后恢复页面操作。 */
  async verifyStartup(verify: () => Promise<void>, onProbe: () => void = () => {}) {
    const token = randomUUID();
    this.db.exec('BEGIN IMMEDIATE');
    let circuit: CircuitRecord | undefined;
    try {
      circuit = this.checkStartup();
      if (circuit) {
        this.db.prepare(`INSERT INTO cooldown_probes(scope,token,lease_until,invalidated) VALUES (?,?,?,0)
          ON CONFLICT(scope) DO UPDATE SET token=excluded.token,lease_until=excluded.lease_until,invalidated=0`)
          .run(this.scope, token, Date.now() + STARTUP_PROBE_LEASE_MS);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }

    if (!circuit) {
      await this.verifyLoginPage(verify);
      if (this.loginFailure === 429) this.checkStartup();
      this.guard();
      return;
    }
    try {
      onProbe();
      await this.verifyLoginPage(verify);
      const result = this.db.prepare(`UPDATE circuits SET state='closed',updated_at=?
        WHERE scope=? AND state=? AND updated_at=? AND reason IS ?
        AND EXISTS (SELECT 1 FROM cooldown_probes WHERE scope=circuits.scope AND token=? AND lease_until>? AND invalidated=0)`)
        .run(new Date().toISOString(), this.scope, circuit.state, circuit.updated_at, circuit.reason, token, Date.now());
      if (!result.changes) throw new Error('X 页面恢复探测期间熔断状态已变化，请重新检查');
    } finally {
      this.db.prepare("DELETE FROM cooldown_probes WHERE scope=? AND token=?").run(this.scope, token);
    }
  }
  close() { this.detach(); this.db.close(); }
}
