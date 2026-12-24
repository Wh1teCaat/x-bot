import { checkXVerification } from '../browser/x-verification.ts';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Browser, BrowserContext, Page, Response, WebSocket } from 'playwright';
import { readBrowserAccountPath } from '../account/account-readiness.ts';
import { BitBrowserClient, bitBrowserHeadless } from '../browser/bitbrowser-client.ts';
import { closeBitBrowserWindow } from '../browser/bitbrowser-pool-state.ts';
import { connectBitBrowserCDP } from '../browser/browser-connection.ts';
import { findCookieFile, loadCookieJar } from '../browser/cookies.ts';
import type { ChatEvent, FollowEvent } from './activity-stream.ts';
import { parseXChatFrame } from './xchat-websocket.ts';
import { bindTaskPage } from '../browser/task-pages.ts';
import { clickBrowserElement } from '../browser/browser-interaction.ts';

const site = 'https://x.com';
const notificationInterval = 60_000;
const rateLimitDelay = 15 * 60_000;
const numberId = /^\d{1,19}$/;

export function parseFollowNotifications(body: any, accountId: string, after: number): FollowEvent[] {
  const user = body?.data?.viewer_v2?.user_results?.result;
  const instructions = user?.notification_timeline?.timeline?.instructions;
  if (user?.rest_id !== accountId || !Array.isArray(instructions)) return [];
  const events: FollowEvent[] = [];
  for (const instruction of instructions) {
    if (!Array.isArray(instruction?.entries)) continue;
    for (const entry of instruction.entries) {
      const item = entry?.content?.itemContent;
      if (item?.itemType !== 'TimelineNotification' || item.notification_icon !== 'person_icon' || !Array.isArray(item.template?.from_users)) continue;
      const time = item.timestamp_ms;
      const timestamp = typeof time === 'string' && !/^\d+$/.test(time) ? Date.parse(time) : Number(time);
      const entryId = item.id ?? entry.entryId;
      if (!Number.isSafeInteger(timestamp) || timestamp < after || timestamp > Date.now() + 60_000 || typeof entryId !== 'string' || !entryId || entryId.length > 256) continue;
      for (const source of item.template.from_users) {
        const author = source?.user_results?.result, followerId = author?.rest_id;
        if (typeof followerId !== 'string' || !numberId.test(followerId) || followerId === accountId) continue;
        const handle = author?.core?.screen_name ?? author?.legacy?.screen_name;
        events.push({ eventId: `web-follow:${accountId}:${entryId}:${followerId}:${timestamp}`, accountId, followerId,
          followerUsername: typeof handle === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(handle) ? handle : '', occurredAt: new Date(timestamp).toISOString() });
      }
    }
  }
  return events;
}

export function isNotificationResponse(response: Pick<Response, 'url'>) {
  const url = new URL(response.url());
  if (url.origin !== site || !url.pathname.endsWith('/NotificationsTimeline')) return false;
  try {
    const variables = JSON.parse(url.searchParams.get('variables') ?? '{}');
    return variables.timeline_type === 'All';
  } catch { return false; }
}

type WatchOptions = { accountId: string; username: string; signal: AbortSignal; since: number; getPin: () => string | null;
  pages?: { chat: Page; notifications: Page }; withChat?: <T>(action: () => Promise<T>) => Promise<T>;
  acceptsChat?: (event: ChatEvent) => boolean;
  onPinEntered?: () => void;
  onPagesReady?: (pages: { chat: Page; notifications: Page }) => void;
  onNotificationRecovery?: () => void;
  onChat: (event: ChatEvent) => void; onChatText: (event: ChatEvent, text: string) => void;
  onFollow: (event: FollowEvent) => void; onConnection: (connected: boolean) => void };

const enterPinText = /(?:enter|input|unlock|recover).{0,38}\b(?:PIN|passcode)\b|(?:输入|輸入|解锁|解鎖).{0,12}(?:PIN|密码|密碼)/i;
const createPinText = /(?:create|set up|new).{0,16}\b(?:PIN|passcode)\b|(?:创建|建立|设置|設定|新).{0,8}(?:PIN|密码|密碼)/i;
const recoveryPinTitle = /^(?:Enter (?:your )?(?:PIN|passcode)|(?:请)?(?:输入|輸入)(?:PIN|密码|密碼))$/i;

