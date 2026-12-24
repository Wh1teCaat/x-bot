import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright';
import { parseFollowNotifications, watchBrowserActivity, isNotificationResponse, readBrowserChatText } from '../scripts/follow/browser-activity.ts';
import { parseXChatFrame } from '../scripts/follow/xchat-websocket.ts';
import { runBrowserDmTest, typeDmText } from '../scripts/follow/browser-dm-test.ts';
import { withChatPageLock } from '../scripts/follow/account-outbox-lock.ts';
import { createBrowserDmOutbox } from '../scripts/follow/browser-dm-outbox.ts';
import { sendBrowserDm } from '../scripts/follow/browser-dm-send.ts';

const messageId = '4ef2b133-41ed-4f70-adc1-9e61ab0f6c48';
const stop = Buffer.from([0]);
function field(type: number, id: number, value: Buffer | string) {
  const header = Buffer.alloc(typeof value === 'string' ? 7 : 3);
  header[0] = type;
  header.writeInt16BE(id, 1);
  if (typeof value === 'string') header.writeInt32BE(Buffer.byteLength(value), 3);
  return Buffer.concat([header, Buffer.from(value)]);
}
function frame(time: number, { sender = '2', conversation = '1:2', detail = 1 } = {}) {
  const body = Buffer.concat([field(11, 100, 'opaque message payload'), stop]);
  const event = Buffer.concat([field(11, 1, '301'), field(11, 2, messageId), field(11, 3, sender), field(11, 4, conversation),
    field(11, 6, String(time)), field(12, 7, Buffer.concat([field(12, detail, body), stop])), stop]);
  return Buffer.concat([field(12, 1, event), stop]);
}
function followTimeline(accountId: string, timestamp: number, icon = 'person_icon') {
  const itemContent = { id: 'notification-id', itemType: 'TimelineNotification', notification_icon: icon, timestamp_ms: new Date(timestamp).toISOString(),
    template: { from_users: [{ user_results: { result: { rest_id: '2', core: { screen_name: 'Alice' } } } }] } };
  return { data: { viewer_v2: { user_results: { result: { rest_id: accountId,
    notification_timeline: { timeline: { instructions: [{ type: 'TimelineAddEntries', entries: [{ content: { itemContent } }] }] } } } } } } };
}

test('reads only direct inbound message events from the X Chat binary WebSocket envelope', () => {
  const time = Date.now();
  assert.deepEqual(parseXChatFrame(frame(time), '1'), { accountId: '1', senderId: '2', conversationId: '1:2', eventId: messageId, messageId, occurredAt: time });
  for (const input of [frame(time).subarray(0, -1), frame(time, { sender: '1' }), frame(time, { conversation: '8:2' }), frame(time, { detail: 6 }), 'heartbeat']) {
    assert.equal(parseXChatFrame(input, '1'), null);
  }
});

test('uses the notification owner and timestamp and excludes other notification types', () => {
  const now = Date.now();
  assert.deepEqual(parseFollowNotifications(followTimeline('1', now), '1', now), [{ accountId: '1', followerId: '2', followerUsername: 'Alice',
    eventId: `web-follow:1:notification-id:2:${now}`, occurredAt: new Date(now).toISOString() }]);
  for (const timeline of [followTimeline('3', now), followTimeline('1', now - 1), followTimeline('1', now, 'heart_icon')]) {
    assert.deepEqual(parseFollowNotifications(timeline, '1', now), []);
  }
});

test('accepts automatic incremental notification responses as well as the initial timeline', () => {
  const response = (variables: unknown, origin = 'https://x.com') => ({ url: () => `${origin}/i/api/graphql/fixture/NotificationsTimeline?variables=${encodeURIComponent(JSON.stringify(variables))}` });
  assert.equal(isNotificationResponse(response({ timeline_type: 'All' })), true);
  assert.equal(isNotificationResponse(response({ timeline_type: 'All', cursor: 'top-cursor' })), true);
  assert.equal(isNotificationResponse(response({ timeline_type: 'All', cursor: 'bottom-cursor' })), true);
  assert.equal(isNotificationResponse(response({ timeline_type: 'Mentions' })), false);
  assert.equal(isNotificationResponse(response({ timeline_type: 'All' }, 'https://example.com')), false);
});

