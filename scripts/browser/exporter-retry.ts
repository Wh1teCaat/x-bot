import type { DatabaseSync } from 'node:sqlite';

const EXPORTER24_LOOKUP_DELAYS = [1, 5, 10, 15].map(minutes => minutes * 60_000);
export type Exporter24LookupRetry = { username: string; attempts: number; nextAt: number | null };

export function rateLimitDeadline(headers: Record<string, string>, now = Date.now()) {
  const retry = headers['retry-after']?.trim();
  const after = retry && /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry || '');
  const reset = Number(headers['x-rate-limit-reset']) * 1000;
  return Math.max(now + 900_000, ...[after, reset].filter(t => Number.isSafeInteger(t) && t <= 8.64e15));
}

/** 同一位候选人连续失败时延后处理，直到四次延迟重试都用完。 */
export function nextExporter24LookupRetry(username: string, previous?: Exporter24LookupRetry, now = Date.now(), error?: ExporterTransientError): Exporter24LookupRetry {
  const attempts = (previous?.username === username ? previous.attempts : 0) + 1;
  const delay = EXPORTER24_LOOKUP_DELAYS[attempts - 1];
  const limited = error?.status === 429 || /429|rate.?limit|too many requests|限流|速率受限/i.test(error?.message ?? '');
  const deadline = limited ? Math.max(now + 900_000, error?.retryAt ?? 0) : 0;
  return { username, attempts, nextAt: delay ? Math.max(now + delay, deadline) : null };
}

/** exporter 故障与 X 熔断分开记录；等待期与次数跨进程、重启保留。 */
export class ExporterRetry {
  private db: DatabaseSync;
  private scope: string;
  private now: () => number;
  private random: () => number;
  constructor(db: DatabaseSync, scope: string, now = Date.now, random = Math.random) {
    this.db = db; this.scope = scope; this.now = now; this.random = random;
    db.exec(`CREATE TABLE IF NOT EXISTS exporter_retry (
      scope TEXT PRIMARY KEY, attempts INTEGER NOT NULL, next_at INTEGER NOT NULL, state TEXT NOT NULL
    )`);
  }
  get() { return this.db.prepare('SELECT attempts,next_at,state FROM exporter_retry WHERE scope=?').get(this.scope) as { attempts: number; next_at: number; state: string } | undefined; }
  success() { this.db.prepare('DELETE FROM exporter_retry WHERE scope=?').run(this.scope); }
  clearExhausted() {
    return Boolean(this.db.prepare("DELETE FROM exporter_retry WHERE scope=? AND state='manual' AND attempts>=4").run(this.scope).changes);
  }
  stop() { this.db.prepare("INSERT INTO exporter_retry VALUES(?,0,0,'manual') ON CONFLICT(scope) DO UPDATE SET next_at=0,state='manual'").run(this.scope); }
  fail() {
    const prior = this.get();
    const attempts = (prior?.attempts || 0) + 1;
    const state = attempts >= 4 ? 'manual' : 'waiting';
    const base = Math.min(15 * 60_000, 5 * 60_000 * attempts);
    const next = state === 'manual' ? 0 : this.now() + base + Math.floor(this.random() * base * 0.1);
    this.db.prepare('INSERT INTO exporter_retry VALUES(?,?,?,?) ON CONFLICT(scope) DO UPDATE SET attempts=excluded.attempts,next_at=excluded.next_at,state=excluded.state').run(this.scope, attempts, next, state);
    return { attempts, next, state };
  }
  async run<T>(fn: () => Promise<T>, options: { guard: () => void | Promise<void>; safeToRetry?: () => Promise<boolean>; sleep?: (ms: number) => Promise<void> }): Promise<T> {
    const sleep = options.sleep || (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
    for (;;) {
      const current = this.get();
      if (current?.state === 'manual') {
        if (current.attempts >= 4) throw new ExporterRetryExhaustedError();
        throw new ExporterError('exporter24 上次遇到登录、额度或任务状态异常，仍处于人工检查状态', false);
      }
      while (current && current.next_at > this.now()) {
        await options.guard();
        await sleep(Math.min(30_000, current.next_at - this.now()));
      }
      await options.guard();
      try {
        const result = await fn();
        this.success();
        return result;
      } catch (error) {
        // X 的 guard 优先，绝不能把 X 熔断包装为 exporter 故障。
        await options.guard();
        if (!isRetryableExporterError(error)) { console.error(`exporter24 原始错误：${error instanceof Error ? error.message : String(error)}`); this.stop(); throw new ExporterError('exporter24 需要人工检查登录、额度或任务状态', false, error); }
        if (options.safeToRetry && !await options.safeToRetry()) { this.stop(); throw new ExporterError('无法确认 exporter24 任务已停止，请人工检查后恢复', false, error); }
        console.warn(`exporter24 暂时错误：${String(error?.message || error).split('\n', 1)[0]}`);
        const next = this.fail();
        if (next.state === 'manual') throw new ExporterRetryExhaustedError(error);
        console.log(`exporter24 暂时不可用，第 ${next.attempts} 次退避至 ${new Date(next.next).toLocaleString('zh-CN', { hour12: false })}。`);
      }
    }
  }
}

export class ExporterError extends Error {
  readonly source = 'exporter';
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean, cause?: unknown) { super(message, { cause }); this.retryable = retryable; }
}

