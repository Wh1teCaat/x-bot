import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountStore } from '../src/account-store.ts';
import { createCustomerService, failureDetail } from '../scripts/follow/customer-service.ts';
import { generateCustomerReply, generateDmReply } from '../scripts/follow/dm-reply.ts';

test('DeepSeek 短私信关闭推理，其他模型不添加专有参数', async () => {
  const old = process.env.LLM_BASE_URL, requests: any[] = [];
  const client = { chat: { completions: { create: async (request: any) => { requests.push(request); return { choices: [{ finish_reason: 'stop', message: { content: 'hello, thanks for following and please contact us on WhatsApp at +852 5712 7467.' } }] }; } } } };
  try {
    process.env.LLM_BASE_URL = 'https://api.deepseek.com/v1';
    await generateCustomerReply(client, [{ role: 'user', text: 'hello' }]);
    await generateDmReply(client, { username: 'alice' });
    assert.deepEqual(requests[0].thinking, { type: 'disabled' });
    assert.deepEqual(requests[1].thinking, { type: 'disabled' });
    process.env.LLM_BASE_URL = 'https://another.example/v1';
    await generateCustomerReply(client, [{ role: 'user', text: 'hello' }]);
    assert.equal('thinking' in requests[2], false);
  } finally { if (old === undefined) delete process.env.LLM_BASE_URL; else process.env.LLM_BASE_URL = old; }
});

test('客服失败日志包含阶段、模型结束状态和已知安全错误，不泄露消息或服务错误详情', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-errors-'));
  const logged: string[] = [], original = console.error;
  try {
    const store = new AccountStore(dir); store.upsert({ uuid: '1', username: 'a', authenticated: true }); store.setXChatPin('1', '4826'); store.close();
    console.error = (...args) => { logged.push(args.join(' ')); };
    const service = createCustomerService({ dataDir: dir,
      llm: () => ({ chat: { completions: { create: async () => ({ choices: [{ finish_reason: 'length', message: { content: 'private model output' } }] }) } } }),
      dm: { send: async () => { throw new Error('must not send'); } },
    });
    service.dm({ eventId: 'e', messageId: '1', accountId: '1', senderId: '3', text: 'private message' });
    await service.drain(); await service.close();
    assert.match(logged[0], /阶段：生成回复；模型结束状态 length/);
    assert.doesNotMatch(logged[0], /private|4826/);
    assert.equal(failureDetail(new Error('发信前未进入目标会话')), '发信前未进入目标会话');
    assert.equal(failureDetail(new Error('secret token leaked')), '具体原因未识别');
  } finally { console.error = original; rmSync(dir, { recursive: true, force: true }); }
});