test('keeps Unicode text intact and applies separate character and word timing ranges', async () => {
  const text = '你好 world 👩‍💻\nhello';
  const typed: string[] = [], waits: number[] = [];
  let count = 0;
  await typeDmText(text, async char => { typed.push(char); }, async ms => { waits.push(ms); }, () => count++ % 2 ? 0.9 : 0);
  assert.equal(typed.join(''), text);
  assert.ok(typed.includes('👩‍💻'));
  assert.ok(new Set(waits.filter(ms => ms >= 120)).size > 1);
  assert.ok(new Set(waits.filter(ms => ms <= 55)).size > 1);
  assert.ok(waits.every(ms => (ms >= 18 && ms <= 55) || (ms >= 120 && ms <= 260)));
});

test('chat page actions serialize within one account and another account can proceed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dm-lock-test-'));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const order: string[] = [];
  const first = withChatPageLock('1', async () => { order.push('first'); entered.resolve(); await release.promise; }, root);
  const second = entered.promise.then(() => withChatPageLock('1', async () => { order.push('second'); }, root));
  try {
    await entered.promise;
    await withChatPageLock('3', async () => { order.push('other'); }, root);
    assert.deepEqual(order, ['first', 'other']);
  } finally { release.resolve(); await Promise.allSettled([first, second]); rmSync(root, { recursive: true, force: true }); }
  assert.deepEqual(order, ['first', 'other', 'second']);
});

test('API DM uses the same per-account outbox and preserves ambiguous sends across restarts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dm-api-outbox-'));
  const calls: string[][] = [];
  const signal = new AbortController().signal;
  let outbox = createBrowserDmOutbox('1', 'owner', signal, () => null, root, async (...args) => {
    calls.push(args);
    if (args[2] === 'ambiguous') throw new Error('network lost');
  }, () => assert.fail('ambiguous API sends must not trigger browser fallback'));
  try {
    await assert.rejects(outbox.send('3', '2', 'hello'), /账号/);
    await outbox.send('1', '2', 'hello');
    await assert.rejects(outbox.send('1', '2', 'ambiguous'), /network lost/);
    outbox.close();
    outbox = createBrowserDmOutbox('1', 'owner', signal, () => null, root, async (...args) => { calls.push(args); });
    await assert.rejects(outbox.send('1', '2', 'ambiguous'), /待核实/);
    assert.deepEqual(calls, [['1', '2', 'hello'], ['1', '2', 'ambiguous']]);
    const db = new DatabaseSync(join(root, 'dm-outbox.sqlite'), { readOnly: true });
    try { assert.deepEqual(db.prepare('SELECT state FROM browser_dm_outbox ORDER BY rowid').all().map(row => row.state), ['sent', 'uncertain', 'failed']); }
    finally { db.close(); }
  } finally { outbox.close(); rmSync(root, { recursive: true, force: true }); }
});

test('aborting a throttled DM does not submit it or mark its result uncertain', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dm-throttle-abort-'));
  const controller = new AbortController();
  const sent: string[] = [];
  const outbox = createBrowserDmOutbox('1', 'owner', controller.signal, () => null, root, async (_account, _peer, text) => { sent.push(text); });
  try {
    await outbox.send('1', '2', 'first');
    const pending = outbox.send('1', '2', 'cancelled');
    const timer = setTimeout(() => controller.abort(), 20);
    try { await assert.rejects(pending, { name: 'AbortError' }); } finally { clearTimeout(timer); }
    assert.deepEqual(sent, ['first']);
    const db = new DatabaseSync(join(root, 'dm-outbox.sqlite'), { readOnly: true });
    try { assert.deepEqual(db.prepare('SELECT state FROM browser_dm_outbox ORDER BY rowid').all().map(row => row.state), ['sent', 'failed']); }
    finally { db.close(); }
  } finally { outbox.close(); rmSync(root, { recursive: true, force: true }); }
});

