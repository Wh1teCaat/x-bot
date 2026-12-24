/** 验证回关欢迎私信生成与本地发送客户端的行为与边界。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureHello, generateCustomerReply, generateDmReply, LocalDmClient, createReplyDispatcher, dmApiUnavailable } from '../scripts/follow/dm-reply.ts';

function client(content: string, finishReason = 'stop') {
  return { chat: { completions: { create: async () => ({ choices: [{ finish_reason: finishReason, message: { content } }] }) } } };
}

test('ensureHello keeps an existing hello first word and prepends it otherwise', () => {
  assert.equal(ensureHello('hello world'), 'hello world');
  assert.equal(ensureHello('Hello, nice to meet you'), 'Hello, nice to meet you');
  assert.equal(ensureHello('hi there'), 'hello hi there');
  assert.equal(ensureHello('  hello   '), 'hello');
});

test('generateDmReply starts with hello, avoids WhatsApp in welcome, and rejects incomplete responses', async () => {
  const greeting = 'thanks for following and nice to meet you!';
  assert.equal(await generateDmReply(client(greeting), { username: 'alice' }), `hello ${greeting}`);
  assert.equal(await generateDmReply(client('hello, add WhatsApp +852 5712 7467'), { username: 'alice' }), 'hello, thanks for following and nice to connect with you!');
  assert.doesNotMatch(await generateDmReply(null, { username: 'alice' }), /WhatsApp|5712\s*7467/i);
  await assert.rejects(generateDmReply(client('   '), { username: 'alice' }), /未返回完整私信/);
  await assert.rejects(generateDmReply(client('hello', 'length'), { username: 'alice' }), /未返回完整私信/);
});

test('generateCustomerReply passes round info and ensures WhatsApp guidance on the final round', async () => {
  const requests: any[] = [];
  const llm = { chat: { completions: { create: async (input: any) => {
    requests.push(input);
    return { choices: [{ finish_reason: 'stop', message: { content: 'Sure, happy to help!' } }] };
  } } } };
  const messages = [{ role: 'assistant', text: 'hello, thanks for following!' }, { role: 'user', text: 'Hi!' }];
  const r1 = await generateCustomerReply(llm, messages, { round: 1, maxRounds: 3, hasIntroducedWhatsApp: false });
  assert.equal(r1, 'Sure, happy to help!');
  assert.deepEqual(JSON.parse(requests[0].messages[1].content), {
    stage: '收到对方消息后的回复', messages, round: 1, maxRounds: 3, hasIntroducedWhatsApp: false,
  });
  const r3 = await generateCustomerReply(llm, messages, { round: 3, maxRounds: 3, hasIntroducedWhatsApp: false });
  assert.match(r3, /^Sure, happy to help!.*WhatsApp.*\+852 5712 7467/);
  const r3AlreadyIntroduced = await generateCustomerReply(llm, messages, { round: 3, maxRounds: 3, hasIntroducedWhatsApp: true });
  assert.equal(r3AlreadyIntroduced, 'Sure, happy to help!');
});

test('LocalDmClient sends a DM through the local service and validates ids', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const dm = new LocalDmClient({
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ data: { dm_event_id: 'ev-1' } }));
    },
  });
  const result = await dm.send('1', '123', 'hello there');
  assert.deepEqual(result, { data: { dm_event_id: 'ev-1' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:3000/api/accounts/1/messages');
  assert.equal((calls[0].init.headers as Record<string, string>)['X-Local-Request'], '1');
  assert.equal(JSON.parse(String(calls[0].init.body)).text, 'hello there');
  await assert.rejects(dm.send('bad', '123', 'hello'), /账号 ID 无效/);
  await assert.rejects(dm.send('1', 'bad', 'hello'), /账号 ID 无效/);
});

test('classifies API rejections without treating ambiguous DM errors as safe to resend', async () => {
  for (const { status, code, allowsBrowser } of [
    { status: 402, allowsBrowser: true },
    { status: 403, code: 'dm_api_unavailable', allowsBrowser: true },
    { status: 403, allowsBrowser: false },
    { status: 409, code: 'account_suspended', allowsBrowser: false },
    { status: 429, allowsBrowser: false },
    { status: 502, allowsBrowser: false },
  ]) {
    const dm = new LocalDmClient({ fetchImpl: async () => Response.json({ code }, { status }) });
    await assert.rejects(dm.send('1', '2', 'hello'), error => {
      assert.equal(dmApiUnavailable(error), allowsBrowser);
      return true;
    });
  }
  for (const code of ['ECONNREFUSED', 'UND_ERR_HEADERS_TIMEOUT']) {
    const dm = new LocalDmClient({ fetchImpl: async () => { throw new Error('fetch failed', { cause: { code } }); } });
    await assert.rejects(dm.send('1', '2', 'hello'), error => {
      assert.equal(dmApiUnavailable(error), code === 'ECONNREFUSED');
      return true;
    });
  }
});

test('createReplyDispatcher serializes, dedupes and continues after a failure', async () => {
  const sent: string[] = [];
  const errors: string[] = [];
  const dispatcher = createReplyDispatcher({
    generate: async (follower) => `hello ${follower.username}`,
    send: async (_accountId, recipientId, text) => {
      if (recipientId === '2') throw new Error('boom');
      sent.push(text);
    },
    onError: (message) => errors.push(message),
    onSent: () => {},
  });
  dispatcher.enqueue('a', '1', 'alice');
  dispatcher.enqueue('a', '1', 'alice'); // 去重
  dispatcher.enqueue('a', '2', 'bob');   // 发送失败，不应阻塞后续
  dispatcher.enqueue('a', '3', 'carol');
  await dispatcher.drain();
  assert.deepEqual(sent, ['hello alice', 'hello carol']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /boom/);
  assert.equal(dispatcher.pending(), 0);
});
