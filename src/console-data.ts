/** 控制台只读快照：显式白名单输出，绝不返回账号密钥或完整运行 state。 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { safeLog } from './runtime-monitor.ts';
import { xPageScope } from '../scripts/browser/x-page-scope.ts';

type Account = { uuid?: string | null; username?: string; name?: string | null; authenticated?: boolean; invalid?: boolean };
export const stageLabels: Record<string, string> = { search: '搜索博主帖子', export: '抓取帖子回复', 'followers-export': '抓取粉丝（200 人）', filter: '整理候选用户', qualify: '筛选关注/粉丝比例', evaluate: '模型评估', follow: '写入关注队列', done: '本轮完成' };
function open(path: string) { return existsSync(path) ? new DatabaseSync(path, { readOnly: true }) : null; }
function table(db: DatabaseSync | null, name: string) { return Boolean(db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); }
export function processAlive(pid: number) { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } }
function sessionStatus(session: any, now: number, alive: (pid: number) => boolean) {
  if (session.ended_at != null) return session.status;
  return now - session.updated_at <= 45000 && alive(session.pid) ? 'running' : 'interrupted';
}
const exitStatuses = new Set(['stopped', 'completed', 'failed', 'suspended']);
const verificationPattern = /安全验证|x_verification/i;
const verificationClearedPattern = /安全验证窗口已关闭|粉丝对账完成|：已关注|比特浏览器检查通过/;
export function isVerificationMessage(value: unknown): boolean {
  return typeof value === 'string' && verificationPattern.test(value);
}
function stageNeedsRecovery(session: { worker: string; stage: string | null; stageStatus: string | null }) {
  return session.stageStatus === 'recovering' || (session.worker === 'activity' &&
    (session.stage?.startsWith('准备') || session.stageStatus === 'waiting' && session.stage !== '监听关注与回关事件')) ||
    session.stage === '等待人工确认关注';
}
/** 采集流程中属于“帖子扫描并关注”的阶段；名称来自 stageLabels。 */
const postStages = new Set(['搜索博主帖子', '抓取帖子回复', '整理候选用户', '筛选关注/粉丝比例', '模型评估', '写入关注队列']);
/** clone 各细步骤都归入“预处理”。 */
const cloneStages = new Set(['复制目标账号资料', '复制头像和显示名称', '复制头像、显示名称和简介', '核对资料保存结果', '保存并核对用户名']);

/** 把单个细步骤归入粗粒度阶段；监听、限流等待等不属于展示阶段时返回 null。 */
export function stepPhase(step: { worker?: string; name?: string }): string | null {
  const stage = String(step.name ?? '').split(' · ')[0].trim();
  if (step.worker === 'loop') {
    // “筛选关注/粉丝比例”含“粉丝”但不是抓粉丝，必须优先按完整阶段名判断。
    if (postStages.has(stage)) return '帖子扫描并关注';
    if (stage === '抓取粉丝（200 人）') return '扫描粉丝';
    if (stage === '准备采集任务') return '预处理';
    return null;
  }
  if (step.worker === 'login') return stage === '检查登录与浏览器' ? '预处理' : null;
  if (step.worker === 'clone') return cloneStages.has(stage) ? '预处理' : null;
  if (step.worker === 'outbox') return stage.startsWith('关注 @') ? '执行关注队列' : null;
  return null;
}

/** 读取步骤耗时；运行中的步骤按当前时间补足已用时长。 */
function stepDuration(step: any, now: number): number | null {
  if (step.durationMs != null) return step.durationMs;
  if (step.endedAt == null && step.status === 'running') return Math.max(0, now - step.startedAt);
  return null;
}

