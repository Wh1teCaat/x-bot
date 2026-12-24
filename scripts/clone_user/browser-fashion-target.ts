import type { Locator, Page } from 'playwright';
import { readBrowserProfile, readBrowserPosts } from '../browser/browser-profile.ts';
import { assertBrowserOwner } from '../browser/browser-account-task.ts';
import { gotoXPage, waitForXPageContent } from '../browser/x-page-logo.ts';
import { parseProfileCount } from '../replies/profile-counts.ts';
import { scrollBrowserPage } from '../browser/browser-interaction.ts';
import { evaluateRecentActivity, type FashionCandidate } from './fashion-target.ts';
import type { TakeTargetCandidates } from './llm-target-search.ts';

const MAX_LOWER_REPLY_LEADS = 2;

export type SearchPostCandidate = {
  author: string;
  postId: string;
  createdAt?: string;
  replyCountText: string;
  replyCount: number;
};

const TWITTER_EPOCH_MS = 1288834974657n;

function snowflakeToIso(id: string): string {
  if (!/^\d{15,19}$/.test(id)) return '';
  try {
    const ms = Number((BigInt(id) >> 22n) + TWITTER_EPOCH_MS);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
  } catch { return ''; }
}

/** 从 X 帖子搜索结果页自上而下提取原帖作者、帖子 ID 及回复数（跳过转推上下文）。 */
export async function extractSearchPostsFromPage(page: Page): Promise<SearchPostCandidate[]> {
  const extract = (articles: Element[]) => articles.flatMap(article => {
    if (article.querySelector('[data-testid="socialContext"]')) return [];
    const time = article.querySelector('time');
    const timeLink = time?.closest('a')?.getAttribute('href')
      ?? article.querySelector('a[href*="/status/"]')?.getAttribute('href')
      ?? '';
    const match = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,19})/.exec(timeLink);
    if (!match) return [];
    const replyEl = (article.querySelector('[data-testid="reply"]')
      ?? article.querySelector('button[aria-label*="Repl" i], button[aria-label*="回复"], button[aria-label*="回覆"], button[aria-label*="返信"]')) as HTMLElement | null;
    const replyCountText = replyEl?.innerText || replyEl?.getAttribute('aria-label') || '';
    return [{ author: match[1], postId: match[2], createdAt: time?.getAttribute('datetime') ?? '', replyCountText }];
  });
  let rows = await page.getByTestId('tweet').evaluateAll(extract);
  if (!rows.length && typeof page.locator('article').evaluateAll === 'function') {
    rows = await page.locator('article').evaluateAll(extract);
  }
  return rows.map(row => ({
    ...row,
    createdAt: row.createdAt || snowflakeToIso(row.postId),
    replyCount: parseProfileCount(row.replyCountText) ?? 0,
  }));
}

export type BrowserTargetDiscoveryOptions = {
  accountId: string;
  queries: string[];
  minFollowers: number;
  minReplies: number;
  requiredPosts: number;
  maxCandidates: number;
  activeDays?: number;
  minRecentPosts?: number;
  maxKeywordRounds?: number;
  searchTab?: 'top' | 'live';
  now?: () => number;
  regenerateKeywords?: (triedQueries: string[]) => Promise<string[]>;
  takeLlmCandidates?: TakeTargetCandidates;
  isAvailable: (candidate: FashionCandidate) => boolean;
  reserve: (candidate: FashionCandidate) => boolean;
  guard?: () => void;
};

async function waitForTimeline(page: Page, content: Locator, guard?: () => void): Promise<boolean> {
  try { await waitForXPageContent(page, content, 8_000); }
  catch (error) {
    guard?.();
    if (error instanceof Error && error.name === 'TimeoutError') return false;
    throw error;
  }
  guard?.();
  return true;
}

/** 在已加载的时间线向下扫描，保留已从虚拟列表移除的帖子。 */
async function scanTimeline<T>(page: Page, {
  read, id, maxViews, guard, enough = () => false,
}: {
  read: () => Promise<T[]>;
  id: (post: T) => string;
  maxViews: number;
  guard?: () => void;
  enough?: (posts: T[]) => boolean;
}): Promise<T[]> {
  const posts = new Map<string, T>();
  let unchanged = 0;
  for (let view = 0; view < maxViews; view++) {
    guard?.();
    const previous = posts.size;
    for (const post of await read()) posts.set(id(post), post);
    guard?.();
    unchanged = posts.size === previous ? unchanged + 1 : 0;
    if (unchanged >= 2 || view + 1 === maxViews || enough([...posts.values()])) break;

    const { moved } = await scrollBrowserPage(page, { viewportFraction: 0.85 }, { guard });
    if (!moved && unchanged > 0) break;
    await page.waitForTimeout(900);
  }
  return [...posts.values()];
}