test('production browser outbox sends through a shadow DOM composer and isolates the account', { skip: process.env.XBOT_BROWSER_TEST !== '1', timeout: 15_000 }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  const root = mkdtempSync(join(tmpdir(), 'dm-production-outbox-'));
  const controller = new AbortController();
  const outbox = createBrowserDmOutbox('1', 'owner', controller.signal, () => null, root);
  try {
    const context = await browser.newContext();
    await context.route('https://x.com/**', route => route.fulfill({ contentType: 'text/html', body: `
      <a data-testid="AppTabBar_Profile_Link" href="/owner">Owner</a>
      <div id="chat"></div>
      <section id="messages"></section><script>
        const chat = document.querySelector('#chat').attachShadow({mode: 'open'});
        chat.innerHTML = '<div data-testid="dm-composer-container"><textarea data-testid="dm-composer-textarea"></textarea><button>Send message</button></div>';
        chat.querySelector('button').onclick=()=>{
          const editor=chat.querySelector('textarea');
          const row=document.createElement('div');row.dataset.dmMessageRow='';row.dataset.testid='message-out';row.dataset.sendStatus='sent';
          const content=document.createElement('div');content.dataset.testid='message-text-out';content.textContent=editor.value;
          editor.value='';row.append(content);document.querySelector('#messages').append(row);
        };
      </script>` }));
    const chat = await context.newPage(), notifications = await context.newPage(), main = await context.newPage();
    await Promise.all([chat.goto('https://x.com/i/chat/1-2'), notifications.goto('https://x.com/notifications'), main.goto('https://x.com/home')]);
    outbox.bind({ chat, notifications });
    await assert.rejects(outbox.send('3', '2', 'invalid'), /账号/);
    await outbox.send('1', '2', 'hello there');
    assert.equal(await chat.getByTestId('message-text-out').innerText(), 'hello there');
    assert.equal(main.url(), 'https://x.com/home');
    assert.equal(notifications.url(), 'https://x.com/notifications');
    const db = new DatabaseSync(join(root, 'dm-outbox.sqlite'), { readOnly: true });
    try { assert.deepEqual(db.prepare('SELECT account_id,peer_id,state FROM browser_dm_outbox').all().map(row => Object.values(row)), [['1', '2', 'sent']]); }
    finally { db.close(); }
    let submitted = false;
    await assert.rejects(sendBrowserDm(chat, notifications, '1', 'owner', '2', 'guard', controller.signal, () => null,
      () => { submitted = true; }, async () => {}, undefined, async () => { await chat.goto('https://x.com/i/chat/1-3'); }), /会话校验失败/);
    assert.equal(submitted, false);
    outbox.bind(undefined);
    await assert.rejects(outbox.send('1', '2', 'offline'), /尚未就绪/);

    const rejected = Promise.withResolvers<void>();
    const apiCalls: string[] = [];
    const hybrid = createBrowserDmOutbox('1', 'owner', controller.signal, () => null, root, async (_account, _peer, text) => {
      apiCalls.push(text);
      throw Object.assign(new Error('credits depleted'), { status: 402 });
    }, () => rejected.resolve());
    const sending = hybrid.send('1', '2', 'fallback');
    try {
      await rejected.promise;
      await chat.goto('https://x.com/i/chat/1-2');
      await withChatPageLock('1', async () => hybrid.bind({ chat, notifications }), root);
      await sending;
      assert.deepEqual(apiCalls, ['fallback']);
      assert.equal(await chat.getByTestId('message-text-out').innerText(), 'fallback');
      const db = new DatabaseSync(join(root, 'dm-outbox.sqlite'), { readOnly: true });
      try { assert.deepEqual(db.prepare('SELECT state FROM browser_dm_outbox ORDER BY rowid').all().map(row => row.state), ['sent', 'failed', 'sent']); }
      finally { db.close(); }
    } finally {
      controller.abort();
      await sending.catch(() => {});
      hybrid.close();
    }
  } finally { controller.abort(); outbox.close(); await browser.close(); rmSync(root, { recursive: true, force: true }); }
});

