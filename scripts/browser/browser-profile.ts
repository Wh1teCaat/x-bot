import type { Page } from 'playwright';
import { parseProfileCount } from '../replies/profile-counts.ts';
import { assertBrowserOwner } from './browser-account-task.ts';

export async function readBrowserProfile(page: Page, owner: string, username: string) {
  if (!/^[A-Za-z0-9_]{1,15}$/.test(username)) throw new Error('用户名无效');
  await page.goto(`https://x.com/${username}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await assertBrowserOwner(page, owner);
  const heading = page.getByTestId('UserName').first();
  await heading.waitFor({ state: 'visible', timeout: 15_000 });
  if (!(await heading.innerText()).split('\n').some(line => line.trim().toLowerCase() === `@${username.toLowerCase()}`)) throw new Error('目标主页身份不一致');
  const button = page.getByTestId('primaryColumn').getByTestId(/^\d{1,19}-(?:follow|unfollow|cancelFollowRequest)$/i).first();
  await button.waitFor({ state: 'visible', timeout: 10_000 });
  const id = /^(\d+)-/.exec(await button.getAttribute('data-testid') ?? '')?.[1];
  if (!id) throw new Error('无法从主页核对用户数字 ID');
  const followers = page.locator(`a[href="/${username}/followers" i],a[href="/${username}/verified_followers" i]`).first();
  const followersText = await followers.innerText({ timeout: 5000 }).catch(() => '');
  return { id, username, followers: parseProfileCount(followersText) ?? 0 };
}

/** Read visible original posts only; quoted posts and reposts cannot supply an author's ID. */
export async function readBrowserPosts(page: Page, username: string) {
  return page.getByTestId('tweet').evaluateAll((articles, handle) => articles.flatMap(article => {
    if (article.querySelector('[data-testid="socialContext"]')) return [];
    const time = article.querySelector('time');
    const href = time?.closest('a')?.getAttribute('href') ?? '';
    const match = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,19})$/.exec(href);
    if (!match || match[1].toLowerCase() !== handle.toLowerCase()) return [];
    const text = (article.querySelector('[data-testid="tweetText"]') as HTMLElement | null)?.innerText ?? '';
    const images = Array.from(article.querySelectorAll('[data-testid="tweetPhoto"] img')).map(img => img.getAttribute('src') ?? '')
      .filter(src => /^https:\/\/pbs\.twimg\.com\/media\//.test(src));
    const replies = article.querySelector('[data-testid="reply"]') as HTMLElement | null;
    return [{ id: match[2], text, images, replyCountText: replies?.innerText || replies?.getAttribute('aria-label') || '' }];
  }), username);
}