/** 按关键词在 X 自上而下搜索相关帖子，先看帖子回复量再进主页检查近期高回复原帖；不足时重新生成关键词。 */
export async function discoverBrowserFashionTarget(page: Page, owner: string, opts: BrowserTargetDiscoveryOptions) {
  if (!opts.queries.length) throw new Error('没有可用的搜索关键词');
  const activeDays = opts.activeDays ?? 14;
  const minRecentPosts = opts.minRecentPosts ?? opts.requiredPosts ?? 1;
  const maxKeywordRounds = Math.max(1, opts.maxKeywordRounds ?? 3);
  const now = opts.now ?? Date.now;
  const cutoff = now() - activeDays * 86_400_000;

  const triedQueries: string[] = [];
  const triedSet = new Set<string>();
  const seenAuthors = new Set<string>();
  const ownerKey = owner.toLowerCase();
  let examined = 0;
  let emptySearches = 0;
  let timedOutSearches = 0;
  let unreadableSearches = 0;

  const atCandidateLimit = () => opts.maxCandidates > 0 && examined >= opts.maxCandidates;

  const verifyCandidate = async (username: string) => {
    const key = username.toLowerCase();
    if (key === ownerKey || seenAuthors.has(key)) return;
    if (atCandidateLimit()) throw new Error('已达到候选检查上限');
    seenAuthors.add(key);

    opts.guard?.();
    const profile = await readBrowserProfile(page, owner, username);
    opts.guard?.();
    if (profile.id === opts.accountId) return;
    if (profile.followers <= opts.minFollowers) {
      console.log(`跳过 @${username}：粉丝数 ${profile.followers} 未超过 ${opts.minFollowers}。`);
      return;
    }
    if (!opts.isAvailable(profile)) {
      console.log(`跳过 @${username}：目标已分配给其他账号。`);
      return;
    }
    examined++;

    const evaluate = (posts: Awaited<ReturnType<typeof readBrowserPosts>>) =>
      evaluateRecentActivity({ posts, activeDays, minReplies: opts.minReplies, minRecentPosts, now: now() });
    const tweetLocator = page.getByTestId('tweet');
    const profileTweet = typeof tweetLocator.or === 'function' ? tweetLocator.or(page.locator('article')).first() : tweetLocator.first();
    const posts = await waitForTimeline(page, profileTweet, opts.guard)
      ? await scanTimeline(page, {
          read: () => readBrowserPosts(page, username), id: post => post.id, maxViews: 4,
          guard: opts.guard, enough: posts => evaluate(posts).active,
        })
      : [];
    const activity = evaluate(posts);
    if (!activity.active) {
      console.log(`跳过 @${username}：已查看 ${posts.length} 条原帖，${activity.reason}`);
      return;
    }
    return { profile, reason: activity.reason };
  };

  const checkCandidate = async (username: string) => {
    try { return await verifyCandidate(username); }
    catch (error) {
      opts.guard?.();
      if (!(error instanceof Error) || (error.name !== 'TimeoutError' &&
          !/^(目标主页不可用|目标主页身份不一致|无法从主页核对用户数字 ID)$/.test(error.message) &&
          !/ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT|ERR_HTTP2_PROTOCOL_ERROR|ERR_HTTP_RESPONSE_CODE_FAILURE/.test(error.message))) throw error;
      console.warn(`跳过 @${username}：暂时无法核验主页或原帖。`);
    }
  };

  const tryLlmCandidates = async (wait = false) => {
    if (!opts.takeLlmCandidates || atCandidateLimit()) return;
    for (const username of await opts.takeLlmCandidates(wait)) {
      if (atCandidateLimit()) break;
      const candidate = await checkCandidate(username);
      if (candidate && opts.reserve(candidate.profile)) {
        console.log(`采用 LLM 联网搜索目标 @${candidate.profile.username}（${candidate.reason}）。`);
        return candidate.profile.username;
      }
    }
  };

  for (let keywordRound = 1; keywordRound <= maxKeywordRounds; keywordRound++) {
    const rawBatch = keywordRound === 1
      ? opts.queries
      : await opts.regenerateKeywords?.(triedQueries) ?? [];

    const batchQueries: string[] = [];
    for (const q of rawBatch) {
      const cleaned = q.trim();
      const key = cleaned.toLowerCase();
      if (!cleaned || triedSet.has(key)) continue;
      triedSet.add(key);
      triedQueries.push(cleaned);
      batchQueries.push(cleaned);
    }
    if (!batchQueries.length) break;

    for (const query of batchQueries) {
      const llmTarget = await tryLlmCandidates();
      if (llmTarget) return llmTarget;
      if (atCandidateLimit()) throw new Error('已达到候选检查上限');
      const searchTab = opts.searchTab ?? (keywordRound % 2 === 1 ? 'top' : 'live');
      const params = new URLSearchParams({
        q: query,
        ...(searchTab === 'live' ? { f: 'live' } : {}),
        src: 'typed_query',
      });
      const search = `https://x.com/search?${params}`;
      console.log(`浏览器搜索「${query}」（第 ${keywordRound} 轮，${searchTab === 'top' ? '热门' : '最新'}，本地筛选日期与互动）。`);
      opts.guard?.();
      try {
        await gotoXPage(page, search, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      } catch (error) {
        opts.guard?.();
        const message = error instanceof Error ? error.message : String(error);
        if (!/ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT|ERR_HTTP2_PROTOCOL_ERROR|ERR_HTTP_RESPONSE_CODE_FAILURE/.test(message)) throw error;
        timedOutSearches++;
        console.warn(`关键词「${query}」打开 X 搜索页网络断连，跳过本词。`);
        continue;
      }
      opts.guard?.();
      await assertBrowserOwner(page, owner);
      const primaryContainer = page.locator('[data-testid="primaryColumn"], main').first();
      const noResults = (typeof primaryContainer.getByText === 'function' ? primaryContainer : page.getByTestId('primaryColumn'))
        .getByText(/^(?:No results for\b|没有找到(?:与|关于)|找不到(?:符合|關於))/i).first();
      const searchTweets = page.getByTestId('tweet');
      const searchWithArticle = typeof searchTweets.or === 'function' ? searchTweets.or(page.locator('article')) : searchTweets;
      const searchReady = typeof searchWithArticle.or === 'function'
        ? searchWithArticle.or(noResults).first()
        : (typeof searchTweets.or === 'function' ? searchTweets.or(noResults).first() : searchTweets.first());
      if (!await waitForTimeline(page, searchReady, opts.guard)) {
        timedOutSearches++;
        console.warn(`关键词「${query}」等待 X 搜索结果超时。`);
        continue;
      }
      if (await noResults.isVisible()) {
        emptySearches++;
        console.log(`关键词「${query}」收到 X 的无结果提示。`);
        continue;
      }
      const posts = await scanTimeline(page, {
        read: () => extractSearchPostsFromPage(page), id: post => post.postId, maxViews: 5, guard: opts.guard,
      });
      if (!posts.length) unreadableSearches++;

      const authors = new Map<string, { username: string; hits: number; maxReplies: number }>();
      for (const post of posts) {
        const timestamp = Date.parse(post.createdAt ?? '');
        if (Number.isFinite(timestamp) && timestamp < cutoff) continue;
        const key = post.author.toLowerCase();
        if (post.replyCount <= 0 || key === ownerKey || seenAuthors.has(key)) continue;
        const previous = authors.get(key);
        authors.set(key, { username: post.author, hits: (previous?.hits ?? 0) + Number(post.replyCount >= opts.minReplies),
          maxReplies: Math.max(post.replyCount, previous?.maxReplies ?? 0) });
      }
      const ranked = [...authors.values()].sort((a, b) => b.hits - a.hits || b.maxReplies - a.maxReplies);
      const highReplyAuthors = ranked.filter(author => author.hits > 0);
      // 搜索没有直接命中时，只查少量有互动的作者，最终资格仍以主页为准。
      const candidates = highReplyAuthors.length ? highReplyAuthors : ranked.slice(0, MAX_LOWER_REPLY_LEADS);
      console.log(`关键词「${query}」扫描 ${posts.length} 条帖子，发现 ${highReplyAuthors.length} 个高回复作者，送核 ${candidates.length} 个作者。`);

      for (const { username } of candidates) {
        const readyTarget = await tryLlmCandidates();
        if (readyTarget) return readyTarget;
        const candidate = await checkCandidate(username);
        const verifiedTarget = await tryLlmCandidates();
        if (verifiedTarget) return verifiedTarget;
        if (candidate && opts.reserve(candidate.profile)) {
          console.log(`已选中高互动活跃博主 @${candidate.profile.username}（${candidate.reason}）。`);
          return candidate.profile.username;
        }
      }
    }

    if (keywordRound < maxKeywordRounds && opts.regenerateKeywords) {
      console.log(`第 ${keywordRound} 轮关键词未找到符合条件的博主，重新生成关键词（第 ${keywordRound + 1}/${maxKeywordRounds} 轮）...`);
    }
  }

  const llmTarget = await tryLlmCandidates(true);
  if (llmTarget) return llmTarget;
  opts.guard?.();
  throw new Error(`已搜索 ${triedQueries.length} 个关键词（${emptySearches} 次无结果、${timedOutSearches} 次加载超时、${unreadableSearches} 次未识别出帖子），检查 ${seenAuthors.size} 个作者主页、核验 ${examined} 个候选时间线，未找到近 ${activeDays} 天至少有 ${minRecentPosts} 条原帖获 ${opts.minReplies} 条回复的可用博主`);
}
