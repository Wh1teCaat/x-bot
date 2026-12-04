import type { DatabaseSync } from 'node:sqlite';

export const X_PAGE_COOLDOWN_MS = 15 * 60_000;

/** 账号任务按数字 ID 隔离，未绑定账号的手工任务按浏览器实例隔离。 */
export function xPageScope(accountId?: string, instance = `cdp:${Number(process.env.X_BOT_CDP_PORT ?? '9333')}`) {
  if (accountId === undefined) return `x:${instance}`;
  if (!/^\d{1,19}$/.test(accountId)) throw new Error('X 账号 ID 无效');
  return `x:${accountId}`;
}

export function runPageScope(state: string | null | undefined): string | undefined {
  if (!state) return;
  try {
    const { followAccountId, pageScope } = JSON.parse(state);
    if (typeof followAccountId === 'string' && /^\d{1,19}$/.test(followAccountId)) return xPageScope(followAccountId);
    if (typeof pageScope === 'string' && pageScope.startsWith('x:')) return pageScope;
  } catch { /* 无法归属的历史任务不参与账号熔断。 */ }
}

export function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function alive(pid: unknown) {
  if (typeof pid !== 'number' || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

export function hasActivePageJob(db: DatabaseSync, scope: string, statuses: string[], excludeId = '') {
  const columns = db.prepare("PRAGMA table_info(loop_jobs)").all().map(row => row.name);
  if (!columns.includes('owner_pid')) return false;
  const withRuns = hasTable(db, 'runs');
  return db.prepare(`SELECT j.owner_pid, ${columns.includes('page_scope') ? 'j.page_scope' : 'NULL'} AS page_scope,
    ${withRuns ? 'r.state' : 'NULL'} AS run_state FROM loop_jobs j ${withRuns ? 'LEFT JOIN runs r ON r.id=j.id' : ''}
    WHERE j.id<>? AND j.status IN (SELECT value FROM json_each(?)) AND j.owner_pid IS NOT NULL`)
    .all(excludeId, JSON.stringify(statuses)).some(row => {
      const recorded = row.page_scope as string | null;
      const jobScope = recorded?.startsWith('x:') ? recorded : runPageScope(row.run_state as string | null);
      return jobScope === scope && alive(row.owner_pid);
    });
}

export function hasActivePageRun(db: DatabaseSync, scope: string) {
  return hasTable(db, 'runs') && db.prepare("SELECT pid,state FROM runs WHERE status='running' AND pid IS NOT NULL").all()
    .some(row => runPageScope(row.state as string) === scope && alive(row.pid));
}

export function resetAccountPageCircuit(db: DatabaseSync, accountId: string) {
  const scope = xPageScope(accountId);
  db.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE');
  try {
    const circuit = hasTable(db, 'circuits') && db.prepare("SELECT updated_at FROM circuits WHERE scope=? AND state IN ('open','half_open')").get(scope);
    if (circuit) {
      const now = Date.now();
      const cooldown = hasTable(db, 'cooldowns') && db.prepare('SELECT next_at FROM cooldowns WHERE scope=?').get(scope);
      const nextAt = Math.max(Number(cooldown && cooldown.next_at || 0), (Date.parse(String(circuit.updated_at)) || 0) + X_PAGE_COOLDOWN_MS);
      if (nextAt > now) throw new Error(`X 页面冷却尚未到期，最早 ${new Date(nextAt).toLocaleString()} 可解除。`);
      const activeProbe = hasTable(db, 'cooldown_probes') && db.prepare('SELECT 1 FROM cooldown_probes WHERE scope=? AND lease_until>? AND invalidated=0').get(scope, now);
      if (activeProbe || hasActivePageJob(db, scope, ['running', 'cooldown']) || hasActivePageRun(db, scope)) {
        throw new Error('该账号存在运行中的采集任务或恢复探测，请先停止再解除。');
      }
      db.prepare("UPDATE circuits SET state='closed',updated_at=? WHERE scope=?").run(new Date(now).toISOString(), scope);
    }
    db.exec('COMMIT');
    return Boolean(circuit);
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