/** 将同一进程中连续的细步骤合并为粗粒度阶段，耗时为各步骤耗时之和。 */
export function groupConsoleSteps(steps: any[], now = Date.now()) {
  const grouped: any[] = [], lastBySession = new Map<string, any>();
  for (const step of [...steps].sort((a, b) => a.startedAt - b.startedAt || a.id - b.id)) {
    const name = stepPhase(step);
    if (!name) continue;
    let group = lastBySession.get(step.sessionId);
    if (!group || group.name !== name) {
      group = { ...step, name, durationMs: stepDuration(step, now) };
      grouped.push(group); lastBySession.set(step.sessionId, group);
      continue;
    }
    const duration = stepDuration(step, now);
    group.endedAt = step.endedAt ?? null;
    group.durationMs = group.durationMs == null || duration == null ? null : group.durationMs + duration;
    if (step.status === 'failed') group.status = 'failed';
    else if (step.status === 'interrupted' || step.status === 'incomplete') { if (group.status !== 'failed') group.status = step.status; }
    else if (!['failed', 'interrupted', 'incomplete'].includes(group.status)) group.status = step.status;
  }
  return grouped.sort((a, b) => b.startedAt - a.startedAt).slice(0, 80);
}
export function readConsole(dataDir: string, accounts: Account[], options: { accountId?: string; before?: number; hasCookie?: (id: string) => boolean; now?: number; alive?: (pid: number) => boolean } = {}) {
  const now = options.now ?? Date.now(), alive = options.alive ?? processAlive;
  const dbs: DatabaseSync[] = [];
  const connect = (name: string) => { const db = open(join(dataDir, name)); if (db) { dbs.push(db); db.exec('PRAGMA busy_timeout=1000'); } return db; };
  try {
    const runtime = connect('runtime.sqlite'), follows = connect('following.sqlite'), loop = connect('loop.sqlite');
    const allRuns = table(loop, 'runs')
      ? loop!.prepare("SELECT id,status,stage,CASE WHEN json_valid(state) THEN json_extract(state,'$.followAccountId') END AS account_id,pid,updated_at FROM runs ORDER BY updated_at DESC LIMIT 1000").all()
      : [];
    const latestRunByAccount = new Map<string, any>();
    for (const row of allRuns) {
      const accountId = typeof row.account_id === 'string' ? row.account_id : '';
      if (accountId && !latestRunByAccount.has(accountId)) latestRunByAccount.set(accountId, row);
    }
    const pageCircuit = table(loop, 'circuits') ? loop!.prepare("SELECT state FROM circuits WHERE scope=? AND state IN ('open','half_open')") : null;
    const hasInbound = table(follows, 'inbound_follows');
    const hasSnapshot = table(follows, 'follower_snapshot');
    const hasSnapshotRelationship = hasSnapshot && follows!.prepare("SELECT 1 FROM pragma_table_info('follower_snapshot') WHERE name='relationship'").get();
    const distinctAccountsObserved = (...sources: (string | undefined)[]) => {
      const queries = sources.filter(Boolean);
      if (queries.length) return follows!.prepare(`SELECT count(DISTINCT target_id) n FROM (${queries.join(' UNION ALL ')})`);
    };
    const inboundCount = distinctAccountsObserved(
      hasInbound ? 'SELECT target_id FROM inbound_follows WHERE account_id=:id' : undefined,
      hasSnapshot ? 'SELECT follower_id AS target_id FROM follower_snapshot WHERE account_id=:id' : undefined,
    );
    const snapshotMutual = hasSnapshotRelationship
      ? "SELECT follower_id AS target_id FROM follower_snapshot WHERE account_id=:id AND relationship='mutual'"
      : hasSnapshot && table(follows, 'follower_snapshot_relationships') ? `SELECT r.follower_id AS target_id FROM follower_snapshot_relationships r
        JOIN follower_snapshot s ON s.account_id=r.account_id AND s.follower_id=r.follower_id
        WHERE r.account_id=:id AND r.relationship='mutual'` : undefined;
    const mutualCount = distinctAccountsObserved(
      hasInbound && table(follows, 'follows') ? `SELECT f.target_id FROM follows f WHERE f.account_id=:id AND f.status='following'
        AND EXISTS (SELECT 1 FROM inbound_follows i WHERE i.account_id=f.account_id AND i.target_id=f.target_id)` : undefined,
      snapshotMutual,
    );
    const hasRuntimeLogs = table(runtime, 'runtime_logs');
    const recentLogsStmt = hasRuntimeLogs
      ? runtime!.prepare('SELECT level, message, created_at FROM runtime_logs WHERE account=? AND created_at>=? ORDER BY id DESC LIMIT 12')
      : null;
    const result = accounts.filter(account => account.uuid && (!options.accountId || options.accountId === account.uuid)).map(account => {
      const id = account.uuid!;
      const count = (sql: string) => Number(follows!.prepare(sql).get(id)?.n ?? 0);
      const stats = {
        following: table(follows, 'follows') ? count("SELECT count(*) n FROM follows WHERE account_id=? AND status='following'") : 0,
        pending: table(follows, 'follows') ? count("SELECT count(*) n FROM follows WHERE account_id=? AND status='pending'") : 0,
        uncertain: table(follows, 'follows') ? count("SELECT count(*) n FROM follows WHERE account_id=? AND status='uncertain'") : 0,
        inbound: Number(inboundCount?.get({ id })?.n ?? 0),
        mutual: Number(mutualCount?.get({ id })?.n ?? 0),
        queued: table(follows, 'follow_outbox') ? count("SELECT count(*) n FROM follow_outbox WHERE account_id=? AND status='queued'") : 0,
        manual: table(follows, 'follow_outbox') ? count("SELECT count(*) n FROM follow_outbox WHERE account_id=? AND status='manual'") : 0,
      };
      const sessions = table(runtime, 'runtime_sessions') ? runtime!.prepare(`SELECT s.*,p.name stage,p.started_at stage_started_at,p.status stage_status FROM (
        SELECT * FROM runtime_sessions WHERE account=? ORDER BY (ended_at IS NULL AND updated_at>=?) DESC,started_at DESC LIMIT 40
      ) s
        LEFT JOIN runtime_steps p ON p.id=(SELECT max(id) FROM runtime_steps WHERE session_id=s.id)`).all(id, now - 45000).map((s: any) => ({
          id: s.id, worker: s.worker, status: sessionStatus(s, now, alive), startedAt: s.started_at, updatedAt: s.updated_at,
          endedAt: s.ended_at, stage: s.stage, stageStatus: s.stage_status, stageStartedAt: s.stage_started_at,
        })) : [];
      const run = latestRunByAccount.get(id);
      const fallback = run ? { id: run.id, stage: stageLabels[String(run.stage)] || String(run.stage),
        status: run.status === 'running' ? (run.pid && alive(Number(run.pid)) ? 'running' : 'interrupted') : run.status,
        updatedAt: Date.parse(String(run.updated_at)) } : null;
      const checkpoints = table(loop, 'follower_checkpoints') ? loop!.prepare('SELECT blogger,offset,due,done FROM follower_checkpoints WHERE account=?').all(id) : [];
      const nextFollowAt = table(follows, 'follow_outbox_schedule') ? follows!.prepare('SELECT next_batch_at FROM follow_outbox_schedule WHERE account_id=?').get(id)?.next_batch_at : null;
      const active = sessions.filter(s => s.status === 'running');
      const latestWorkers = new Map<string, any>();
      for (const session of [...sessions].sort((a, b) => b.startedAt - a.startedAt)) if (!latestWorkers.has(session.worker)) latestWorkers.set(session.worker, session);
      const failed = (status: string) => ['failed', 'interrupted', 'manual', 'incomplete', 'blocked', 'verification', 'suspended'].includes(status);
      const needsAttention = stats.manual > 0 || stats.uncertain > 0 || [...latestWorkers.values()].some(s => failed(s.status) || s.stageStatus === 'failed') || Boolean(fallback && failed(String(fallback.status)) && (!sessions.length || fallback.updatedAt >= Math.max(...sessions.map(s => s.startedAt))));
      const flow = latestWorkers.get('flow');
      const terminalFlow = flow && flow.status !== 'running' && flow.updatedAt >= Math.max(...sessions.map(s => s.startedAt)) ? flow : null;
      const verifying = active.some(s => s.worker === 'verify');
      const completedVerify = sessions.find(s => s.worker === 'verify' && s.status === 'completed');
      const logSince = Math.max(flow?.status === 'running' ? flow.startedAt : 0, completedVerify?.endedAt ?? 0);
      let recentVerificationLog = false;
      if (!account.invalid && !verifying && recentLogsStmt) {
        for (const row of recentLogsStmt.all(id, logSince) as Array<{ level: string; message: string }>) {
          if (verificationClearedPattern.test(String(row.message))) break;
          if ((row.level === 'warn' || row.level === 'error') && isVerificationMessage(row.message)) {
            recentVerificationLog = true;
            break;
          }
        }
      }
      const needsVerification = !account.invalid && !verifying && (active.some(s => isVerificationMessage(s.stage)) || recentVerificationLog);
      const status = active.length ? 'running' : fallback?.status === 'running' ? 'running' : terminalFlow?.status || sessions[0]?.status || fallback?.status || 'idle';
      const circuit = pageCircuit && /^\d{1,19}$/.test(id) ? pageCircuit.get(xPageScope(id))?.state : undefined;
      const exited = (terminalFlow ?? sessions[0])?.endedAt != null && exitStatuses.has(status);
      const probing = circuit === 'half_open' || active.some(s => s.stage === '执行限流恢复探测');
      const coolingDown = circuit === 'open' || active.some(s => s.stageStatus === 'cooldown' || s.stage === 'X API 限流，等待熔断冷却');
      // 采集子进程结束后，由仍在运行的调度器报告恢复进度。
      const schedulerRunning = latestWorkers.get('scheduler')?.status === 'running';
      const workerNeedsRecovery = [...latestWorkers.values()].some(s =>
        s.startedAt >= (flow?.startedAt ?? 0) && !(schedulerRunning && s.worker === 'loop') && (failed(s.status) || s.stageStatus === 'failed'));
      let light = 'idle', displayStatus = account.invalid ? 'suspended' : status;
      if (verifying && !account.invalid) {
        light = 'waiting';
        displayStatus = 'verifying';
      } else if (needsVerification && !account.invalid) {
        light = 'waiting';
        displayStatus = 'verification';
      } else if (exited && status === 'stopped') light = 'stopped';
      else if ((coolingDown || probing) && !account.invalid) {
        light = 'waiting';
        displayStatus = probing ? 'probing' : 'cooldown';
      } else if (exited) light = 'stopped';
      else if (account.invalid || status !== 'idle' && status !== 'running' || workerNeedsRecovery || active.some(stageNeedsRecovery)) {
        light = 'waiting';
        if (displayStatus === 'running') displayStatus = 'waiting';
      } else if (status === 'running') light = 'running';
      return { id, username: account.username || id, name: account.name || account.username || id, authorized: Boolean(account.authenticated), canStart: !account.invalid && Boolean(options.hasCookie?.(id)), invalid: Boolean(account.invalid), needsVerification, verifying, status, displayStatus, light, needsAttention: Boolean(account.invalid) || needsVerification || needsAttention, stats, sessions, fallback, checkpoints, nextFollowAt };
    });
    let logs: any[] = [], steps: any[] = [];
    if (options.accountId && result.length && table(runtime, 'runtime_logs')) {
      logs = runtime!.prepare(`SELECT l.id,l.level,l.message,l.created_at createdAt,l.elapsed_ms elapsedMs,p.name stage,s.worker
        FROM runtime_logs l LEFT JOIN runtime_steps p ON l.step_id=p.id JOIN runtime_sessions s ON l.session_id=s.id
        WHERE l.account=? AND l.id<? ORDER BY l.id DESC LIMIT 100`).all(options.accountId, options.before || Number.MAX_SAFE_INTEGER)
        .map(row => ({ ...row, message: safeLog(String(row.message)) }));
      steps = runtime!.prepare(`SELECT p.*,s.worker,s.pid,s.updated_at heartbeat,s.ended_at session_ended FROM runtime_steps p JOIN runtime_sessions s ON p.session_id=s.id
        WHERE p.account=? ORDER BY p.id DESC LIMIT 2000`).all(options.accountId).map((row: any) => {
          const interrupted = row.ended_at == null && (row.session_ended != null || now - row.heartbeat > 45000 || !alive(row.pid));
          return { id: row.id, sessionId: row.session_id, name: row.name, worker: row.worker, status: interrupted ? 'interrupted' : row.status, startedAt: row.started_at,
            endedAt: row.ended_at, durationMs: interrupted ? null : row.duration_ms ?? Math.max(0, now - row.started_at) };
        });
    }
    return { generatedAt: now, accounts: result, logs, steps, phaseSteps: groupConsoleSteps(steps, now), nextBefore: logs.length === 100 ? logs[logs.length - 1].id : null };
  } finally { for (const db of dbs) db.close(); }
}
