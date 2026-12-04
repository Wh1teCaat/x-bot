import { DatabaseSync } from 'node:sqlite';

export const FOLLOW_BATCH_SIZE = 10;

export type OutboxItem = { account_id: string; target_id: string; username: string; source: string; status: string };

/** 持久队列按账号和 X 数字 ID 去重。处理中断的条目不自动重发。 */
export class FollowOutbox {
  db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS follow_outbox (
        account_id TEXT NOT NULL, target_id TEXT NOT NULL, username TEXT NOT NULL, source TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued', updated_at INTEGER NOT NULL, error TEXT,
        PRIMARY KEY(account_id, target_id)
      );
      CREATE TABLE IF NOT EXISTS follow_outbox_sources (
        account_id TEXT NOT NULL, target_id TEXT NOT NULL, source TEXT NOT NULL,
        PRIMARY KEY(account_id, target_id, source)
      );
      CREATE TABLE IF NOT EXISTS follow_outbox_schedule (account_id TEXT PRIMARY KEY, next_batch_at INTEGER NOT NULL);`);
  }
  enqueue(account: string, rows: Array<{ id: string; username: string; source: string }>) {
    const insert = this.db.prepare("INSERT OR IGNORE INTO follow_outbox VALUES (?, ?, ?, ?, 'queued', ?, NULL)");
    const source = this.db.prepare('INSERT OR IGNORE INTO follow_outbox_sources VALUES (?, ?, ?)');
    const knownTarget = this.db.prepare("SELECT target_id FROM follow_outbox WHERE account_id=? AND username=? COLLATE NOCASE AND target_id NOT LIKE '@%' LIMIT 1");
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let added = 0;
      for (const row of rows) {
        const known = row.id.startsWith('@') ? knownTarget.get(account, row.username)?.target_id : undefined;
        const id = String(known ?? row.id);
        added += Number(insert.run(account, id, row.username, row.source, Date.now()).changes);
        source.run(account, id, row.source);
      }
      this.db.exec('COMMIT');
      return added;
    }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  pending(account: string): OutboxItem[] {
    return this.db.prepare("SELECT * FROM follow_outbox WHERE account_id=? AND status='queued' ORDER BY updated_at,target_id LIMIT ?")
      .all(account, FOLLOW_BATCH_SIZE) as OutboxItem[];
  }
  queued(account: string, target: string): OutboxItem | undefined {
    return this.db.prepare("SELECT * FROM follow_outbox WHERE account_id=? AND target_id=? AND status='queued'").get(account, target) as OutboxItem | undefined;
  }
  sources(account: string, target: string): string[] {
    return (this.db.prepare('SELECT source FROM follow_outbox_sources WHERE account_id=? AND target_id=? ORDER BY rowid').all(account, target) as { source: string }[]).map(row => row.source);
  }
  /** Resolve a username-only row to the same numeric key used by API attempts. */
  bindTarget(item: OutboxItem, target: string): OutboxItem | undefined {
    if (!item.target_id.startsWith('@')) return item;
    const account = item.account_id;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const moved = this.db.prepare("UPDATE OR IGNORE follow_outbox SET target_id=? WHERE account_id=? AND target_id=? AND status='queued'")
        .run(target, account, item.target_id).changes;
      this.db.prepare('INSERT OR IGNORE INTO follow_outbox_sources SELECT account_id,?,source FROM follow_outbox_sources WHERE account_id=? AND target_id=?')
        .run(target, account, item.target_id);
      this.db.prepare('DELETE FROM follow_outbox_sources WHERE account_id=? AND target_id=?').run(account, item.target_id);
      if (!moved) this.db.prepare("DELETE FROM follow_outbox WHERE account_id=? AND target_id=? AND status='queued'").run(account, item.target_id);
      this.db.exec('COMMIT');
      return moved ? { ...item, target_id: target } : undefined;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /** 已确认回关且由入站关注触发的目标；pending 和不确定结果不发送欢迎。 */
  completedInbound(): OutboxItem[] {
    return this.db.prepare(`SELECT o.* FROM follow_outbox o
      JOIN follow_outbox_sources s ON s.account_id=o.account_id AND s.target_id=o.target_id AND s.source='inbound-follow'
      JOIN follows f ON f.account_id=o.account_id AND f.target_id=o.target_id AND f.status='following'
      WHERE o.status='done'`).all() as OutboxItem[];
  }
  begin(account: string, target: string) { return !!this.db.prepare("UPDATE follow_outbox SET status='processing',updated_at=? WHERE account_id=? AND target_id=? AND status='queued'").run(Date.now(), account, target).changes; }
  finish(account: string, target: string, status: 'done' | 'manual' | 'queued', error: string | null = null) { this.db.prepare("UPDATE follow_outbox SET status=?,error=?,updated_at=? WHERE account_id=? AND target_id=? AND status='processing'").run(status, error, Date.now(), account, target); }
  recover(account: string) { this.db.prepare("UPDATE follow_outbox SET status='manual',error='进程中断，关注结果需核实',updated_at=? WHERE account_id=? AND status='processing'").run(Date.now(), account); }
  nextBatch(account: string): number { return (this.db.prepare('SELECT next_batch_at FROM follow_outbox_schedule WHERE account_id=?').get(account) as { next_batch_at: number } | undefined)?.next_batch_at || 0; }
  schedule(account: string, time: number) { this.db.prepare('INSERT INTO follow_outbox_schedule VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET next_batch_at=excluded.next_batch_at').run(account, time); }
  close() { this.db.close(); }
}
