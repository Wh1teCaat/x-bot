/** 衔接单轮任务、持久化队列和 X 限流冷却。 */
import { EventWorkQueue } from './event-work-queue.ts';
import type { SetTimer, ClearTimer } from './event-work-queue.ts';
import type { DatabaseSync } from 'node:sqlite';
import { hasActivePageJob, hasTable, X_PAGE_COOLDOWN_MS } from '../browser/x-page-scope.ts';
import { RateLimitCooldown, SqliteCooldownStore } from './rate-limit-cooldown.ts';
import type { Exporter24LookupRetry } from '../browser/exporter-retry.ts';

type RunRow = { id: string; status: string; stage: string; state: string; pid?: number | null };
type JobRow = { id: string; status: string; owner_pid: number | null; attempts: number };
type CircuitRow = { state: string; updated_at: string };

function pendingExporterLookup(row?: RunRow): Exporter24LookupRetry | undefined {
  if (row?.stage !== 'qualify') return;
  const retry = JSON.parse(row.state).exporterLookupRetry as Exporter24LookupRetry | undefined;
  if (retry && Number.isSafeInteger(retry.nextAt) && retry.nextAt! > 0) return retry;
}

// At most one verified follow is permitted while X is half-open.
/** 组装持久化单轮队列、恢复探测和失败处理。 */
export function createLoopOrchestrator({ db, runId, pageScope, execute, probe, resumeCommentExport = false, hasUncertain = async (_row) => false, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, onLog = (_message: string) => {} }: {
  db: DatabaseSync; runId: string; pageScope: string; execute: (options: { runId: string; resume: boolean; probe?: boolean }) => Promise<number>;
  probe: (row: any) => Promise<boolean>; hasUncertain?: (row: any) => Promise<boolean>; now?: () => number;
  resumeCommentExport?: boolean;
  setTimer?: SetTimer; clearTimer?: ClearTimer; onLog?: (message: string) => void;
}) {
  db.exec(`CREATE TABLE IF NOT EXISTS loop_jobs (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, due INTEGER, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, owner_pid INTEGER, page_scope TEXT
  )`);
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = db.prepare('PRAGMA table_info(loop_jobs)').all().map(column => column.name);
    if (!columns.includes('owner_pid')) db.exec('ALTER TABLE loop_jobs ADD COLUMN owner_pid INTEGER');
    if (!columns.includes('page_scope')) db.exec('ALTER TABLE loop_jobs ADD COLUMN page_scope TEXT');
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  const readCircuit = () => db.prepare('SELECT state,updated_at FROM circuits WHERE scope=?').get(pageScope) as CircuitRow | undefined;
  const setCircuit = (state: string, expected: string) => db.prepare('UPDATE circuits SET state=?,updated_at=? WHERE scope=? AND state=?')
    .run(state, new Date(now()).toISOString(), pageScope, expected);
  const getJob = () => db.prepare('SELECT * FROM loop_jobs WHERE id=?').get(runId) as JobRow | undefined;
  const getRun = () => db.prepare('SELECT * FROM runs WHERE id=?').get(runId) as RunRow | undefined;
  const getFailure = (stage?: string) => db.prepare("SELECT * FROM failure_jobs WHERE run_id=? AND stage=? AND status!='resolved' ORDER BY updated_at DESC LIMIT 1").get(runId, stage);
  const alive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
  let finish, done = new Promise(resolve => { finish = resolve; });
  let finished = false;
  const finishOnce = status => { if (!finished) { finished = true; queue.close(); cooldown.close(); finish(status); } };
  // 队列只管理当前轮的状态；实际的阶段断点保存在 runs 表中。
  const store = {
    enqueue: async () => {
      const retry = pendingExporterLookup(getRun());
      const result = db.prepare(`INSERT INTO loop_jobs(id,status,due,page_scope,owner_pid) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status,due=excluded.due,last_error=NULL,page_scope=excluded.page_scope,owner_pid=excluded.owner_pid
        WHERE loop_jobs.status NOT IN ('running','cooldown','exporter_wait')`)
        .run(runId, retry ? 'exporter_wait' : 'ready', retry?.nextAt ?? now(), pageScope, process.pid);
      if (!result.changes) throw new Error('队列任务正在执行或冷却');
    },
    claimReady: async () => {
      const result = db.prepare(`UPDATE loop_jobs SET status='running',due=NULL,owner_pid=? WHERE id=? AND due<=?
        AND (status='ready' OR (status='exporter_wait' AND owner_pid=?))`).run(process.pid, runId, now(), process.pid);
      return result.changes ? { id: runId } : null;
    },
    complete: async () => { db.prepare("UPDATE loop_jobs SET status='done',due=NULL WHERE id=?").run(runId); finishOnce('completed'); },
    nextDue: async () => (db.prepare("SELECT due FROM loop_jobs WHERE id=? AND (status='ready' OR (status='exporter_wait' AND owner_pid=?))").get(runId, process.pid) as { due: number } | undefined)?.due ?? null,
    fail: async (_, error) => {
      const row = getRun();
      const failure = getFailure(row?.stage);
      const circuit = readCircuit();
      if (failure?.kind === 'page_logo' || (['search', 'followers-export', 'qualify', 'follow'].includes(row?.stage) && (failure?.kind === 'rate_limit' || circuit?.state === 'open'))) {
        if (row.stage === 'follow' && await hasUncertain(row)) {
          db.prepare("UPDATE loop_jobs SET status='manual',last_error=? WHERE id=?").run('关注结果不明，需核实', runId);
          finishOnce('manual'); return;
        }
        db.prepare("UPDATE loop_jobs SET status='cooldown',last_error=? WHERE id=?").run('X 限流', runId);
        await cooldown.limited();
        onLog(failure?.kind === 'page_logo'
          ? 'X 页面加载超时，只显示 X Logo。冷却 15 分钟后进入半开探测。'
          : `X ${row.stage === 'follow' ? '关注' : row.stage === 'followers-export' ? '粉丝导出' : row.stage === 'qualify' ? '主页读取' : '帖子读取'}受限：15 分钟后进入半开探测。`);
        return;
      }
      const retry = failure?.kind === 'exporter' && pendingExporterLookup(row);
      if (retry) {
        db.prepare("UPDATE loop_jobs SET status='exporter_wait',due=?,last_error=? WHERE id=?")
          .run(retry.nextAt, 'exporter24 等待重试', runId);
        onLog(`exporter24 等待第 ${retry.attempts} 次重试，${new Date(retry.nextAt!).toLocaleString('zh-CN', { hour12: false })} 继续查询 @${retry.username}。`);
        return;
      }
      if (row?.stage === 'evaluate' && failure?.kind === 'transient' && failure.status === 'pending') {
        // The LLM circuit remains open after exhaustion; do not silently clear it.
        db.prepare("UPDATE loop_jobs SET status='manual',last_error=? WHERE id=?").run('模型熔断需检查', runId); finishOnce('manual'); return;
      }
      db.prepare("UPDATE loop_jobs SET status='manual',last_error=? WHERE id=?").run(String(error.message || '执行失败').slice(0, 200), runId);
      finishOnce('manual');
    },
  };
  const queue = new EventWorkQueue({ store, now, setTimer, clearTimer, handle: async () => {
    const row = getRun();
    if (row?.status === 'completed') return;
    if (row?.stage === 'export' && row.status !== 'running') {
      if (!resumeCommentExport && getFailure('export')?.kind !== 'page_logo') throw new Error('导出结果需人工核实');
      const circuit = readCircuit();
      if (circuit && circuit.state !== 'closed') throw new Error('X 页面熔断中，等待恢复检查后再继续评论导出');
    }
    if (row?.stage === 'followers-export' && !JSON.parse(row.state).followerBatchMode && row.status !== 'running') throw new Error('导出结果需人工核实');
    const result = await execute({ runId, resume: Boolean(row) });
    if (result !== 0) throw new Error(`单轮任务退出码 ${result}`);
    if (getRun()?.status !== 'completed') throw new Error('单轮任务未完成，需人工检查');
  }, onError: error => { onLog(`队列错误：${error instanceof Error ? error.message : String(error)}`); finishOnce('error'); } });
  // 搜索用只读探测，关注只允许一次新的请求，结果不明时停止。
  let recoveredCircuit: CircuitRow | undefined;
  const cooldown = new RateLimitCooldown({ store: new SqliteCooldownStore(db, pageScope), now, setTimer, clearTimer,
    probe: async () => {
      recoveredCircuit = undefined;
      const row = getRun();
      if (row?.stage === 'follow' && await hasUncertain(row)) {
        db.prepare("UPDATE loop_jobs SET status='manual',last_error=? WHERE id=?").run('关注结果不明，需核实', runId);
        finishOnce('manual'); return false;
      }
      const circuit = readCircuit();
      if (!circuit || circuit.state === 'closed') return true;
      const startupProbe = hasTable(db, 'cooldown_probes') &&
        db.prepare("SELECT 1 FROM cooldown_probes WHERE scope=? AND lease_until>?").get(pageScope, now());
      if (startupProbe) return false;
      if (row?.stage !== 'follow') {
        if (!await probe(row)) return false;
        recoveredCircuit = circuit;
        return true;
      }
      if (!setCircuit('half_open', 'open').changes) return false;
      const halfOpen = readCircuit();
      onLog('X 进入半开：最多尝试关注一名未处理用户。');
      let code;
      try { code = await execute({ runId, resume: true, probe: true }); } catch { code = 1; }
      const success = code === 0 && getRun()?.status === 'probe_succeeded' && readCircuit()?.state === 'half_open';
      if (success) recoveredCircuit = halfOpen;
      if (!success) {
        setCircuit('open', 'half_open');
        if (await hasUncertain(getRun())) {
          db.prepare("UPDATE loop_jobs SET status='manual',last_error=? WHERE id=?").run('关注结果不明，需核实', runId);
          finishOnce('manual');
        } else onLog('半开探测未确认恢复，继续冷却。');
      }
      return success;
    },
    onRecovered: async () => {
      const circuit = recoveredCircuit;
      const closed = circuit && db.prepare("UPDATE circuits SET state='closed',updated_at=? WHERE scope=? AND state=? AND updated_at=?")
        .run(new Date(now()).toISOString(), pageScope, circuit.state, circuit.updated_at).changes;
      const current = readCircuit();
      if (!closed && current && current.state !== 'closed') {
        await cooldown.limited();
        return;
      }
      onLog('半开探测成功，恢复任务。');
      db.prepare("UPDATE loop_jobs SET status='ready',due=? WHERE id=? AND status='cooldown' AND owner_pid=?").run(now(), runId, process.pid);
      queue.wake();
    },
  });
  return {
    /** 恢复已有冷却或断点，并等待本轮完成、停止或进入人工处理。 */
    async start() {
      const job = getJob();
      const current = getRun();
      const circuit = readCircuit();
      if (job?.status === 'exporter_wait') {
        if (alive(job.owner_pid) || !db.prepare("UPDATE loop_jobs SET owner_pid=? WHERE id=? AND status='exporter_wait' AND owner_pid IS ?")
          .run(process.pid, runId, job.owner_pid).changes) {
          finishOnce('manual');
          return done;
        }
        queue.wake();
        return done;
      }
      if (job?.status === 'manual' && current?.stage === 'follow' && circuit?.state === 'open') {
        if (await hasUncertain(current)) { finishOnce('manual'); return done; }
        db.prepare("UPDATE loop_jobs SET status='cooldown',owner_pid=NULL,last_error=? WHERE id=? AND status='manual'").run('X 限流', runId);
        const updated = Date.parse(circuit.updated_at);
        await cooldown.store.setNext(Math.max(now(), Number.isFinite(updated) ? updated + X_PAGE_COOLDOWN_MS : now() + X_PAGE_COOLDOWN_MS));
        onLog('已恢复关注冷却任务，等待半开探测。');
        return this.start();
      }
      if (job?.status === 'cooldown') {
        if (job.owner_pid && alive(job.owner_pid)) { finishOnce('manual'); return done; }
        if (current?.stage === 'follow' && await hasUncertain(current)) { finishOnce('manual'); return done; }
        if (!circuit || circuit.state === 'closed') {
          const resumed = db.prepare("UPDATE loop_jobs SET status='ready',due=?,owner_pid=NULL,page_scope=? WHERE id=? AND status='cooldown' AND owner_pid IS ?")
            .run(now(), pageScope, runId, job.owner_pid);
          if (!resumed.changes) { finishOnce('manual'); return done; }
          queue.wake();
          return done;
        }
        db.exec('BEGIN IMMEDIATE');
        try {
          const claimed = !hasActivePageJob(db, pageScope, ['cooldown'], runId) &&
            db.prepare("UPDATE loop_jobs SET owner_pid=?,page_scope=? WHERE id=? AND status='cooldown' AND owner_pid IS ?")
              .run(process.pid, pageScope, runId, job.owner_pid).changes;
          db.exec('COMMIT');
          if (!claimed) { finishOnce('manual'); return done; }
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        if (circuit?.state === 'half_open') setCircuit('open', 'half_open');
        if (await cooldown.store.getNext() == null) await cooldown.limited();
        else await cooldown.start();
        return done;
      }
      if (job?.status === 'running') {
        const row = getRun();
        if (alive(job.owner_pid) || alive(row?.pid) || !row || (!['search', 'filter', 'qualify', 'evaluate'].includes(row.stage) &&
            !(row.stage === 'export' && getFailure('export')?.kind === 'page_logo'))) { finishOnce('manual'); return done; }
        const claimed = db.prepare("UPDATE loop_jobs SET status='manual',owner_pid=NULL WHERE id=? AND status='running' AND owner_pid IS ?").run(runId, job.owner_pid);
        if (!claimed.changes) { finishOnce('manual'); return done; }
        onLog('发现中断的只读阶段，将从持久化断点恢复。');
      }
      await queue.enqueue({ id: runId });
      return done;
    },
    /** 停止本进程的队列并释放其持有的冷却任务。 */
    close() {
      db.prepare("UPDATE loop_jobs SET owner_pid=NULL WHERE id=? AND owner_pid=? AND status IN ('cooldown','exporter_wait')").run(runId, process.pid);
      finishOnce('stopped');
    },
  };
}
