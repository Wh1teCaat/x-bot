import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright';
import { readBrowserAccountPath } from '../account/account-readiness.ts';
import { unlockBrowserChat } from './browser-activity.ts';

const site = 'https://x.com';
const ids = /^\d{1,19}$/;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const words = new Intl.Segmenter(undefined, { granularity: 'word' });

export async function typeDmText(text: string, insert: (character: string) => Promise<void>, wait: (ms: number) => Promise<void>, random = Math.random) {
  let typedWord = false;
  for (const { segment, isWordLike } of words.segment(text)) {
    if (isWordLike && typedWord) await wait(120 + Math.floor(random() * 141));
    for (const { segment: character } of graphemes.segment(segment)) {
      await insert(character);
      await wait(18 + Math.floor(random() * 38));
    }
    if (isWordLike) typedWord = true;
  }
}

export async function sendBrowserDm(page: Page, main: Page, accountId: string, username: string, peer: string, text: string, signal: AbortSignal, getPin: () => string | null, submitting: () => void,
  wait = (ms: number) => delay(ms, undefined, { signal }), onPinEntered?: () => void, beforeSubmit: () => Promise<void> = async () => {}) {
  if (!text || text.length > 1_000) throw new Error('私信测试文本为空或过长');
  const conversation = [accountId, peer].sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1).join('-');
  const path = `/i/chat/${conversation}`;
  const pathname = () => new URL(page.url()).pathname.replace(/\/+$/, '');
  const current = () => new URL(page.url()).origin === site && pathname() === path;
  const link = page.locator(`a[href="${path}"]`).first();
  const composer = page.getByTestId('dm-composer-container');
  const input = composer.getByTestId('dm-composer-textarea');
  const button = composer.getByRole('button', { name: /^(?:Send(?: message)?|发送(?:私信|消息)?|傳送(?:訊息)?)$/i });
  const rows = page.locator('[data-dm-message-row][data-testid]');
  let triedPin = false, directOpened = false, retryNavigationAt = 0;
  const rejectedPin = page.getByText(/incorrect (?:PIN|passcode)|wrong (?:PIN|passcode)|密码错误|密码不正确|密码有误|PIN.{0,8}错误/i).filter({ visible: true }).first();
  const directAfter = Date.now() + 6_000;
  const readyBy = Date.now() + 45_000;
  while ((!current() || !await input.isVisible()) && Date.now() < readyBy) {
    signal.throwIfAborted();
    if (await rejectedPin.isVisible()) throw new Error('XChat 拒绝了已保存的 PIN');
    const pin = getPin();
    if (!triedPin && pin && await unlockBrowserChat(page, pin)) { triedPin = true; onPinEntered?.(); }
    if (!current() && pathname().startsWith('/i/chat') && pathname() !== '/i/chat/pin/recovery' && Date.now() >= retryNavigationAt) {
      if (await link.isVisible()) {
        retryNavigationAt = Date.now() + 2_000;
        await link.click({ timeout: 2_000 }).catch(() => {});
      } else if (!directOpened && Date.now() >= directAfter && await page.getByTestId('dm-conversation-scroller').isVisible()) {
        directOpened = true;
        await page.goto(`${site}${path}`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      }
    }
    await delay(300, undefined, { signal });
  }
  if (!current()) throw new Error(pathname() === '/i/chat/pin/recovery' ? '提交 PIN 后仍停留在 XChat 恢复页' : '发信前未进入目标会话');
  const owner = await readBrowserAccountPath(page, 1_500) || await readBrowserAccountPath(main, 4_000);
  if (owner?.toLowerCase() !== `/${username.toLowerCase()}`) throw new Error('发信前账号校验失败');
  await input.waitFor({ timeout: 2_000 });
  const draft = () => input.evaluate(element => element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement ? element.value : (element as HTMLElement).innerText);
  if ((await draft()).trim()) throw new Error('会话里已有草稿');
  const existing = new Set(await rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-testid'))));
  await page.bringToFront();
  await input.focus({ timeout: 4_000 });
  await typeDmText(text, async character => {
    signal.throwIfAborted();
    if (!current()) throw new Error('输入时目标会话发生变化');
    await page.keyboard.insertText(character);
  }, wait);
  await beforeSubmit();
  if (!current() || (await draft()).trim() !== text.trim()) throw new Error('发送前正文或会话校验失败');
  signal.throwIfAborted();
  submitting();
  await button.click({ timeout: 5_000 });
  const confirmedBy = Date.now() + 15_000;
  while (Date.now() < confirmedBy && current()) {
    const visible = await rows.evaluateAll(elements => elements.map(element => ({ key: element.getAttribute('data-testid'), status: element.getAttribute('data-send-status'), text: element.querySelector<HTMLElement>('[data-testid^="message-text-"]')?.innerText.trim() })));
    if (visible.some(row => !existing.has(row.key) && row.text === text.trim() && /^(?:sent|delivered|read)$/i.test(row.status ?? ''))) return;
    await delay(250, undefined, { signal });
  }
  throw new Error('未观察到已发送的消息');
}