test('uses a WebSocket event to read the matching message after unlocking X Chat in the page', { skip: process.env.XBOT_BROWSER_TEST !== '1', timeout: 22_000 }, async t => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error('Fixture did not receive the expected browser events')), 16_000); });
  let watching: Promise<void> | undefined;
  try {
    const context = await browser.newContext();
    const chatPage = Promise.withResolvers<Page>();
    const notificationsPage = Promise.withResolvers<Page>();
    const notificationsRecovered = Promise.withResolvers<void>();
    const connected = Promise.withResolvers<void>();
    const follow = Promise.withResolvers<string>();
    const body = Promise.withResolvers<string>();
    const detected: string[] = [];
    const realNow = Date.now.bind(Date);
    const now = realNow();
    let clockOffset = 0;
    t.mock.method(Date, 'now', () => realNow() + clockOffset);
    const firstConnectionPoll = Promise.withResolvers<void>();
    context.once('page', page => chatPage.resolve(page));
    await context.route('https://x.com/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/NotificationsTimeline')) {
        await route.fulfill({ json: followTimeline('1', now) });
        return;
      }
      if (url.pathname === '/notifications') {
        await route.fulfill({ contentType: 'text/html', body: `<script>fetch('/i/api/graphql/fixture/NotificationsTimeline?variables=' + encodeURIComponent(JSON.stringify({timeline_type:'All',cursor:'top-cursor'})));</script>` });
        return;
      }
      await route.fulfill({ contentType: 'text/html', body: `
        <a href="/owner" data-testid="AppTabBar_Profile_Link">Owner</a>
        <a href="/i/chat/1-2" id="chat">Conversation</a>
        <div data-testid="xchatEmbedOverlays" id="overlay"></div><section id="body"></section>
        <script>
          document.querySelector('#chat').onclick = event => {
            event.preventDefault(); history.pushState({}, '', '/i/chat/pin/recovery');
            const overlay = document.querySelector('#overlay');
            overlay.innerHTML = '<div role="dialog"><h2>输入密码</h2>' + '<input type="text" inputmode="numeric" maxlength="1">'.repeat(4) + '</div>';
            overlay.oninput = () => {
              if (Array.from(overlay.querySelectorAll('input')).map(input => input.value).join('') !== '2468') return;
              overlay.innerHTML = '';
              history.pushState({}, '', '/i/chat/1-2/');
              document.querySelector('#body').innerHTML = '<div data-testid="message-text-unrelated">Ignore this earlier message</div><div data-testid="message-text-${messageId}">Verified fixture text</div>';
            };
          };
        </script>` });
    });
    watching = watchBrowserActivity(context, { accountId: '1', username: 'owner', since: now, signal: controller.signal,
      getPin: () => {
        // The live page can take longer than 30 seconds to open its first socket.
        if (!clockOffset) {
          clockOffset = 45_000;
          setImmediate(firstConnectionPoll.resolve);
          return null;
        }
        return '2468';
      }, onConnection: ready => { if (ready) connected.resolve(); }, onFollow: event => follow.resolve(event.followerId),
      onPagesReady: pages => notificationsPage.resolve(pages.notifications), onNotificationRecovery: notificationsRecovered.resolve,
      onChat: event => { detected.push(event.messageId); }, onChatText: (_event, text) => body.resolve(text) });
    const page = await Promise.race([chatPage.promise, expired]);
    await page.getByTestId('AppTabBar_Profile_Link').waitFor({ timeout: 5_000 });
    await Promise.race([firstConnectionPoll.promise, expired, watching.then(() => assert.fail('Listener stopped before its first connection'))]);
    const socket = Object.assign(new EventEmitter(), { url: () => 'wss://chat-ws.x.com/ws', isClosed: () => false });
    (page as unknown as EventEmitter).emit('websocket', socket);
    await Promise.race([connected.promise, expired]);
    socket.emit('framereceived', { payload: frame(now, { sender: '1' }) });
    socket.emit('framereceived', { payload: frame(now) });
    socket.emit('framereceived', { payload: frame(now) });
    assert.deepEqual(await Promise.race([Promise.all([follow.promise, body.promise]), expired]), ['2', 'Verified fixture text']);
    assert.deepEqual(detected, [messageId]);
    clockOffset += 121_000;
    const notifications = await notificationsPage.promise;
    await notifications.evaluate(async () => {
      await fetch('/i/api/graphql/fixture/NotificationsTimeline?variables=' + encodeURIComponent(JSON.stringify({ timeline_type: 'All' })));
    });
    await Promise.race([notificationsRecovered.promise, expired]);
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await browser.close();
    await watching;
  }
});

test('reads a message through a direct conversation fallback when its list link is not loaded', { skip: process.env.XBOT_BROWSER_TEST !== '1', timeout: 15_000 }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  const controller = new AbortController();
  try {
    const page = await browser.newPage();
    await page.route('https://x.com/**', route => route.fulfill({ contentType: 'text/html', body: new URL(route.request().url()).pathname === '/i/chat'
      ? '<div data-testid="dm-conversation-scroller">Inbox without the target link</div>'
      : `<div data-testid="message-text-${messageId}">Exact incoming text</div><div data-testid="message-text-unrelated">Other text</div>` }));
    await page.goto('https://x.com/i/chat');
    const event = { eventId: messageId, messageId, accountId: '1', senderId: '2', conversationId: '2:1' };
    assert.equal(await readBrowserChatText(page, event, async () => {}, controller.signal), 'Exact incoming text');
    assert.equal(page.url(), 'https://x.com/i/chat/1-2');
    assert.equal(await readBrowserChatText(page, { ...event, senderId: '3' }, async () => {}, controller.signal), null);
  } finally { controller.abort(); await browser.close(); }
});

