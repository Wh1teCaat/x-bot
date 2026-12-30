/** 保存按授权账号隔离的关注状态和同步记录。 */
import { DatabaseSync } from "node:sqlite";
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { followerBaselineColumnType } from './account-store.ts';

export type FollowerRelationship = 'mutual' | 'inbound_only' | 'pending' | 'unknown';
const followerRelationshipColumn = "relationship TEXT NOT NULL DEFAULT 'unknown' CHECK(relationship IN ('mutual', 'inbound_only', 'pending', 'unknown'))";

/** 保存关注状态并防止同一账号重复预留目标。 */
export class FollowStore {
  private db: DatabaseSync;
  private accountsPath: string;
  private snapshotSchemaReady = false;

  /** 打开数据库并初始化关注与同步表。 */
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.accountsPath = join(dirname(resolve(path)), 'accounts.sqlite');
    this.db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS follows (
      account_id TEXT NOT NULL, target_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('following', 'pending', 'uncertain')),
      updated_at TEXT NOT NULL, PRIMARY KEY(account_id, target_id)
    );
    CREATE TABLE IF NOT EXISTS follow_sync (
      account_id TEXT PRIMARY KEY, synced_at TEXT NOT NULL, user_count INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS follower_snapshot (
      account_id TEXT NOT NULL, follower_id TEXT NOT NULL, ${followerRelationshipColumn},
      PRIMARY KEY(account_id, follower_id)
    );
    CREATE TABLE IF NOT EXISTS inbound_follows (
      event_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, target_id TEXT NOT NULL,
      occurred_at TEXT, received_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS inbound_follows_account_target ON inbound_follows(account_id, target_id);
    CREATE TABLE IF NOT EXISTS follow_attempts (
      id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, target_id TEXT NOT NULL,
      attempted_at INTEGER NOT NULL
    );`);
  }

  /** 保存关注事件；只有已确认关注对方时才报告互关。 */
  recordInboundFollow(eventId: string, accountId: string, targetId: string, occurredAt?: string): string {
    const inserted = this.db.prepare('INSERT OR IGNORE INTO inbound_follows VALUES (?, ?, ?, ?, ?)').run(eventId, accountId, targetId, occurredAt || null, new Date().toISOString());
    if (!inserted.changes) return '重复事件';
    return this.status(accountId, targetId) === 'following' ? '互关' : '已关注我，是否互关待确认';
  }

  /** 基于已收到的入站关注事件和当前已知的出站关注状态判断。 */
  hasObservedMutualFollow(accountId: string, targetId: string): boolean {
    return this.status(accountId, targetId) === 'following' && !!this.db.prepare('SELECT 1 FROM inbound_follows WHERE account_id=? AND target_id=? LIMIT 1').get(accountId, targetId);
  }

  /** 读取指定账号对目标的已知关注状态。 */
  status(accountId: string, targetId: string): string | undefined {
    return (this.db.prepare("SELECT status FROM follows WHERE account_id = ? AND target_id = ?").get(accountId, targetId) as { status: string } | undefined)?.status;
  }

  /** 原子预留尚未处理的目标，表示请求结果待确认。 */
  reserve(accountId: string, targetId: string): boolean {
    return !!this.db.prepare("INSERT OR IGNORE INTO follows VALUES (?, ?, 'uncertain', ?)").run(accountId, targetId, new Date().toISOString()).changes;
  }

  /** 原子预留关注并计入最近 24 小时尝试；含不确定和失败请求。 */
  reserveWithDailyLimit(accountId: string, targetId: string, limit = 400, now = Date.now()): 'reserved' | 'duplicate' | 'limit' {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.status(accountId, targetId)) { this.db.exec('COMMIT'); return 'duplicate'; }
      const count = (this.db.prepare('SELECT count(*) AS n FROM follow_attempts WHERE account_id=? AND attempted_at>?').get(accountId, now - 86400000) as { n: number }).n;
      if (count >= limit) { this.db.exec('COMMIT'); return 'limit'; }
      this.db.prepare("INSERT INTO follows VALUES (?, ?, 'uncertain', ?)").run(accountId, targetId, new Date(now).toISOString());
      this.db.prepare('INSERT INTO follow_attempts (account_id, target_id, attempted_at) VALUES (?, ?, ?)').run(accountId, targetId, now);
      this.db.exec('COMMIT');
      return 'reserved';
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** 仅清除指定目标仍未确认的预留记录。 */
  clearUncertain(accountId: string, targetId: string) {
    this.db.prepare("DELETE FROM follows WHERE account_id=? AND target_id=? AND status='uncertain'").run(accountId, targetId);
  }

  /** 持久化关注、待批准或未确认状态。 */
  record(accountId: string, targetId: string, status: "following" | "pending" | "uncertain") {
    this.db.prepare(`INSERT INTO follows VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id, target_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`)
      .run(accountId, targetId, status, new Date().toISOString());
  }

  /** 粉丝快照核验可以确认已经关注，也可以补记未知的待批准请求。 */
  recordVerifiedFollowerStatus(accountId: string, targetId: string, status: 'following' | 'pending') {
    this.db.prepare(`INSERT INTO follows VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id, target_id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at
      WHERE excluded.status='following' AND follows.status<>'following'`)
      .run(accountId, targetId, status, new Date().toISOString());
  }

  /** 在事务中替换已关注列表，同时保留待批准和未确认记录。 */
  replaceFollowing(accountId: string, ids: Set<string>) {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM follows WHERE account_id = ? AND status = 'following'").run(accountId);
      const insert = this.db.prepare(`INSERT INTO follows VALUES (?, ?, 'following', ?)
        ON CONFLICT(account_id, target_id) DO UPDATE SET status = 'following', updated_at = excluded.updated_at`);
      for (const id of ids) insert.run(accountId, id, now);
      this.db.prepare(`INSERT INTO follow_sync VALUES (?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET synced_at = excluded.synced_at, user_count = excluded.user_count`)
        .run(accountId, now, ids.size);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** 在粉丝对账时迁移旧快照，普通关注操作无需改表。 */
  private ensureFollowerSnapshotSchema() {
    if (this.snapshotSchemaReady) return;
    if (!existsSync(this.accountsPath)) throw new Error('找不到账号数据库，无法同步粉丝基线。');
    this.db.prepare('ATTACH DATABASE ? AS baseline_accounts').run(this.accountsPath);
    try {
      // 跨文件提交通过回滚日志保证崩溃恢复时的一致性。
      const files = this.db.prepare('PRAGMA database_list').all();
      for (const name of ['main', 'baseline_accounts']) {
        const journal = this.db.prepare(`PRAGMA ${name}.journal_mode`).get()?.journal_mode;
        const synchronous = this.db.prepare(`PRAGMA ${name}.synchronous`).get()?.synchronous;
        if (!files.some(file => file.name === name && file.file) || !['delete', 'truncate', 'persist'].includes(String(journal)) || !Number(synchronous)) {
          throw new Error('粉丝基线的跨库事务需要使用磁盘数据库和持久回滚日志。');
        }
      }
      const relationship = this.db.prepare("SELECT 1 FROM pragma_table_info('follower_snapshot', 'main') WHERE name='relationship'");
      const baseline = this.db.prepare("SELECT 1 FROM pragma_table_info('accounts', 'baseline_accounts') WHERE name='follower_baseline_initialized'");
      const legacy = this.db.prepare("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=?");
      if (!relationship.get() || !baseline.get() || legacy.get('follower_snapshot_relationships') || legacy.get('follower_sync')) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
          if (!relationship.get()) this.db.exec(`ALTER TABLE main.follower_snapshot ADD COLUMN ${followerRelationshipColumn}`);
          if (!baseline.get()) this.db.exec(`ALTER TABLE baseline_accounts.accounts ADD COLUMN follower_baseline_initialized ${followerBaselineColumnType}`);
          if (legacy.get('follower_snapshot_relationships')) {
            this.db.exec(`UPDATE main.follower_snapshot AS snapshot SET relationship=legacy.relationship
              FROM main.follower_snapshot_relationships AS legacy
              WHERE snapshot.account_id=legacy.account_id AND snapshot.follower_id=legacy.follower_id
                AND snapshot.relationship='unknown';
              DROP TABLE main.follower_snapshot_relationships;`);
          }
          if (legacy.get('follower_sync')) {
            this.db.exec(`UPDATE baseline_accounts.accounts SET follower_baseline_initialized=1
              WHERE uuid IN (SELECT account_id FROM main.follower_sync);
              DROP TABLE main.follower_sync;`);
          }
          this.db.exec('COMMIT');
        } catch (error) { this.db.exec('ROLLBACK'); throw error; }
      }
      this.snapshotSchemaReady = true;
    } catch (error) {
      this.db.exec('DETACH DATABASE baseline_accounts');
      throw error;
    }
  }

  /** undefined 表示尚未完成首次粉丝同步，空快照表示账号没有粉丝。 */
  followerSnapshot(accountId: string): Map<string, FollowerRelationship> | undefined {
    this.ensureFollowerSnapshotSchema();
    if (!this.db.prepare('SELECT 1 FROM baseline_accounts.accounts WHERE uuid=? AND follower_baseline_initialized=1').get(accountId)) return;
    const rows = this.db.prepare('SELECT follower_id, relationship FROM follower_snapshot WHERE account_id=?')
      .all(accountId) as { follower_id: string; relationship: FollowerRelationship }[];
    return new Map(rows.map(row => [row.follower_id, row.relationship]));
  }

  replaceFollowerSnapshot(accountId: string, relationships: ReadonlyMap<string, FollowerRelationship>) {
    this.ensureFollowerSnapshotSchema();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updated = this.db.prepare('UPDATE baseline_accounts.accounts SET follower_baseline_initialized=1 WHERE uuid=?').run(accountId);
      if (!updated.changes) throw new Error('找不到粉丝基线对应的账号。');
      this.db.prepare('DELETE FROM follower_snapshot WHERE account_id=?').run(accountId);
      const insert = this.db.prepare('INSERT INTO follower_snapshot (account_id, follower_id, relationship) VALUES (?, ?, ?)');
      for (const [id, relationship] of relationships) insert.run(accountId, id, relationship);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** 关闭关注状态数据库。 */
  close() { this.db.close(); }
}

type Page = { data?: { id: string }[]; errors?: unknown[]; meta?: { next_token?: string; result_count?: number } };

/** 分页读取完整关注列表，结果完整时才更新本地缓存。 */
export async function syncFollowing(store: FollowStore, accountId: string, fetchPage: (token?: string) => Promise<Page>) {
  const ids = new Set<string>();
  const tokens = new Set<string>();
  let token: string | undefined;
  for (let page = 0; page < 100; page++) {
    const result = await fetchPage(token);
    if (!result || result.errors?.length || !result.meta ||
        (result.data !== undefined && !Array.isArray(result.data)) ||
        (!result.data && result.meta.result_count !== 0))
      throw new Error("已关注列表响应不完整，未更新缓存。");
    for (const user of result.data || []) {
      if (!user || typeof user.id !== "string" || !/^\d{1,19}$/.test(user.id))
        throw new Error("已关注列表包含无效用户 ID，未更新缓存。");
      ids.add(user.id);
    }
    const next = result.meta.next_token;
    if (next === undefined) {
      store.replaceFollowing(accountId, ids);
      return { pages: page + 1, count: ids.size };
    }
    if (typeof next !== "string" || !next || tokens.has(next))
      throw new Error("已关注列表分页无效，未更新缓存。");
    tokens.add(next);
    token = next;
  }
  throw new Error("已关注列表超过 100 页上限，未更新缓存。");
}
