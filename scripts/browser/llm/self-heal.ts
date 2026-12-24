import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from 'playwright';
import type { PageSnapshot } from './page-snapshot.ts';
import { runLlmBrowserLoop, type LlmClientLike } from './llm-driver.ts';

export type SelfHealCacheEntry = {
  taskKey: string;
  selector: string;
  strategy: string;
  updatedAt: number;
  hits: number;
};

/** 基于 SQLite 的 UI 自愈选择器缓存，用于记录已修复的定位方案。 */
export class SelfHealCache {
  private db: DatabaseSync;

  constructor(path = '.data/loop.sqlite') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=5000');
    this.db.exec(`CREATE TABLE IF NOT EXISTS llm_self_heal_cache (
      task_key TEXT PRIMARY KEY,
      selector TEXT NOT NULL,
      strategy TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      hits INTEGER NOT NULL DEFAULT 0
    )`);
  }

  get(taskKey: string, ttlMs = 7 * 86_400_000, now = Date.now()): SelfHealCacheEntry | undefined {
    const row = this.db.prepare('SELECT task_key, selector, strategy, updated_at, hits FROM llm_self_heal_cache WHERE task_key=?').get(taskKey) as {
      task_key: string; selector: string; strategy: string; updated_at: number; hits: number;
    } | undefined;
    if (!row) return undefined;
    if (now - row.updated_at > ttlMs) {
      this.invalidate(taskKey);
      return undefined;
    }
    this.db.prepare('UPDATE llm_self_heal_cache SET hits = hits + 1 WHERE task_key=?').run(taskKey);
    return {
      taskKey: row.task_key,
      selector: row.selector,
      strategy: row.strategy,
      updatedAt: row.updated_at,
      hits: row.hits + 1,
    };
  }

  set(taskKey: string, selector: string, strategy: string, now = Date.now()) {
    this.db.prepare(`INSERT INTO llm_self_heal_cache (task_key, selector, strategy, updated_at, hits)
      VALUES (?, ?, ?, ?, 0)
      ON CONFLICT(task_key) DO UPDATE SET selector=excluded.selector, strategy=excluded.strategy, updated_at=excluded.updated_at`)
      .run(taskKey, selector, strategy, now);
  }

  invalidate(taskKey: string) {
    this.db.prepare('DELETE FROM llm_self_heal_cache WHERE task_key=?').run(taskKey);
  }

  close() {
    this.db.close();
  }
}

const hardErrorPattern = /熔断|速率限制|HTTP 429|登录或验证|登录账号|账号不一致|暂停|冻结|suspended|PIN|密码错误|24 小时|上限|预留|待核实|身份不匹配|身份发生变化|人机验证|captcha|arkose|verify you are human/i;
const healableErrorPattern = /timeout|遮挡|不可见|不可用|waiting for locator|strict mode violation|intercepts pointer events|无法确认.*主页的数字 ID/i;

/** 严格分级：仅对 UI 定位超时/弹窗遮挡等界面问题返回 true，风控/登录/熔断/业务校验错误一律不自愈。 */
export function isHealableError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof Error && error.name === 'AbortError') return false;
  const message = error instanceof Error ? error.message : String(error);
  if (hardErrorPattern.test(message)) return false;
  if (error instanceof Error && error.name === 'TimeoutError') return true;
  return healableErrorPattern.test(message);
}

export type RunWithSelfHealOptions = {
  enabled: boolean;
  page: Page;
  goal: string;
  guard: () => Promise<void>;
  signal: AbortSignal;
  accountId?: string;
  dataDir?: string;
  maxSteps?: number;
  client?: LlmClientLike;
  model?: string;
  captureSnapshot?: (page: Page) => Promise<PageSnapshot>;
  traceDir?: string | null;
};

/** 确定性操作失败时，按错误分级决定是否由 LLM 执行 1~3 步弹窗清理/界面恢复并重试一次。 */
export async function runWithSelfHeal<T>(options: RunWithSelfHealOptions, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (!options.enabled || !isHealableError(error)) throw error;
    options.signal.throwIfAborted();
    await options.guard();

    const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 240);
    const recovery = await runLlmBrowserLoop({
      page: options.page,
      objective: `原定操作失败，需要清理遮挡弹窗或恢复页面可见状态以便重试。目标：${options.goal}。报错摘要：${reason}。若无法安全恢复请立即返回 fail；恢复就绪后返回 done。`,
      allowedTools: ['click', 'press', 'scroll', 'wait', 'done', 'fail'],
      guard: options.guard,
      signal: options.signal,
      maxSteps: options.maxSteps ?? 3,
      maxDurationMs: 30_000,
      accountId: options.accountId,
      dataDir: options.dataDir,
      taskId: `self-heal-${options.accountId ?? 'anon'}-${Date.now()}`,
      traceDir: options.traceDir,
      client: options.client,
      model: options.model,
      captureSnapshot: options.captureSnapshot,
      extraSystemRules: '你只负责关闭阻碍操作的弹窗/提示条或滚动使目标控件可见，不要代替执行高风险提交，恢复页面后立刻返回 done。',
    });

    if (recovery.status !== 'done') {
      throw error;
    }

    await options.guard();
    return await fn();
  }
}
