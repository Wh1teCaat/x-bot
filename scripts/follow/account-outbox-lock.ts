import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import '../../src/runtime-config.ts';
import { withExporterLock } from '../browser/exporter-lock.ts';

function validAccount(accountId: string) {
  if (!/^\d{1,19}$/.test(accountId)) throw new Error('账号 ID 无效');
}

/** Only chat-page users share this mutex; follow and mirror windows never acquire it. */
export function withChatPageLock<T>(accountId: string, action: () => Promise<T>, root = '.data') {
  validAccount(accountId);
  return withExporterLock(action, { lockPath: resolve(root, `chat-page-${accountId}.lock`), timeoutMs: 120_000, pollMs: 50 });
}

type ThrottleOptions = {
  root?: string; signal?: AbortSignal; minMs?: number; maxMs?: number;
  now?: () => number; random?: () => number; wait?: (ms: number) => Promise<unknown>;
};

/** Grant an account-wide action start atomically; no lock is held while waiting or acting. */
export async function waitForAccountAction(accountId: string, options: ThrottleOptions = {}) {
  validAccount(accountId);
  const { root = '.data', signal, now = Date.now, random = Math.random } = options;
  const minMs = options.minMs ?? Number(process.env.X_ACCOUNT_ACTION_GAP_MIN_MS ?? 1000);
  const maxMs = options.maxMs ?? Number(process.env.X_ACCOUNT_ACTION_GAP_MAX_MS ?? 3000);
  if (![minMs, maxMs].every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 60_000) || maxMs < minMs) throw new Error('账号操作间隔无效');
  signal?.throwIfAborted();
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (;;) {
    signal?.throwIfAborted();
    const db = new DatabaseSync(resolve(root, 'account-action-throttle.sqlite'));
    let waitMs = 0;
    try {
      db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS account_action_slots (account_id TEXT PRIMARY KEY, next_at INTEGER NOT NULL)');
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = now();
        const row = db.prepare('SELECT next_at FROM account_action_slots WHERE account_id=?').get(accountId);
        waitMs = Math.max(0, Number(row?.next_at ?? 0) - current);
        if (!waitMs) {
          const gap = minMs + Math.floor(random() * (maxMs - minMs + 1));
          db.prepare('INSERT INTO account_action_slots VALUES (?,?) ON CONFLICT(account_id) DO UPDATE SET next_at=excluded.next_at').run(accountId, current + gap);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    } finally { db.close(); }
    signal?.throwIfAborted();
    if (!waitMs) return;
    await (options.wait ? options.wait(waitMs) : delay(waitMs, undefined, { signal }));
  }
}
