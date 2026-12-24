import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright';
import { readBrowserAccountPath } from '../account/account-readiness.ts';
import { clickBrowserElement, typeBrowserText } from '../browser/browser-interaction.ts';
import { browserChatPinPrompt, unlockBrowserChat } from './browser-activity.ts';

export { typeDmText } from '../browser/browser-interaction.ts';

const site = 'https://x.com';
const ids = /^\d{1,19}$/;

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
  const rejectedPin = page.getByText(/\b(?:incorrect|wrong|invalid) (?:PIN|passcode)\b|\b(?:PIN|passcode) (?:is )?(?:incorrect|wrong|invalid)\b|(?:PIN|密码|密碼).{0,8}(?:错误|錯誤|不正确|不正確|有误|有誤)/i).filter({ visible: true }).first();
  const pinPrompt = browserChatPinPrompt(page);
  const directAfter = Date.now() + 6_000;
  const readyBy = Date.now() + 45_000;
  while ((!current() || !await input.isVisible()) && Date.now() < readyBy) {
    signal.throwIfAborted();
    if (await rejectedPin.isVisible()) throw new Error('XChat 拒绝了已保存的 PIN');
    if (pathname() === '/i/chat/pin/creation') throw new Error('XChat 尚未创建 PIN，请先在浏览器完成初始化');
    const pin = getPin();
    if (!triedPin && pin && await unlockBrowserChat(page, pin)) { triedPin = true; onPinEntered?.(); }
    if (!current() && pathname().startsWith('/i/chat') && !pathname().includes('/pin/') && Date.now() >= retryNavigationAt) {
      if (await link.isVisible()) {
        retryNavigationAt = Date.now() + 2_000;
        await clickBrowserElement(page, link, { timeout: 2_000, signal }).catch(() => {});
      } else if (!directOpened && Date.now() >= directAfter && !await pinPrompt.isVisible()) {
        directOpened = true;
        await page.goto(`${site}${path}`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      }
    }
    await delay(300, undefined, { signal });
  }
  if (!current()) {
    if (pathname() === '/i/chat/pin/creation') throw new Error('XChat 尚未创建 PIN，请先在浏览器完成初始化');
    if (pathname() === '/i/chat/pin/recovery') {
      if (await rejectedPin.isVisible()) throw new Error('XChat 拒绝了已保存的 PIN');
      if (triedPin) throw new Error('输入 PIN 后仍停留在 XChat 恢复页');
      if (!/^\d{4}$/.test(getPin() ?? '')) throw new Error('XChat 恢复页没有可用的已保存 PIN');
      throw new Error('XChat 恢复页未识别到可用的 PIN 输入框');
    }
    throw new Error('发信前未进入目标会话');
  }
  const owner = await readBrowserAccountPath(page, 1_500) || await readBrowserAccountPath(main, 4_000);
  if (owner?.toLowerCase() !== `/${username.toLowerCase()}`) throw new Error('发信前账号校验失败');
  await input.waitFor({ timeout: 2_000 });
  const draft = () => input.evaluate(element => element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement ? element.value : (element as HTMLElement).innerText);
  if ((await draft()).trim()) throw new Error('会话里已有草稿');
  const existing = new Set(await rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-testid'))));
  await page.bringToFront();
  await typeBrowserText(page, input, text, {
    signal, wait, checkInput: () => { if (!current()) throw new Error('输入时目标会话发生变化'); },
  });
  await clickBrowserElement(page, button, {
    signal, timeout: 5_000,
    beforeCommit: async () => {
      await beforeSubmit();
      if (!current() || (await draft()).trim() !== text.trim()) throw new Error('发送前正文或会话校验失败');
      signal.throwIfAborted();
      submitting();
    },
  });
  const confirmedBy = Date.now() + 15_000;
  while (Date.now() < confirmedBy && current()) {
    const visible = await rows.evaluateAll(elements => elements.map(element => ({ key: element.getAttribute('data-testid'), status: element.getAttribute('data-send-status'), text: element.querySelector<HTMLElement>('[data-testid^="message-text-"]')?.innerText.trim() })));
    if (visible.some(row => !existing.has(row.key) && row.text === text.trim() && /^(?:sent|delivered|read)$/i.test(row.status ?? ''))) return;
    await delay(250, undefined, { signal });
  }
  throw new Error('未观察到已发送的消息');
}
