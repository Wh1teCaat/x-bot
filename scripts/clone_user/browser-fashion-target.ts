import type { Page } from 'playwright';
import { readBrowserProfile, readBrowserPosts } from '../browser/browser-profile.ts';
import { assertBrowserOwner } from '../browser/browser-account-task.ts';
import { parseProfileCount } from '../replies/profile-counts.ts';
import { evaluateFashionCandidate, type FashionCandidate } from './fashion-target.ts';

export async function discoverBrowserFashionTarget(page: Page, owner: string, opts: {
  accountId: string; queries: string[]; minFollowers: number; minReplies: number; requiredPosts: number; maxCandidates: number;
  isAvailable: (candidate: FashionCandidate) => boolean; reserve: (candidate: FashionCandidate) => boolean;
  guard?: () => void;
}) {
  const query = opts.queries[Math.floor(Math.random() * opts.queries.length)];
  if (!query) throw new Error('没有可用的搜索关键词');
  const search = `https://x.com/search?${new URLSearchParams({ q: query, f: 'user', src: 'typed_query' })}`;
  const normalize = (text: string) => text.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const keywords = opts.queries.map(normalize).filter(Boolean);
  const matchesTopic = (value: string) => keywords.some(keyword => normalize(value).includes(keyword));
  console.log(`浏览器搜索关键词「${query}」。`);
  const seen = new Set<string>();
  let examined = 0, empty = 0;
  for (let round = 0; empty < 3; round++) {
    opts.guard?.();
    await page.goto(search, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    opts.guard?.();
    await assertBrowserOwner(page, owner);
    await page.getByTestId('UserCell').first().waitFor({ state: 'visible', timeout: 15_000 });
    for (let scroll = 0; scroll < round; scroll++) { opts.guard?.(); await page.mouse.wheel(0, 1000); await page.waitForTimeout(1000); }
    const names = await page.getByTestId('UserCell').evaluateAll(cells => cells.flatMap(cell => {
      for (const link of cell.querySelectorAll('a[href]')) {
        const handle = /^\/([A-Za-z0-9_]{1,15})$/.exec(link.getAttribute('href') ?? '')?.[1];
        if (handle && link.textContent?.trim().toLowerCase() === `@${handle.toLowerCase()}`) return [handle];
      }
      return [];
    }));
    const fresh = [...new Set(names)].filter(name => !seen.has(name.toLowerCase()) && name.toLowerCase() !== owner.toLowerCase());
    empty = fresh.length ? 0 : empty + 1;
    for (const name of fresh) {
      seen.add(name.toLowerCase());
      if (opts.maxCandidates > 0 && examined >= opts.maxCandidates) throw new Error('已达到候选检查上限');
      opts.guard?.();
      const profile = await readBrowserProfile(page, owner, name);
      opts.guard?.();
      if (profile.id === opts.accountId || profile.followers <= opts.minFollowers || !opts.isAvailable(profile)) continue;
      examined++;
      await page.getByTestId('tweet').first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
      const posts = await readBrowserPosts(page, name);
      opts.guard?.();
      const profileText = await page.getByTestId('primaryColumn').getByTestId(/^(UserName|UserDescription)$/)
        .allTextContents();
      if (![name, ...profileText, ...posts.slice(0, 3).map(post => post.text)].some(matchesTopic)) continue;
      const evaluation = evaluateFashionCandidate({ followers: profile.followers, replyCounts: posts.slice(0, 3).map(post => parseProfileCount(post.replyCountText) ?? 0), ...opts });
      if (evaluation.pass && opts.reserve(profile)) {
        console.log(`已选中时尚博主 @${name}。`);
        return name;
      }
    }
  }
  throw new Error(`关键词「${query}」未找到符合条件的博主`);
}
