import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { Page } from 'playwright';
import { withChatPageLock, waitForAccountAction } from './account-outbox-lock.ts';
import { sendBrowserDm } from './browser-dm-send.ts';
import { dmApiUnavailable } from './dm-reply.ts';

const BROWSER_READY_MS = 90_000;

/** Customer-service history supplies logical message deduplication. This outbox records the send boundary. */
export function createBrowserDmOutbox(accountId: string, username: string, signal: AbortSignal, getPin: () => string | null, root = '.data', apiSend?: (account: string, peer: string, text: string) => Promise<unknown>,
  onApiUnavailable?: (error: unknown) => void) {
  const db = new DatabaseSync(`${root}/dm-outbox.sqlite`);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS browser_dm_outbox (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, peer_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      state TEXT NOT NULL, created_at INTEGER NOT NULL
    );`);
  let pages: { chat: Page; notifications: Page } | undefined;
  let preferApi = Boolean(apiSend);
  const browser = new EventEmitter();
  return {
    bind(value: typeof pages) {
      pages = value;
      if (pages) browser.emit('ready');
    },
    preferBrowser() { preferApi = false; },
    async send(account: string, peer: string, text: string) {
      if (account !== accountId || !/^\d{1,19}$/.test(peer) || account === peer) throw new Error('私信账号或收件人无效');
      const id = randomUUID(), fingerprint = createHash('sha256').update(text).digest('hex');
      db.prepare("INSERT INTO browser_dm_outbox VALUES (?,?,?,?, 'queued', ?)").run(id, account, peer, fingerprint, Date.now());
      let submitting = false;
      const state = (value: string) => db.prepare('UPDATE browser_dm_outbox SET state=? WHERE id=? AND account_id=?').run(value, id, account);
      const submittingNow = () => { state('sending'); submitting = true; };
      const withSendLock = <T>(action: () => Promise<T>) => withChatPageLock(account, async () => {
        signal.throwIfAborted();
        const previous = db.prepare("SELECT 1 FROM browser_dm_outbox WHERE account_id=? AND peer_id=? AND fingerprint=? AND state IN ('sending','uncertain') AND id<>?").get(account, peer, fingerprint, id);
        if (previous) throw new Error('该私信存在待核实发送结果');
        return action();
      }, root);
      try {
        if (apiSend && preferApi) {
          const sent = await withSendLock(async () => {
            if (!preferApi) return false;
            await waitForAccountAction(account, { root, signal });
            if (!preferApi) return false;
            submittingNow();
            try { await apiSend(account, peer, text); }
            catch (error) {
              if (!onApiUnavailable || !dmApiUnavailable(error)) throw error;
              submitting = false;
              state('queued');
              preferApi = false;
              onApiUnavailable(error);
              return false;
            }
            state('sent');
            return true;
          });
          if (sent) return;
        }
        // 等待监听页建立时释放 Chat 锁，网页监听仍能读取和解锁会话。
        if (!pages && onApiUnavailable) {
          await once(browser, 'ready', { signal: AbortSignal.any([signal, AbortSignal.timeout(BROWSER_READY_MS)]) });
        }
        await withSendLock(async () => {
          if (!pages || pages.chat.isClosed() || pages.notifications.isClosed()) throw new Error('私信监听页面尚未就绪');
          await sendBrowserDm(pages.chat, pages.notifications, account, username, peer, text, signal, getPin, submittingNow,
            undefined, undefined, () => waitForAccountAction(account, { root, signal }));
          state('sent');
        });
      } catch (error) {
        state(submitting ? 'uncertain' : 'failed');
        throw error;
      }
    },
    close() { db.close(); },
  };
}