export function browserChatPinPrompt(page: Page) {
  return page.getByText(enterPinText).or(page.getByText(createPinText)).filter({ visible: true }).first();
}

/** Ask the website to unlock X Chat using the account's existing PIN. */
export async function unlockBrowserChat(page: Page, pin: string): Promise<boolean> {
  const url = new URL(page.url());
  const pathname = url.pathname.replace(/\/+$/, '');
  if (url.origin !== site || !/^\d{4}$/.test(pin) || pathname === '/i/chat/pin/creation') return false;
  const recovery = pathname === '/i/chat/pin/recovery';
  const prompt = page.getByText(enterPinText).filter({ visible: true });
  if (!recovery && !await prompt.first().isVisible()) return false;
  const modal = page.getByRole('dialog').filter({ has: prompt }).filter({ visible: true });
  const overlays = page.getByTestId('xchatEmbedOverlays');
  const scope = await modal.count() === 1 ? modal : recovery ? overlays.or(page.getByTestId('xchatEmbedRoute')) : overlays;
  if (await scope.getByText(createPinText).filter({ visible: true }).first().isVisible()) {
    // A recovery screen can also offer to create a new passcode.
    const recoveryTitle = scope.getByText(recoveryPinTitle).filter({ visible: true }).first();
    if (!recovery || !await recoveryTitle.isVisible()) return false;
  }
  // The standalone recovery screen renders its PIN control outside the chat containers.
  const standaloneRecovery = recovery && await page.getByTestId('pin-title').filter({ hasText: recoveryPinTitle, visible: true }).count() === 1;
  const pinContainer = standaloneRecovery ? page.getByTestId('pin-code-input-container') : scope.getByTestId('pin-code-input-container');
  const slots = scope.locator('input[maxlength="1"]:visible');
  const single = scope.locator('input[maxlength="4"]:visible, input[data-input-otp]:visible, input[type="password"]:visible')
    .or(pinContainer.locator('input[type="text"][inputmode="numeric"]:visible'));
  if (await slots.count() === 4) {
    for (let n = 0; n < 4; n++) await slots.nth(n).press(pin[n], { timeout: 3_000 });
  } else if (await single.count() === 1) await single.fill(pin, { timeout: 3_000 });
  else return false;
  if (page.url() === url.href) {
    const submit = scope.getByRole('button', { name: /^(?:Unlock|Continue|Confirm|Verify|Next|解锁|解鎖|继续|繼續|确认|確認|验证|驗證|下一步)$/i }).filter({ visible: true });
    if (await submit.count() === 1 && await submit.isEnabled()) await clickBrowserElement(page, submit, { timeout: 3_000 });
  }
  return true;
}

export async function readBrowserChatText(page: Page, event: ChatEvent, tryUnlock: () => Promise<void>, signal: AbortSignal): Promise<string | null> {
  const participants = event.conversationId.split(':');
  if (participants.length !== 2 || !participants.every(id => numberId.test(id)) || event.accountId === event.senderId ||
    !participants.includes(event.accountId) || !participants.includes(event.senderId)) return null;
  const route = `/i/chat/${participants.sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1).join('-')}`;
  const conversation = page.locator(`a[href="${route}"]`).first();
  const text = page.getByTestId(`message-text-${event.messageId}`);
  const pinPrompt = browserChatPinPrompt(page);
  const deadline = Date.now() + 18_000;
  const directAfter = Date.now() + 6_000;
  let directOpened = false;
  while (!signal.aborted && Date.now() < deadline) {
    const pathname = new URL(page.url()).pathname.replace(/\/+$/, '');
    if (pathname === route && await text.isVisible()) return (await text.innerText()).trim() || null;
    await tryUnlock();
    if (new URL(page.url()).pathname.replace(/\/+$/, '') !== route && await conversation.isVisible()) {
      // Use the SPA link so navigating between conversations keeps the socket alive.
      await clickBrowserElement(page, conversation, { timeout: 1_500, signal }).catch(() => {});
    } else if (!directOpened && Date.now() >= directAfter && new URL(page.url()).origin === site &&
      /^\/i\/chat(?:\/|$)/.test(page.url().slice(site.length)) && !page.url().includes('/pin/') &&
      new URL(page.url()).pathname.replace(/\/+$/, '') !== route && !await pinPrompt.isVisible()) {
      directOpened = true;
      await page.goto(`${site}${route}`, { waitUntil: 'domcontentloaded', timeout: 12_000 });
    }
    await delay(400, undefined, { signal });
  }
  return null;
}

