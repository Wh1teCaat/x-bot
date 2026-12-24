import type { Locator, Page } from 'playwright';

export class XPageLogoTimeout extends Error {
  readonly code = 'x_page_logo_timeout';
  constructor() { super('X 页面加载超时，只显示 X Logo'); }
}

/** 仅在业务内容等候超时后检查启动屏，避免把正常加载中的 Logo 当成限流。 */
export async function isXLogoOnly(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    if (!/^https:\/\/(?:www\.)?(?:x|twitter)\.com$/i.test(location.origin)) return false;
    const body = document.body;
    if (!body || body.innerText.trim() || body.querySelector('[data-testid="primaryColumn"], [data-testid="AppTabBar_Profile_Link"], [data-testid="loginButton"]')) return false;
    for (const mark of body.querySelectorAll('svg, img')) {
      if (!mark.getClientRects().length || getComputedStyle(mark).visibility !== 'visible') continue;
      const label = mark.getAttribute('aria-label') || mark.getAttribute('alt') || mark.querySelector('title')?.textContent || '';
      if (/^(?:X|Twitter)(?: Logo)?$/i.test(label.trim()) ||
          mark.querySelector('path[d^="M18.901 1.153"]') ||
          (mark.closest('#placeholder') && mark.querySelector('path'))) return true;
    }
    return false;
  }).catch(() => false);
}

export async function waitForXPageContent(page: Page, locator: Locator, timeout: number, state: 'attached' | 'visible' = 'visible') {
  try { await locator.waitFor({ state, timeout }); }
  catch (error) {
    if (error?.name === 'TimeoutError' && await isXLogoOnly(page)) throw new XPageLogoTimeout();
    throw error;
  }
}

const TRANSIENT_GOTO_ERROR = /ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT|ERR_HTTP2_PROTOCOL_ERROR|ERR_HTTP_RESPONSE_CODE_FAILURE/;

/** 打开 X 页面时对代理链路的瞬时断连做有限次重试，避免单次抖动中断任务。 */
export async function gotoXPage(
  page: Page,
  url: string,
  options: Parameters<Page['goto']>[1] = { waitUntil: 'domcontentloaded', timeout: 30_000 },
  maxAttempts = 3,
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await page.goto(url, options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= maxAttempts || !TRANSIENT_GOTO_ERROR.test(message)) throw error;
      await page.waitForTimeout(1500);
    }
  }
}
