import type { Page } from 'playwright';
import { parseProfileCount } from '../replies/profile-counts.ts';
import { assertBrowserOwner } from './browser-account-task.ts';
import { gotoXPage, waitForXPageContent } from './x-page-logo.ts';

const TWITTER_EPOCH_MS = 1288834974657n;

function snowflakeToIso(id: string): string {
  if (!/^\d{15,19}$/.test(id)) return '';
  try {
    const ms = Number((BigInt(id) >> 22n) + TWITTER_EPOCH_MS);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
  } catch { return ''; }
}

export async function readBrowserProfile(page: Page, owner: string, username: string) {
  if (!/^[A-Za-z0-9_]{1,15}$/.test(username)) throw new Error('用户名无效');
  const response = await gotoXPage(page, `https://x.com/${username}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  if (response && [404, 410].includes(response.status())) throw new Error('目标主页不可用');
  await assertBrowserOwner(page, owner);

  const heading = page.getByTestId('UserName').first();
  const followers = page.locator(`a[href="/${username}/followers" i],a[href="/${username}/verified_followers" i]`).first();
  const readyLocator = typeof heading.or === 'function' ? heading.or(followers).first() : heading;
  await waitForXPageContent(page, readyLocator, 15_000);

  const hasClassicHeading = typeof heading.isVisible === 'function' ? await heading.isVisible().catch(() => false) : true;
  const expectedHandle = `@${username.toLowerCase()}`;
  if (hasClassicHeading) {
    if (!(await heading.innerText()).split('\n').some(line => line.trim().toLowerCase() === expectedHandle)) {
      throw new Error('目标主页身份不一致');
    }
  } else {
    const mainText = await page.locator('main, body').first().innerText().catch(() => '');
    if (!mainText.split('\n').some(line => line.trim().toLowerCase() === expectedHandle)) {
      throw new Error('目标主页身份不一致');
    }
  }

  let id: string | undefined;
  const primaryCol = page.getByTestId('primaryColumn');
  const primaryFirst = typeof primaryCol.first === 'function' ? primaryCol.first() : primaryCol;
  const hasPrimaryColumn = typeof primaryFirst.isVisible === 'function' ? await primaryFirst.isVisible().catch(() => false) : true;
  if (hasPrimaryColumn) {
    const button = primaryCol.getByTestId(/^\d{1,19}-(?:follow|unfollow|cancelFollowRequest)$/i).first();
    await button.waitFor({ state: 'visible', timeout: 10_000 });
    id = /^(\d+)-/.exec(await button.getAttribute('data-testid') ?? '')?.[1];
  } else {
    // X 新版前端不含 primaryColumn 与 <id>-follow testid；从关注按钮/横幅链接/页面内嵌数据提取数字 ID。
    id = await page.evaluate(handle => {
      for (const el of document.querySelectorAll('[data-testid]')) {
        const match = /^(\d{1,19})-(?:follow|unfollow|cancelFollowRequest)$/i.exec(el.getAttribute('data-testid') || '');
        if (match) return match[1];
      }
      for (const el of document.querySelectorAll('img[src*="profile_banners/"], link[imagesrcset*="profile_banners/"]')) {
        const raw = el.getAttribute('src') || el.getAttribute('imagesrcset') || '';
        const match = /\/profile_banners\/(\d{1,19})\//.exec(raw);
        if (match) return match[1];
      }
      const html = document.documentElement?.innerHTML || '';
      const bannerMatch = /\/profile_banners\/(\d{1,19})\//.exec(html);
      if (bannerMatch) return bannerMatch[1];
      const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const jsonMatch = new RegExp(`"(?:rest_id|id_str|userId)":"(\\d{1,19})"[^}]{0,400}"screen_name":"${escaped}"|"screen_name":"${escaped}"[^}]{0,400}"(?:rest_id|id_str|userId)":"(\\d{1,19})"`, 'i').exec(html);
      return jsonMatch?.[1] || jsonMatch?.[2] || undefined;
    }, username);
  }
  if (!id) throw new Error('无法从主页核对用户数字 ID');
  const followersText = await followers.innerText({ timeout: 5000 }).catch(() => '');
  return { id, username, followers: parseProfileCount(followersText) ?? 0 };
}

/** Read visible original posts only; quoted posts and reposts cannot supply an author's ID. */
export async function readBrowserPosts(page: Page, username: string) {
  const extract = (articles: Element[], handle: string) => articles.flatMap(article => {
    if (article.querySelector('[data-testid="socialContext"]')) return [];
    const time = article.querySelector('time');
    const href = time?.closest('a')?.getAttribute('href')
      ?? article.querySelector('a[href*="/status/"]')?.getAttribute('href')
      ?? '';
    const match = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,19})(?:\/|$)/.exec(href);
    if (!match || match[1].toLowerCase() !== handle.toLowerCase()) return [];
    const text = (article.querySelector('[data-testid="tweetText"]') as HTMLElement | null)?.innerText
      ?? (article as HTMLElement).innerText ?? '';
    const images = Array.from(article.querySelectorAll('[data-testid="tweetPhoto"] img, img[src^="https://pbs.twimg.com/media/"]'))
      .map(img => img.getAttribute('src') ?? '')
      .filter(src => /^https:\/\/pbs\.twimg\.com\/media\//.test(src));
    const replies = (article.querySelector('[data-testid="reply"]')
      ?? article.querySelector('button[aria-label*="Repl" i], button[aria-label*="回复"], button[aria-label*="回覆"], button[aria-label*="返信"]')) as HTMLElement | null;
    const createdAt = time?.getAttribute('datetime') ?? '';
    const statusLink = time?.closest('a') ?? article.querySelector('a[href*="/status/"]');
    const timeText = (time?.textContent ?? statusLink?.textContent ?? '').trim();
    return [{
      id: match[2],
      text,
      images: [...new Set(images)],
      replyCountText: replies?.innerText || replies?.getAttribute('aria-label') || '',
      createdAt,
      timeText,
    }];
  });
  let rows = await page.getByTestId('tweet').evaluateAll(extract, username);
  if (!rows.length && typeof page.locator('article').evaluateAll === 'function') {
    rows = await page.locator('article').evaluateAll(extract, username);
  }
  return rows.map(row => ({
    ...row,
    createdAt: row.createdAt || snowflakeToIso(row.id),
  }));
}
