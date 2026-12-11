import { DatabaseSync } from 'node:sqlite';
import { AccountStore } from '../../src/account-store.ts';
import { generateCustomerReply, generateDmReply, type LocalDmClient } from './dm-reply.ts';
import { createXChatReader } from './xchat-decrypt.ts';
import type { ChatEvent, DmEvent } from './activity-stream.ts';

/** 只记录安全的错误类别，不输出消息内容、模型响应、凭证或请求地址。 */
function failureDetail(error: any): string {
  const parts: string[] = [];
  if (Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599) parts.push(`HTTP ${error.status}`);
  if (['stop', 'length', 'content_filter', 'tool_calls', 'function_call', 'missing'].includes(error?.completionReason)) parts.push(`模型结束状态 ${error.completionReason}`);
  const code = error?.code || error?.cause?.code;
  if (code === 'DM_WHATSAPP_GUIDANCE_MISSING') parts.push('模型重试后仍缺少有效的 WhatsApp 引导');
  if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)) parts.push(`网络 ${code}`);
  if (error?.name === 'TimeoutError' || error?.name === 'APIConnectionTimeoutError') parts.push('请求超时');
  return parts.length ? parts.join('，') : '具体原因未识别';
}

/** 账号和对话隔离；入站消息与欢迎共享队列。 */
export function createCustomerService(opts: { llm?: () => any; dm: Pick<LocalDmClient, 'send'>; dataDir?: string; createReader?: typeof createXChatReader; now?: () => number; accountId?: string }) {
  const dir = opts.dataDir || '.data', now = opts.now || Date.now;
  const { llm } = opts;
  const scope = opts.accountId ? ' AND account_id=?' : '';
  const scopeArgs = opts.accountId ? [opts.accountId] : [];
  const db = new DatabaseSync(`${dir}/customer-service.sqlite`);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, peer_id TEXT NOT NULL,
      event_key TEXT UNIQUE, role TEXT NOT NULL, text TEXT NOT NULL,
      state TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS welcomes (
      account_id TEXT NOT NULL, peer_id TEXT NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY(account_id, peer_id)
    );
    CREATE TABLE IF NOT EXISTS customer_followups (
      account_id TEXT NOT NULL, peer_id TEXT NOT NULL, anchor_id INTEGER NOT NULL,
      due_at INTEGER NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY(account_id, peer_id)
    );`);
  const readers = new Map<string, { pin: string; reader: Awaited<ReturnType<typeof createXChatReader>> | null; failed: boolean }>();
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;
  // 首条已包含引导，取消旧版尚未发送的定时引导，保留可能已经送出的记录。
  db.prepare(`UPDATE customer_followups SET state='cancelled' WHERE state IN ('pending','unverified')${scope}`).run(...scopeArgs);
  function pinFor(accountId: string) {
    const store = new AccountStore(dir);
    try { return store.getXChatPin(accountId); } finally { store.close(); }
  }
  function save(account: string, peer: string, eventKey: string | null, role: string, text: string, state: string) {
    return db.prepare('INSERT OR IGNORE INTO messages(account_id,peer_id,event_key,role,text,state,created_at) VALUES(?,?,?,?,?,?,?)').run(account, peer, eventKey, role, text, state, new Date(now()).toISOString());
  }
  function latestUserId(account: string, peer: string): number {
    return Number((db.prepare("SELECT COALESCE(MAX(id),0) AS id FROM messages WHERE account_id=? AND peer_id=? AND role='user'").get(account, peer) as { id: number }).id);
  }
  async function chatReader(accountId: string, pin: string) {
    let state = readers.get(accountId);
    if (state && state.pin !== pin) { state.reader?.close(); readers.delete(accountId); state = undefined; }
    if (state?.reader) return state.reader;
    const store = new AccountStore(dir);
    try { if (store.isXChatPinBlocked(accountId)) throw new Error('账号 XChat 已暂停解锁，请检查后重新导入 PIN'); } finally { store.close(); }
    state = { pin, reader: null, failed: true }; readers.set(accountId, state);
    const bytes = new TextEncoder().encode(pin);
    try { state.reader = await (opts.createReader || createXChatReader)(accountId, bytes); state.failed = false; return state.reader; }
    catch (error) { const accountStore = new AccountStore(dir); try { accountStore.blockXChatPin(accountId); } finally { accountStore.close(); } throw error; }
    finally { bytes.fill(0); }
  }
  function enqueue(account: string, peer: string, eventKey: string, getText: (pin: string) => Promise<string | null>, requirePin = false) {
    if (stopped || !llm || (opts.accountId && opts.accountId !== account)) return;
    const pin = requirePin ? pinFor(account) : undefined;
    if (requirePin && !pin) return;
    if (!save(account, peer, eventKey, 'user', '', 'received').changes) return;
    const incomingId = Number((db.prepare('SELECT id FROM messages WHERE event_key=?').get(eventKey) as { id: number }).id);
    let phase = '解密或读取消息', sendStarted = false;
    chain = chain.then(async () => {
      const text = await getText(pin ?? '');
      if (!text) { db.prepare("UPDATE messages SET state='ignored' WHERE event_key=?").run(eventKey); return; }
      db.prepare("UPDATE messages SET text=?,state='processing' WHERE event_key=?").run(text, eventKey);
      if (latestUserId(account, peer) !== incomingId) { db.prepare("UPDATE messages SET state='merged' WHERE event_key=?").run(eventKey); return; }
      const messages = (db.prepare("SELECT role,text FROM (SELECT id,role,text FROM messages WHERE account_id=? AND peer_id=? AND text<>'' ORDER BY id DESC LIMIT 20) ORDER BY id").all(account, peer) as Array<{role: string; text: string}>);
      phase = '生成回复';
      const reply = await generateCustomerReply(llm(), messages);
      if (latestUserId(account, peer) !== incomingId) { db.prepare("UPDATE messages SET state='merged' WHERE event_key=?").run(eventKey); return; }
      db.prepare("UPDATE messages SET state='sending' WHERE event_key=?").run(eventKey);
      phase = '发送回复'; sendStarted = true;
      await opts.dm.send(account, peer, reply);
      phase = '保存发送结果';
      save(account, peer, null, 'assistant', reply, 'sent');
      db.prepare("UPDATE messages SET state='done' WHERE event_key=?").run(eventKey);
      console.log(`客服回复已发送：账号 ${account}，对方 ${peer}`);
    }).catch((error) => {
      db.prepare('UPDATE messages SET state=? WHERE event_key=?').run(sendStarted ? 'uncertain' : 'failed', eventKey);
      console.error(`客服处理失败：账号 ${account}，对方 ${peer}；阶段：${phase}；${failureDetail(error)}${sendStarted ? '；发送结果需人工核实' : ''}。`);
    });
  }
  function reserveWelcome(account: string, peer: string) { return !!db.prepare("INSERT OR IGNORE INTO welcomes VALUES (?,?,'pending')").run(account, peer).changes; }
  function recordWelcome(account: string, peer: string, text: string) {
    save(account, peer, null, 'assistant', text, 'sent');
    db.prepare("UPDATE welcomes SET state='sent' WHERE account_id=? AND peer_id=?").run(account, peer);
  }
  function skipWelcome(account: string, peer: string) {
    if (!latestUserId(account, peer)) return false;
    // 对方已经先发消息，由入站处理使用实际对话回复。
    db.prepare("UPDATE welcomes SET state='skipped' WHERE account_id=? AND peer_id=?").run(account, peer);
    return true;
  }
  function queueWelcome(account: string, peer: string, username: string): boolean {
    if (stopped || (opts.accountId && opts.accountId !== account) || !reserveWelcome(account, peer)) return false;
    chain = chain.then(async () => {
      if (skipWelcome(account, peer)) return;
      const text = await generateDmReply(llm?.(), { username });
      if (skipWelcome(account, peer)) return;
      const reserved = db.prepare("UPDATE welcomes SET state='sending' WHERE account_id=? AND peer_id=? AND state='pending'").run(account, peer);
      if (!reserved.changes) return;
      await opts.dm.send(account, peer, text);
      recordWelcome(account, peer, text);
      console.log(`回关欢迎已发送：账号 ${account}，对方 ${peer}`);
    }).catch(error => {
      db.prepare("UPDATE welcomes SET state=CASE WHEN state='sending' THEN 'uncertain' ELSE 'failed' END WHERE account_id=? AND peer_id=?").run(account, peer);
      console.error(`回关欢迎处理失败：账号 ${account}，对方 ${peer}；${failureDetail(error)}；请人工核查。`);
    });
    return true;
  }
  return {
    reserveWelcome, recordWelcome, queueWelcome,
    dm(event: DmEvent) { enqueue(event.accountId, event.senderId, `dm:${event.accountId}:${event.messageId}`, async () => event.text); },
    browserChat(event: ChatEvent, text: string) {
      enqueue(event.accountId, event.senderId, `chat:${event.accountId}:${event.messageId}`, async () => text);
    },
    chat(event: ChatEvent) {
      const participants = event.conversationId.split(':');
      if (participants.length !== 2 || !participants.includes(event.accountId) || !participants.includes(event.senderId)) return;
      enqueue(event.accountId, event.senderId, `chat:${event.accountId}:${event.messageId}`, async pin => (await chatReader(event.accountId, pin)).decrypt(event), true);
    },
    async drain() { await chain; },
    async close() { stopped = true; await chain; for (const state of readers.values()) state.reader?.close(); db.close(); },
  };
}
