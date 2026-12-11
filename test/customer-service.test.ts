import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountStore } from '../src/account-store.ts';
import { createCustomerService } from '../scripts/follow/customer-service.ts';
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

test('客服失败日志包含阶段和模型结束状态，不泄露消息或服务错误详情', async () => {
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

test('both PIN settings use one welcome and an incoming message gets a contextual reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-welcome-'));
  try {
    const store = new AccountStore(dir);
    store.upsert({ uuid: '1', username: 'a', authenticated: true });
    store.upsert({ uuid: '2', username: 'b', authenticated: true });
    store.setXChatPin('1', '4826'); store.close();
    const sent: Array<[string, string]> = [];
    const welcome = 'hello, thanks for following and please reach us on WhatsApp at +852 5712 7467.';
    const service = createCustomerService({ dataDir: dir,
      llm: () => ({ chat: { completions: { create: async (request: any) => {
        const input = JSON.parse(request.messages[1].content);
        if (input.stage === '收到对方消息后的回复') {
          assert.deepEqual(input.messages.map(message => message.text), [welcome, 'No thanks']);
        }
        const content = input.stage === '回关后的第一条私信' ? welcome : 'Understood, thanks for letting me know.';
        return { choices: [{ finish_reason: 'stop', message: { content } }] };
      } } } }),
      createReader: async () => ({ decrypt: async () => 'No thanks', close() {} }),
      dm: { send: async (account, _peer, text) => { sent.push([account, text]); } } });
    for (const account of ['1', '2']) assert.equal(service.queueWelcome(account, '3', 'alice'), true);
    await service.drain();
    assert.deepEqual(sent, [['1', welcome], ['2', welcome]]);
    assert.equal(service.queueWelcome('1', '3', 'alice'), false);
    service.chat({ eventId: 'e', messageId: '1', accountId: '1', senderId: '3', conversationId: '1:3', encodedEvent: 'cipher' });
    await service.close();
    assert.deepEqual(sent.slice(2), [['1', 'Understood, thanks for letting me know.']]);
    const db = new DatabaseSync(join(dir, 'customer-service.sqlite'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT 1 FROM customer_followups').get(), undefined); } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('exhausted WhatsApp validation stops an invalid welcome from being sent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-guidance-failed-'));
  try {
    const stages: string[] = [], sent: string[] = [];
    const service = createCustomerService({ dataDir: dir,
      llm: () => ({ chat: { completions: { create: async (request: any) => {
        stages.push(JSON.parse(request.messages[1].content).stage);
        return { choices: [{ finish_reason: 'stop', message: { content: 'Thanks!' } }] };
      } } } }),
      dm: { send: async (_a, _b, text) => { sent.push(text); } },
    });
    service.queueWelcome('1', '3', 'alice');
    service.dm({ eventId: 'e', messageId: '1', accountId: '1', senderId: '4', text: 'Hi' });
    await service.close();
    assert.deepEqual(stages, [...Array(4).fill('回关后的第一条私信'), '收到对方消息后的回复']);
    assert.deepEqual(sent, ['Thanks!']);
    const db = new DatabaseSync(join(dir, 'customer-service.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT state FROM welcomes').get()?.state, 'failed');
      assert.equal(db.prepare("SELECT state FROM messages WHERE role='user'").get()?.state, 'done');
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('without a model both PIN settings use the preset welcome', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-no-model-'));
  try {
    const store = new AccountStore(dir);
    store.upsert({ uuid: '1', username: 'a', authenticated: true });
    store.upsert({ uuid: '2', username: 'b', authenticated: true });
    store.setXChatPin('2', '4826'); store.close();
    const sent: Array<{ account: string; text: string }> = [];
    const service = createCustomerService({ dataDir: dir, dm: { send: async (account, _peer, text) => { sent.push({ account, text }); } } });
    assert.equal(service.queueWelcome('1', '3', 'alice'), true);
    assert.equal(service.queueWelcome('2', '3', 'alice'), true);
    await service.close();
    assert.deepEqual(sent.map(message => message.account), ['1', '2']);
    assert.equal(sent[0].text, sent[1].text);
    assert.match(sent[0].text, /WhatsApp.*\+852 5712 7467/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('upgrade cancels unsent timers only for the active account', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-old-timer-'));
  try {
    const sent: string[] = [];
    const options = { dataDir: dir, accountId: '1',
      dm: { send: async (_a: string, _b: string, text: string) => { sent.push(text); } } };
    await createCustomerService(options).close();
    const db = new DatabaseSync(join(dir, 'customer-service.sqlite'));
    try {
      const insert = db.prepare('INSERT INTO customer_followups VALUES (?,?,1,0,?)');
      insert.run('1', '3', 'pending');
      insert.run('1', '4', 'unverified');
      insert.run('1', '5', 'uncertain');
      insert.run('2', '3', 'pending');
      await createCustomerService(options).close();
      assert.deepEqual(db.prepare('SELECT state FROM customer_followups ORDER BY account_id,peer_id').all().map(row => row.state),
        ['cancelled', 'cancelled', 'uncertain', 'pending']);
      assert.deepEqual(sent, []);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
