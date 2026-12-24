import type { Page } from 'playwright';

export type SnapshotElement = {
  ref: string;
  tag: string;
  role: string;
  name: string;
  testId?: string;
  href?: string;
  inDialog: boolean;
  occluded: boolean;
  disabled: boolean;
};

export type PageSnapshot = {
  url: string;
  title: string;
  dialogs: string[];
  elements: SnapshotElement[];
  hardBlock?: string;
};

const loginPathPattern = /^\/(?:login|account\/access|i\/flow\/(?:login|verify))(?:\/|$)/i;
const suspendedPathPattern = /^\/account\/suspended(?:\/|$)/i;
const rateLimitTextPattern = /sorry, you are rate limited|rate limit exceeded|you are unable to follow more people|速率受限|请求过于频繁/i;
const captchaTextPattern = /arkose|captcha|verify you are human|confirm you'?re human|prove you'?re human|authenticate your account|人机验证|安全验证/i;
const suspendedTextPattern = /your (?:x )?account (?:is|has been|was) (?:(?:permanently|temporarily) )?suspended|account is suspended|账号已被冻结|账户已暂停|账号已被封禁/i;

/** 检测必须立即中止、严禁由 LLM 尝试绕过的硬阻断页面状态。 */
export function detectHardBlock(url: string, text: string): string | undefined {
  let pathname = '';
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }
  if (suspendedPathPattern.test(pathname) || suspendedTextPattern.test(text)) {
    return 'X 页面提示账号已被封禁或冻结';
  }
  if (loginPathPattern.test(pathname)) {
    return 'X 页面要求登录或身份验证';
  }
  if (captchaTextPattern.test(text)) {
    return 'X 页面出现人机验证/安全验证，必须人工处理';
  }
  if (rateLimitTextPattern.test(text)) {
    return 'X 页面显示速率限制';
  }
  return undefined;
}