test('distinguishes X Chat passcode rejection from a recovery page where no PIN entry was possible', { skip: process.env.XBOT_BROWSER_TEST !== '1', timeout: 12_000 }, async t => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  const signal = AbortSignal.timeout(10_000);
  try {
    const page = await browser.newPage();
    await page.route('https://x.com/**', route => route.fulfill({ contentType: 'text/html', body: `
      <main data-testid="xchatEmbedRoute"></main>
      <div id="pin-screen"></div>
      <template id="pin-form">
        <h1 data-testid="pin-title">Enter Passcode</h1>
        <div data-testid="pin-code-input-container">
          <input type="text" inputmode="numeric" aria-label="Digit 1 of 4">
        </div>
        <p id="error" role="alert"></p>
      </template>
      <script>
        const recovery = document.querySelector('#pin-screen').attachShadow({mode: 'open'});
        recovery.append(document.querySelector('#pin-form').content.cloneNode(true));
        recovery.querySelector('input').oninput = () => recovery.querySelector('#error').textContent = 'Passcode is incorrect';
      </script>` }));
    await page.goto('https://x.com/i/chat/pin/recovery?from=%2Fi%2Fchat');
    const failIfSending = () => assert.fail('PIN recovery must finish before sending');
    let entries = 0;
    const send = (getPin: () => string | null) => sendBrowserDm(page, page, '1', 'owner', '2', 'hello', signal,
      getPin, failIfSending, undefined, () => { entries++; });
    await assert.rejects(send(() => '2468'), /XChat 拒绝了已保存的 PIN/);
    assert.equal(entries, 1);

    await page.reload();
    await page.getByTestId('pin-code-input-container').evaluate(element => element.remove());
    const realNow = Date.now.bind(Date);
    let clockOffset = 0;
    t.mock.method(Date, 'now', () => realNow() + clockOffset);
    await assert.rejects(send(() => { clockOffset = 46_000; return '2468'; }), /未识别到可用的 PIN 输入框/);
    assert.equal(entries, 1);

    clockOffset = 0;
    await assert.rejects(send(() => { clockOffset = 46_000; return null; }), /没有可用的已保存 PIN/);
    assert.equal(entries, 1);
  } finally { await browser.close(); }
});