test('customer messages are account-isolated, deduplicated across restarts and sent with conversation context', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-'));
  try {
    const accounts = new AccountStore(dir);
    accounts.upsert({ uuid: '1', username: 'a', authenticated: true });
    accounts.upsert({ uuid: '2', username: 'b', authenticated: true });
    accounts.setXChatPin('1', '4826');
    accounts.close();
    const sent: string[] = [];
    const prompts: any[] = [];
    const llm = () => ({ chat: { completions: { create: async (request: any) => { prompts.push(request); return { choices: [{ finish_reason: 'stop', message: { content: 'Please contact our service on WhatsApp at +852 5712 7467.' } }] }; } } } });
    const make = () => createCustomerService({ dataDir: dir, llm, dm: { send: async (_a, _b, text) => { sent.push(text); } } });
    let service = make();
    assert.equal(service.reserveWelcome('1', '3'), true);
    assert.equal(service.reserveWelcome('1', '3'), false);
    service.recordWelcome('1', '3', 'hello');
    const incoming = { eventId: 'e', messageId: '9', accountId: '1', senderId: '3', text: 'Can you ship here?' };
    service.dm(incoming); service.dm(incoming);
    service.dm({ ...incoming, accountId: '2', messageId: '10' });
    await service.close();
    assert.equal(sent.length, 2); assert.match(sent[0], /WhatsApp.*\+852 5712 7467/);
    const input = JSON.parse(prompts[0].messages[1].content);
    assert.equal(input.stage, '收到对方消息后的回复');
    assert.deepEqual(JSON.parse(prompts[1].messages[1].content).messages.map(message => message.text), ['Can you ship here?']);
    assert.deepEqual(input.messages.map((m: any) => m.text), ['hello', 'Can you ship here?']);
    service = make(); service.dm(incoming); await service.close();
    assert.equal(sent.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('XChat decrypts via the matching account reader and prevents repeated failed unlocks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-chat-'));
  try {
    const accounts = new AccountStore(dir);
    accounts.upsert({ uuid: '1', username: 'a', authenticated: true });
    accounts.setXChatPin('1', '4826'); accounts.close();
    let unlocks = 0; let sends = 0;
    const llm = () => ({ chat: { completions: { create: async () => ({ choices: [{ finish_reason: 'stop', message: { content: 'hello' } }] }) } } });
    const dm = { send: async () => { sends++; } };
    const createReader = async () => { unlocks++; throw new Error('unlock failure'); };
    const event = { eventId: 'e', messageId: 'm1', accountId: '1', senderId: '3', conversationId: '1:3', encodedEvent: 'cipher' };
    let service = createCustomerService({ dataDir: dir, llm, dm, createReader });
    service.chat(event); service.chat({ ...event, messageId: 'm2' });
    await service.close();
    service = createCustomerService({ dataDir: dir, llm, dm, createReader });
    service.chat({ ...event, messageId: 'm3' }); await service.close();
    assert.equal(unlocks, 1); assert.equal(sends, 0);
    const store = new AccountStore(dir); assert.equal(store.isXChatPinBlocked('1'), true); store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('verified XChat text is passed to the model and replied to through DM', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-decrypt-'));
  try {
    const store = new AccountStore(dir);
    store.upsert({ uuid: '1', username: 'a', authenticated: true });
    store.setXChatPin('1', '4826'); store.close();
    let input: any; let recipient = '';
    const service = createCustomerService({ dataDir: dir,
      llm: () => ({ chat: { completions: { create: async (req: any) => { input = JSON.parse(req.messages[1].content); return { choices: [{ finish_reason: 'stop', message: { content: 'Please contact us on WhatsApp at +852 5712 7467.' } }] }; } } } }),
      dm: { send: async (_account, peer) => { recipient = peer; } },
      createReader: async (id, pin) => { assert.equal(id, '1'); assert.equal(new TextDecoder().decode(pin), '4826'); return { decrypt: async () => 'Can you ship here?', close: () => {} }; },
    });
    service.chat({ eventId: 'e', messageId: 'm', accountId: '1', senderId: '3', conversationId: '1:3', encodedEvent: 'cipher' });
    await service.close();
    assert.equal(input.messages[0].text, 'Can you ship here?');
    assert.equal(recipient, '3');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an incoming message while a welcome is being generated suppresses the separate welcome', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-race-'));
  try {
    const store = new AccountStore(dir); store.upsert({ uuid: '1', username: 'a', authenticated: true }); store.setXChatPin('1', '4826'); store.close();
    let release!: () => void, started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const sent: string[] = [];
    const service = createCustomerService({ dataDir: dir,
      llm: () => ({ chat: { completions: { create: async (request: any) => {
        const stage = JSON.parse(request.messages[1].content).stage;
        if (stage === '回关后的第一条私信') { started(); await gate; }
        return { choices: [{ finish_reason: 'stop', message: { content: stage === '收到对方消息后的回复' ? 'Nice to meet you! Contact us on WhatsApp at +852 5712 7467.' : 'hello, thanks for following and please contact us on WhatsApp at +852 5712 7467.' } }] };
      } } } }), dm: { send: async (_account, _peer, text) => { sent.push(text); } } });
    assert.equal(service.queueWelcome('1', '3', 'alice'), true);
    await entered;
    service.dm({ eventId: 'e', messageId: '1', accountId: '1', senderId: '3', text: 'Hello' });
    release(); await service.drain(); await service.close();
    assert.equal(sent.length, 1); assert.match(sent[0], /^Nice to meet you!.*WhatsApp.*\+852 5712 7467/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('welcome sends greeting first, replies up to 3 rounds with WhatsApp guidance, and ignores round 4', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-rounds-'));
  try {
    const sent: string[] = [];
    const seenRounds: Array<{ round: number; hasIntroducedWhatsApp: boolean }> = [];
    const service = createCustomerService({ dataDir: dir, followUpMs: 60_000,
      llm: () => ({ chat: { completions: { create: async (request: any) => {
        const input = JSON.parse(request.messages[1].content);
        if (input.stage === '回关后的第一条私信') return { choices: [{ finish_reason: 'stop', message: { content: 'hello, thanks for following!' } }] };
        seenRounds.push({ round: input.round, hasIntroducedWhatsApp: input.hasIntroducedWhatsApp });
        return { choices: [{ finish_reason: 'stop', message: { content: `Reply round ${input.round}` } }] };
      } } } }),
      dm: { send: async (_account, _peer, text) => { sent.push(text); } } });
    assert.equal(service.queueWelcome('1', '3', 'alice'), true);
    await service.drain();
    assert.deepEqual(sent, ['hello, thanks for following!']);
    for (let i = 1; i <= 4; i++) {
      service.dm({ eventId: `e${i}`, messageId: String(i), accountId: '1', senderId: '3', text: `User message ${i}` });
      await service.drain();
    }
    await service.close();
    assert.deepEqual(seenRounds, [
      { round: 1, hasIntroducedWhatsApp: false },
      { round: 2, hasIntroducedWhatsApp: false },
      { round: 3, hasIntroducedWhatsApp: false },
    ]);
    assert.equal(sent.length, 4); // welcome + 3 replies
    assert.equal(sent[1], 'Reply round 1');
    assert.equal(sent[2], 'Reply round 2');
    assert.match(sent[3], /^Reply round 3.*WhatsApp.*\+852 5712 7467/);
    const db = new DatabaseSync(join(dir, 'customer-service.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT state FROM messages WHERE event_key='dm:1:4'").get()?.state, 'ignored');
      assert.equal(db.prepare('SELECT state FROM customer_followups').get()?.state, 'cancelled');
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('no-reply timer sends WhatsApp followup after timeout and is cancelled if peer replies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-timer-'));
  try {
    const sent: Array<{ peer: string; text: string }> = [];
    const service = createCustomerService({ dataDir: dir, followUpMs: 30,
      llm: () => ({ chat: { completions: { create: async () => ({ choices: [{ finish_reason: 'stop', message: { content: 'hello, thanks for following!' } }] }) } } }),
      dm: { send: async (_account, peer, text) => { sent.push({ peer, text }); } } });
    service.queueWelcome('1', '3', 'alice');
    service.queueWelcome('1', '4', 'bob');
    await service.drain();
    service.observeBrowserChat({ eventId: 'c1', messageId: 'm1', accountId: '1', senderId: '4', conversationId: '1:4' });
    await new Promise(resolve => setTimeout(resolve, 80));
    await service.drain();
    await service.close();
    const peer3 = sent.filter(m => m.peer === '3').map(m => m.text);
    const peer4 = sent.filter(m => m.peer === '4').map(m => m.text);
    assert.equal(peer3.length, 2);
    assert.doesNotMatch(peer3[0], /WhatsApp/i);
    assert.match(peer3[1], /WhatsApp.*\+852 5712 7467/);
    assert.equal(peer4.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('without a model preset welcome has no WhatsApp and schedules followup timer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-no-model-'));
  try {
    const sent: Array<{ account: string; text: string }> = [];
    const service = createCustomerService({ dataDir: dir, followUpMs: 60_000, dm: { send: async (account, _peer, text) => { sent.push({ account, text }); } } });
    assert.equal(service.queueWelcome('1', '3', 'alice'), true);
    assert.equal(service.queueWelcome('2', '3', 'alice'), true);
    await service.close();
    assert.deepEqual(sent.map(message => message.account), ['1', '2']);
    assert.equal(sent[0].text, sent[1].text);
    assert.match(sent[0].text, /^hello @alice,/);
    assert.doesNotMatch(sent[0].text, /WhatsApp/i);
    const db = new DatabaseSync(join(dir, 'customer-service.sqlite'), { readOnly: true });
    try { assert.equal(db.prepare("SELECT COUNT(*) AS c FROM customer_followups WHERE state='pending'").get()?.c, 2); }
    finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('startFollowupMonitoring pauses offline pending timers only for the active account', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-old-timer-'));
  try {
    const sent: string[] = [];
    const options = { dataDir: dir, accountId: '1', requireConnection: true,
      dm: { send: async (_a: string, _b: string, text: string) => { sent.push(text); } } };
    await createCustomerService(options).close();
    const db = new DatabaseSync(join(dir, 'customer-service.sqlite'));
    try {
      const insert = db.prepare('INSERT INTO customer_followups VALUES (?,?,1,0,?)');
      insert.run('1', '3', 'pending');
      insert.run('1', '4', 'unverified');
      insert.run('1', '5', 'uncertain');
      insert.run('2', '3', 'pending');
      const service = createCustomerService(options);
      service.startFollowupMonitoring();
      await service.close();
      assert.deepEqual(db.prepare('SELECT state FROM customer_followups ORDER BY account_id,peer_id').all().map(row => row.state),
        ['unverified', 'unverified', 'uncertain', 'pending']);
      assert.deepEqual(sent, []);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