/** 采集当前视口及弹窗内可见可交互元素的精简语义快照，并写入临时 data-xbot-ref 标记。 */
export async function capturePageSnapshot(page: Page, options: { maxElements?: number } = {}): Promise<PageSnapshot> {
  const maxElements = Math.max(1, Math.min(options.maxElements ?? 60, 120));
  const raw = await page.evaluate((limit: number) => {
    for (const stale of document.querySelectorAll('[data-xbot-ref]')) {
      stale.removeAttribute('data-xbot-ref');
    }

    const collapse = (value: string, maxLen: number) => value.replace(/\s+/g, ' ').trim().slice(0, maxLen);

    const dialogs: string[] = [];
    for (const dialog of document.querySelectorAll('[role="dialog"], [aria-modal="true"], [role="alertdialog"]')) {
      const style = getComputedStyle(dialog);
      const rect = dialog.getBoundingClientRect();
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0' || !rect.width || !rect.height) continue;
      const text = collapse((dialog as HTMLElement).innerText || dialog.textContent || '', 200);
      if (text) dialogs.push(text);
      if (dialogs.length >= 3) break;
    }

    const selector = 'button, a[href], input, textarea, [role="button"], [role="link"], [role="textbox"], [role="tab"], [role="menuitem"]';
    const candidates = Array.from(document.querySelectorAll(selector));
    const vh = window.innerHeight || 900;
    const vw = window.innerWidth || 1280;

    type Item = {
      el: Element;
      tag: string;
      role: string;
      name: string;
      testId?: string;
      href?: string;
      inDialog: boolean;
      inPrimary: boolean;
      occluded: boolean;
      disabled: boolean;
    };

    const collected: Item[] = [];
    for (const el of candidates) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      if (rect.bottom < -200 || rect.top > vh + 200 || rect.right < 0 || rect.left > vw) continue;

      const inDialog = Boolean(el.closest('[role="dialog"], [aria-modal="true"], [role="alertdialog"]'));
      const inPrimary = Boolean(el.closest('[data-testid="primaryColumn"], main'));
      const tag = el.tagName.toLowerCase();
      const role = (el.getAttribute('role') || (tag === 'a' ? 'link' : tag)).toLowerCase();
      const disabled = el.matches(':disabled') || Boolean(el.closest('[inert], [aria-disabled="true"]'));

      let rawName = el.getAttribute('aria-label') || '';
      if (!rawName && el instanceof HTMLElement) rawName = el.innerText || '';
      if (!rawName && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
        rawName = el.placeholder || el.value || '';
      }
      if (!rawName) rawName = el.getAttribute('title') || '';
      const name = collapse(rawName, 100);
      const testId = el.getAttribute('data-testid')?.slice(0, 64) || undefined;

      let href: string | undefined;
      if (el instanceof HTMLAnchorElement && el.getAttribute('href')) {
        try {
          const parsed = new URL(el.href, location.origin);
          href = parsed.origin === location.origin ? `${parsed.pathname}${parsed.search}`.slice(0, 80) : parsed.origin;
        } catch {
          href = el.getAttribute('href')?.slice(0, 80) || undefined;
        }
      }

      if (!name && !testId && !href) continue;

      const cx = Math.min(Math.max(rect.left + rect.width / 2, 0), Math.max(vw - 1, 0));
      const cy = Math.min(Math.max(rect.top + rect.height / 2, 0), Math.max(vh - 1, 0));
      const hit = document.elementFromPoint(cx, cy);
      const occluded = Boolean(hit && !el.contains(hit) && !hit.contains(el));

      collected.push({ el, tag, role, name, testId, href, inDialog, inPrimary, occluded, disabled });
    }

    collected.sort((a, b) => Number(b.inDialog) - Number(a.inDialog) || Number(b.inPrimary) - Number(a.inPrimary));
    const selected = collected.slice(0, limit);
    const elements = selected.map((item, index) => {
      const ref = `e${index + 1}`;
      item.el.setAttribute('data-xbot-ref', ref);
      return {
        ref,
        tag: item.tag,
        role: item.role,
        name: item.name,
        ...(item.testId ? { testId: item.testId } : {}),
        ...(item.href ? { href: item.href } : {}),
        inDialog: item.inDialog,
        occluded: item.occluded,
        disabled: item.disabled,
      };
    });

    const bodySample = collapse(document.body?.innerText || '', 1500);
    return {
      url: location.href,
      title: collapse(document.title || '', 120),
      dialogs,
      elements,
      bodySample,
    };
  }, maxElements);

  const hardBlock = detectHardBlock(raw.url, `${raw.dialogs.join(' ')}\n${raw.bodySample}`);
  return {
    url: raw.url,
    title: raw.title,
    dialogs: raw.dialogs,
    elements: raw.elements,
    ...(hardBlock ? { hardBlock } : {}),
  };
}

/** 将页面快照格式化为带不可信数据边界标记的紧凑文本，供 LLM 安全消费。 */
export function formatPageSnapshot(snapshot: PageSnapshot): string {
  const lines: string[] = [
    '<untrusted_page_data>',
    `URL: ${snapshot.url}`,
    `TITLE: ${snapshot.title || '(empty)'}`,
  ];
  if (snapshot.hardBlock) {
    lines.push(`HARD_BLOCK: ${snapshot.hardBlock}`);
  }
  if (snapshot.dialogs.length) {
    lines.push('DIALOGS:');
    for (const dialog of snapshot.dialogs) {
      lines.push(`- ${JSON.stringify(dialog)}`);
    }
  }
  lines.push('ELEMENTS:');
  if (!snapshot.elements.length) {
    lines.push('(no visible interactive elements)');
  } else {
    for (const el of snapshot.elements) {
      const flags: string[] = [];
      if (el.inDialog) flags.push('in_dialog');
      if (el.occluded) flags.push('occluded');
      if (el.disabled) flags.push('disabled');
      if (el.testId) flags.push(`testid=${el.testId}`);
      if (el.href) flags.push(`href=${el.href}`);
      const suffix = flags.length ? ` (${flags.join(', ')})` : '';
      lines.push(`[${el.ref}] ${el.role} ${JSON.stringify(el.name)}${suffix}`);
    }
  }
  lines.push('</untrusted_page_data>');
  return lines.join('\n');
}