test('runs follow welcome and WS reply through the chat composer while the main and notification tabs stay bound', { skip: process.env.XBOT_BROWSER_TEST !== '1', timeout: 20_000 }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  const root = mkdtempSync(join(tmpdir(), 'dm-web-test-'));
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
  const ready = Promise.withResolvers<{ main: Page; chat: Page; notifications: Page }>();
  const welcomed = Promise.withResolvers<void>();
  const ended = new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Fixture timed out')), { once: true }));
  const output = ['hello, thanks for following and nice to connect with you!', '收到 👩‍💻, thanks for your reply!'];
  const prompts: string[] = [], sent: string[] = [], navigations: string[] = [];
    let testRun: Promise<boolean> | undefined;
  try {
    const context = await browser.newContext();
    await context.exposeBinding('recordSend', (_, value: string) => { sent.push(value); });
    await context.route('https://x.com/**', async route => {
      const pathname = new URL(route.request().url()).pathname;
      navigations.push(pathname);
      if (pathname.endsWith('/NotificationsTimeline')) {
        await route.fulfill({ json: followTimeline('1', Date.now()) });
      } else if (pathname === '/notifications') {
        await route.fulfill({ contentType: 'text/html', body: '<script>fetch(\'/i/api/graphql/fixture/NotificationsTimeline?variables=\' + encodeURIComponent(JSON.stringify({timeline_type:"All"})));</script>' });
      } else if (pathname === '/home') {
        await route.fulfill({ contentType: 'text/html', body: '<main id="main-only">Main page</main>' });
      } else {
        await route.fulfill({ contentType: 'text/html', body: `
          <a href="/owner" data-testid="AppTabBar_Profile_Link">Owner</a>
          <a id="peer" href="/i/chat/1-2">Peer</a><div id="messages"></div>
          <div data-testid="xchatEmbedRoute" hidden>
            <h1>Enter Passcode</h1>
            <div data-testid="pin-code-input-container" role="group" aria-label="Passcode">
              <div aria-hidden="true"><span></span><span></span><span></span><span></span></div>
              <input type="text" inputmode="numeric" aria-label="Digit 1 of 4">
            </div>
            <button type="button">Forgot passcode</button>
            <a href="#reset">Create a new passcode</a>
          </div>
          <div data-testid="dm-composer-container" hidden><textarea data-testid="dm-composer-textarea" aria-label="Message"></textarea><button>Send message</button></div>
          <script>
            const composer = document.querySelector('[data-testid="dm-composer-container"]');
            const recovery = document.querySelector('[data-testid="xchatEmbedRoute"]');
            const passcode = recovery.querySelector('input');
            const editor = document.querySelector('textarea');
            const openConversation = () => { history.pushState({}, '', '/i/chat/1-2'); composer.hidden = false; };
            let index = 0;
            document.querySelector('#peer').onclick = event => {
              event.preventDefault(); history.pushState({}, '', '/i/chat/pin/recovery?from=%2Fi%2Fchat');
              recovery.hidden = false;
            };
            passcode.oninput = () => {
              if (passcode.value !== '2468') return;
              recovery.hidden = true;
              openConversation();
            };
            composer.querySelector('button').onclick = () => {
              const value = editor.value;
              editor.value = '';
              const row = document.createElement('div'), message = document.createElement('div');
              row.dataset.dmMessageRow = ''; row.dataset.testid = 'message-sent-' + ++index; row.dataset.sendStatus = 'sent';
              message.dataset.testid = 'message-text-sent-' + index; message.textContent = value;
              row.append(message); document.querySelector('#messages').append(row);
              window.recordSend(value);
            };
          </script>` });
      }
    });
    testRun = runBrowserDmTest(context, { accountId: '1', username: 'owner', peer: '2', root, signal,
      getPin: () => '2468', isFollowing: () => true, wait: async () => {}, onPages: ready.resolve,
      onStage: stage => { if (stage.includes('欢迎私信已发送')) welcomed.resolve(); },
      llm: { chat: { completions: { create: async request => {
        prompts.push(request.messages.at(-1).content);
        return { choices: [{ finish_reason: 'stop', message: { content: output[prompts.length - 1] } }] };
      } } } },
    });
    void testRun.catch(() => {});
    const { chat, main, notifications } = await Promise.race([ready.promise, ended, testRun.then(() => { throw new Error('Test shut down before binding all tabs'); })]);
    await Promise.race([welcomed.promise, ended, testRun.then(() => { throw new Error('Test shut down before welcome'); })]);
    assert.equal(main.url(), 'https://x.com/home');
    assert.equal(notifications.url(), 'https://x.com/notifications');
    assert.equal(chat.url(), 'https://x.com/i/chat/1-2');
    await chat.evaluate(({ id, text }) => {
      const message = document.createElement('div');
      message.dataset.testid = `message-text-${id}`;
      message.textContent = text;
      document.querySelector('#messages')!.append(message);
    }, { id: messageId, text: 'Could you share more details?' });
    const socket = Object.assign(new EventEmitter(), { url: () => 'wss://chat-ws.x.com/ws', isClosed: () => false });
    (chat as unknown as EventEmitter).emit('websocket', socket);
    socket.emit('framereceived', { payload: frame(Date.now(), { sender: '3', conversation: '1:3' }) });
    socket.emit('framereceived', { payload: frame(Date.now()) });
    socket.emit('framereceived', { payload: frame(Date.now()) });
    assert.equal(await Promise.race([testRun, ended]), true);
    assert.deepEqual(sent, output);
    assert.equal(prompts.length, 2);
    assert.deepEqual(JSON.parse(prompts[1]).messages.map(message => message.text), [output[0], 'Could you share more details?']);
    assert.equal(navigations.filter(path => path === '/home').length, 1);
    const db = new DatabaseSync(join(root, 'dm-web-test.sqlite'), { readOnly: true });
    try { assert.deepEqual(db.prepare('SELECT account_id, peer, state FROM dm_test_outbox ORDER BY rowid').all().map(row => Object.values(row)), [['1', '2', 'sent'], ['1', '2', 'sent']]); }
    finally { db.close(); }
  } finally {
    controller.abort();
    await browser.close();
    await testRun?.catch(() => {});
    rmSync(root, { force: true, recursive: true });
  }
});
