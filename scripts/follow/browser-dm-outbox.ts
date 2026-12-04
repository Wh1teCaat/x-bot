import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { Page } from 'playwright';
import { withChatPageLock, waitForAccountAction } from './account-outbox-lock.ts';
import { sendBrowserDm } from './browser-dm-send.ts';

/** Customer-service history supplies logical message deduplication. This outbox records the send boundary. */
export function createBrowserDmOutbox(accountId: string, username: string, signal: AbortSignal, getPin: () => string | null, root = '.data', apiSend?: (account: string, peer: string, text: string) => Promise<unknown>) {
  const db = new DatabaseSync(`${root}/dm-outbox.sqlite`);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS browser_dm_outbox (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, peer_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      state TEXT NOT NULL, created_at INTEGER NOT NULL
    );`);
  let pages: { chat: Page; notifications: Page } | undefined;
  return {
    bind(value: typeof pages) { pages = value; },
    async send(account: string, peer: string, text: string) {
      if (account !== accountId || !/^\d{1,19}$/.test(peer) || account === peer) throw new Error('私信账号或收件人无效');
      const id = randomUUID(), fingerprint = createHash('sha256').update(text).digest('hex');
      db.prepare("INSERT INTO browser_dm_outbox VALUES (?,?,?,?, 'queued', ?)").run(id, account, peer, fingerprint, Date.now());
      let submitting = false;
      const state = (value: string) => db.prepare('UPDATE browser_dm_outbox SET state=? WHERE id=? AND account_id=?').run(value, id, account);
      try {
        await withChatPageLock(account, async () => {
          signal.throwIfAborted();
          if (!apiSend && (!pages || pages.chat.isClosed() || pages.notifications.isClosed())) throw new Error('私信监听页面尚未就绪');
          const previous = db.prepare("SELECT 1 FROM browser_dm_outbox WHERE account_id=? AND peer_id=? AND fingerprint=? AND state IN ('sending','uncertain') AND id<>?").get(account, peer, fingerprint, id);
          if (previous) throw new Error('该私信存在待核实发送结果');
          const submittingNow = () => { state('sending'); submitting = true; };
          if (apiSend) {
            await waitForAccountAction(account, { root, signal });
            submittingNow();
            await apiSend(account, peer, text);
          } else {
            await sendBrowserDm(pages!.chat, pages!.notifications, account, username, peer, text, signal, getPin, submittingNow,
              undefined, undefined, () => waitForAccountAction(account, { root, signal }));
          }
          state('sent');
        }, root);
      } catch (error) {
        state(submitting ? 'uncertain' : 'failed');
        throw error;
      }
    },
    close() { db.close(); },
  };
}