export class ExporterRetryExhaustedError extends ExporterError {
  constructor(cause?: unknown) {
    super('exporter24 重试次数已耗尽，需要人工检查', false, cause);
  }
}

/** 调用方确认可退避的扩展错误不依赖报错文案判断。 */
export class ExporterTransientError extends Error {
  readonly status?: number;
  readonly retryAt?: number;
  constructor(message: string, cause?: unknown, status?: number, retryAt?: number) { super(message, { cause }); this.name = 'ExporterTransientError'; this.status = status; this.retryAt = retryAt; }
}

/** 只对可识别的限流和暂时错误重试，登录、认证、额度及身份异常交人工检查。 */
export function isRetryableExporterError(error: any): boolean {
  if (error instanceof ExporterTransientError) return true;
  const message = String(error?.message || '');
  if (/登录|login|sign.?in|额度|quota|credit|captcha|验证|权限|unauthori[sz]ed|forbidden|身份不匹配|版本不支持/i.test(message)) return false;
  return error?.status === 429 || error?.status >= 500 || ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(error?.code) || /429|rate.?limit|too many|try again|限流|速率受限|超时|timeout|timed out|未完成本批|未返回关注\/粉丝数/i.test(message);
}

export function isResultCardTimeout(error: unknown) {
  return error instanceof Error && error.name === 'TimeoutError' && !('status' in error)
    && /^locator\.waitFor: Timeout/.test(error.message);
}

/** 仅恢复最近一轮同账号、同博主、同筛选选项的只读补查。 */
export function resumableExporterLookup(db: DatabaseSync, account: string, blogger: string, language: string | undefined, evaluate: boolean) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get()) return;
  const row = db.prepare(`SELECT id,status,stage,state FROM runs
    WHERE json_valid(state) AND json_extract(state,'$.followAccountId')=?
      AND json_extract(state,'$.phase')='replies' AND json_extract(state,'$.singlePost')=0
    ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get(account);
  if (!row || row.status !== 'failed' || row.stage !== 'qualify') return;
  const saved = JSON.parse(String(row.state));
  if (saved.version !== 5 || saved.blogger?.toLowerCase() !== blogger.toLowerCase() ||
      saved.options?.language !== (language ?? null) || saved.options?.evaluate !== evaluate ||
      !saved.exporterLookupRetry?.username || !saved.exporterLookupRetry.attempts) return;
  return String(row.id);
}