export async function watchBrowserActivity(context: BrowserContext, opts: WatchOptions) {
  const local = new AbortController();
  const signal = AbortSignal.any([local.signal, opts.signal]);
  const chat = opts.pages?.chat ?? await context.newPage();
  let notifications = opts.pages?.notifications;
  const withChat = opts.withChat ?? (async <T>(action: () => Promise<T>) => action());
  let socket: WebSocket | undefined;
  let authenticated = false, connected = false, nextNotificationLoad = 0;
  let lastNotificationAt = Date.now();
  let socketDeadline = 0, hadSocket = false;
  const seen = new Set<string>(), pending: ChatEvent[] = [];
  let messageWork = Promise.resolve(), attemptedPin: string | null = null, queuedMessages = 0;
  const lost = () => local.abort(new Error('监听页面已关闭或崩溃'));
  const update = () => {
    const ready = !signal.aborted && authenticated && !!notifications && !!socket && !socket.isClosed();
    if (ready === connected) return;
    connected = ready;
    opts.onConnection(ready);
  };
  const dispatch = <T extends ChatEvent | FollowEvent>(event: T, handler: (event: T) => void) => {
    if (signal.aborted || seen.has(event.eventId)) return;
    handler(event);
    seen.add(event.eventId);
    if (seen.size > 10_000) seen.delete(seen.values().next().value!);
  };
  const tryUnlock = async () => {
    const pin = opts.getPin();
    if (pin && /^\d{4}$/.test(pin) && pin !== attemptedPin) {
      try {
        if (await unlockBrowserChat(chat, pin)) {
          attemptedPin = pin;
          opts.onPinEntered?.();
        }
      } catch { attemptedPin = pin; }
    }
  };
  const prepareMessage = (event: ChatEvent) => {
    opts.onChat(event);
    if (queuedMessages >= 100) { console.warn('网页私信正文队列已满，保留本次收到的事件记录。'); return; }
    queuedMessages++;
    messageWork = messageWork.then(async () => {
      if (signal.aborted) return;
      const text = await withChat(() => readBrowserChatText(chat, event, tryUnlock, signal));
      if (text && !signal.aborted) opts.onChatText(event, text);
      else if (!signal.aborted) console.warn(`网页私信正文暂不可用，消息 ID ${event.messageId}。`);
    }).catch(() => {
      if (!signal.aborted) console.warn(`网页私信正文读取失败，消息 ID ${event.messageId}。`);
    }).finally(() => { queuedMessages--; });
  };
  chat.on('close', lost);
  chat.on('crash', lost);
  chat.on('websocket', candidate => {
    const url = new URL(candidate.url());
    if (url.origin !== 'wss://chat-ws.x.com' || url.pathname !== '/ws') return;
    socket = candidate;
    hadSocket = true;
    update();
    const disconnected = () => {
      if (socket !== candidate) return;
      socket = undefined;
      socketDeadline = Date.now() + 30_000;
      update();
    };
    candidate.on('close', disconnected);
    candidate.on('socketerror', disconnected);
    candidate.on('framereceived', ({ payload }) => {
      if (candidate !== socket || signal.aborted) return;
      const event = parseXChatFrame(payload, opts.accountId);
      if (!event || event.occurredAt < opts.since || (opts.acceptsChat && !opts.acceptsChat(event))) return;
      try {
        if (authenticated) dispatch(event, prepareMessage);
        else if (pending.length < 100) pending.push(event);
      } catch { local.abort(new Error('处理 WebSocket 消息失败')); }
    });
  });

  const onNotification = async (response: Response) => {
    if (!isNotificationResponse(response) || signal.aborted) return;
    if (response.status() === 429) {
      nextNotificationLoad = Date.now() + rateLimitDelay;
      return;
    }
    if (!response.ok()) return;
    const body = await response.json();
    const viewer = body?.data?.viewer_v2?.user_results?.result;
    if (signal.aborted || viewer?.rest_id !== opts.accountId) return;
    const now = Date.now();
    nextNotificationLoad = Math.max(nextNotificationLoad, now + notificationInterval);
    if (Array.isArray(viewer.notification_timeline?.timeline?.instructions)) {
      const recovered = now - lastNotificationAt >= 2 * notificationInterval;
      lastNotificationAt = now;
      if (recovered) opts.onNotificationRecovery?.();
    }
    for (const event of parseFollowNotifications(body, opts.accountId, opts.since)) dispatch(event, opts.onFollow);
  };

  try {
    await bindTaskPage(context, chat, 'chat');
    await chat.goto(`${site}/i/chat`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    signal.throwIfAborted();
    checkXVerification(chat.url());
    const owner = await readBrowserAccountPath(chat);
    checkXVerification(chat.url());
    if (owner?.toLowerCase() !== `/${opts.username.toLowerCase()}`) throw new Error('聊天页登录身份与授权账号不一致，请检查 Cookie');
    authenticated = true;
    if (!hadSocket) socketDeadline = Date.now() + 90_000;
    for (const event of pending.splice(0)) dispatch(event, prepareMessage);
    update();
    notifications ??= await context.newPage();
    await bindTaskPage(context, notifications, 'notifications');
    notifications.on('close', lost);
    notifications.on('crash', lost);
    notifications.on('response', response => { void onNotification(response).catch(() => { if (!signal.aborted) console.warn('通知响应暂时无法读取，将继续监听。'); }); });
    opts.onPagesReady?.({ chat, notifications });
    await notifications.goto(`${site}/notifications`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    update();
    nextNotificationLoad = Math.max(nextNotificationLoad, Date.now() + notificationInterval);
    while (!signal.aborted) {
      await delay(5_000, undefined, { signal });
      checkXVerification(chat.url());
      checkXVerification(notifications.url());
      if (!queuedMessages) await withChat(tryUnlock);
      if (!socket && Date.now() >= socketDeadline) {
        throw new Error(hadSocket ? 'X Chat WebSocket 已断开，准备重连' : 'X Chat 首次连接在 90 秒内未就绪');
      }
      if (Date.now() >= nextNotificationLoad) {
        nextNotificationLoad = Date.now() + notificationInterval;
        await notifications.reload({ waitUntil: 'domcontentloaded', timeout: 25_000 });
      }
    }
    signal.throwIfAborted();
  } catch (error) {
    if (!opts.signal.aborted) {
      if (local.signal.aborted) throw local.signal.reason;
      throw error;
    }
  } finally {
    local.abort();
    update();
    await Promise.allSettled([chat.close(), notifications?.close()]);
    await messageWork;
  }
}

export async function withBitBrowserActivityContext<T>(apiUrl: string, accountId: string, signal: AbortSignal, action: (context: BrowserContext) => Promise<T>,
  { cookies, extensions = [] }: { cookies?: Awaited<ReturnType<BrowserContext['cookies']>>; extensions?: string[] } = {}) {
  if (!cookies) {
    const file = await findCookieFile(accountId);
    if (!file) throw new Error('账号缺少 Cookie 文件');
    cookies = (await loadCookieJar(file)).cookies;
  }
  const client = new BitBrowserClient(apiUrl);
  const windowName = `x-bot-activity-${accountId}-${randomBytes(4).toString('hex')}`;
  await client.health();
  signal.throwIfAborted();
  const id = await client.createActivityWindow(windowName);
  let browser: Browser | undefined, opened = false;
  const onAbort = () => { void browser?.close().catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (!await client.isolated(id)) throw new Error('监听窗口数据同步未关闭');
    signal.throwIfAborted();
    opened = true;
    const { ws } = await client.open(id, extensions, { loadExtensions: extensions.length > 0, headless: bitBrowserHeadless() });
    signal.throwIfAborted();
    browser = await connectBitBrowserCDP(ws);
    signal.throwIfAborted();
    const context = browser.contexts()[0];
    if (!context) throw new Error('监听窗口没有浏览器上下文');
    await context.addCookies(cookies);
    return await action(context);
  } finally {
    signal.removeEventListener('abort', onAbort);
    const closed = !opened || await closeBitBrowserWindow(client, id, browser).then(() => true, () => false);
    if (closed) await client.deleteWindow(id).catch(() => console.warn(`监听窗口 ${windowName} 未能自动清理。`));
    else console.warn(`监听窗口 ${windowName} 未能确认关闭。`);
  }
}
