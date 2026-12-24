/** 未指定 --target 时，用 X API 搜索时尚相关博主并检查最近帖子的回复量。 */
import { DEFAULT_FASHION_SEARCH_QUERIES, isUserSearchQuery } from '../../src/user-search-query.ts';
import { parseProfileCount } from '../replies/profile-counts.ts';
import type { TakeTargetCandidates } from './llm-target-search.ts';

export type FashionCandidate = {
  id: string;
  username: string;
  name?: string;
  followers: number;
  description?: string;
};

export type FashionEvaluation = {
  pass: boolean;
  qualifyingPosts: number;
  reason: string;
};

export type RecentActivityEvaluation = {
  active: boolean;
  recentPosts: number;
  qualifyingRecentPosts: number;
  reason: string;
};

const relativeTimeUnits: Record<string, number> = {
  s: 1, m: 60, h: 3600, d: 86_400, 秒: 1, 分钟: 60, 小时: 3600, 天: 86_400,
};

function isInActivityWindow(post: { createdAt?: string; timeText?: string }, now: number, days: number): boolean {
  const windowMs = days * 86_400_000;
  const timestamp = Date.parse(post.createdAt ?? '');
  if (Number.isFinite(timestamp)) return timestamp >= now - windowMs && timestamp <= now + 86_400_000;
  const label = post.timeText?.trim().toLowerCase() ?? '';
  if (label === 'now' || label === '刚刚') return true;
  const relative = /^(\d+)\s*(s|m|h|d|秒|分钟|小时|天)(?:前)?$/.exec(label);
  return !!relative && Number(relative[1]) * relativeTimeUnits[relative[2]] * 1000 < windowMs;
}

/** 检查博主近期高回复原帖数量：在最近 activeDays 天内至少有 minRecentPosts 条原帖回复数 >= minReplies。 */
export function evaluateRecentActivity({
  posts,
  activeDays = 14,
  minReplies = 50,
  minRecentPosts = 2,
  now = Date.now(),
}: {
  posts: Array<{ createdAt?: string; timeText?: string; replyCount?: number; replyCountText?: string }>;
  activeDays?: number;
  minReplies?: number;
  minRecentPosts?: number;
  now?: number;
}): RecentActivityEvaluation {
  const days = Math.max(1, Math.round(activeDays));
  const minPosts = Math.max(1, Math.round(minRecentPosts));
  const replyThreshold = Math.max(0, Math.round(minReplies));
  let recentPosts = 0;
  let qualifyingRecentPosts = 0;
  for (const post of posts) {
    if (!isInActivityWindow(post, now, days)) continue;

    recentPosts++;
    const replies = typeof post.replyCount === 'number' && Number.isFinite(post.replyCount)
      ? post.replyCount
      : (parseProfileCount(post.replyCountText) ?? 0);
    if (replies >= replyThreshold) {
      qualifyingRecentPosts++;
    }
  }

  if (qualifyingRecentPosts < minPosts) {
    return {
      active: false,
      recentPosts,
      qualifyingRecentPosts,
      reason: `近 ${days} 天原帖中只有 ${qualifyingRecentPosts} 条回复数 >= ${replyThreshold}（至少需要 ${minPosts} 条）`,
    };
  }
  return {
    active: true,
    recentPosts,
    qualifyingRecentPosts,
    reason: `近 ${days} 天有 ${qualifyingRecentPosts} 条原帖回复数 >= ${replyThreshold}`,
  };
}

/** 纯规则：粉丝数必须大于阈值，最近 N 条中至少 M 条回复数达标。 */
export function evaluateFashionCandidate({
  followers,
  replyCounts,
  minFollowers,
  minReplies,
  requiredPosts,
}: {
  followers: number;
  replyCounts: number[];
  minFollowers: number;
  minReplies: number;
  requiredPosts: number;
}): FashionEvaluation {
  if (!Number.isFinite(followers) || followers <= minFollowers) {
    return { pass: false, qualifyingPosts: 0, reason: `粉丝数 ${followers} 不大于 ${minFollowers}` };
  }
  const sampled = replyCounts.slice(0, 3);
  const minimumPosts = requiredPosts === 1 ? 1 : 3;
  if (sampled.length < minimumPosts) {
    const reason = sampled.length === 0 ? '没有近期原帖' : `最近帖子不足 ${minimumPosts} 条`;
    return { pass: false, qualifyingPosts: 0, reason };
  }
  const qualifyingPosts = sampled.filter((count) => count >= minReplies).length;
  if (qualifyingPosts < requiredPosts) {
    return { pass: false, qualifyingPosts, reason: `最近 ${sampled.length} 条中只有 ${qualifyingPosts} 条回复数达到 ${minReplies}` };
  }
  return { pass: true, qualifyingPosts, reason: '通过' };
}

type DiscoverOptions = {
  accountId: string;
  origin: string;
  queries?: string[];
  minReplies?: number;
  minFollowers?: number;
  requiredPosts?: number;
  maxCandidates?: number;
  activeDays?: number;
  minRecentPosts?: number;
  llmCandidates?: {
    take: TakeTargetCandidates;
    lookup: (usernames: string[]) => Promise<FashionCandidate[]>;
  };
  fetchImpl?: typeof fetch;
  random?: () => number;
  isAvailable?: (candidate: FashionCandidate) => boolean;
  reserve?: (candidate: FashionCandidate) => boolean;
};

/** 随机选一个关键词，逐页搜索并返回第一个满足规则的博主用户名。 */
export async function discoverFashionTarget({
  accountId,
  origin,
  queries = DEFAULT_FASHION_SEARCH_QUERIES,
  minReplies = 50,
  minFollowers = 1000,
  requiredPosts = 1,
  maxCandidates = 0,
  activeDays,
  minRecentPosts,
  llmCandidates,
  fetchImpl = fetch,
  random = Math.random,
  isAvailable = () => true,
  reserve = () => true,
}: DiscoverOptions): Promise<string> {
  const query = queries[Math.floor(random() * queries.length)];
  if (!query) throw new Error('没有可用的博主搜索关键词');
  console.log(`本轮随机选择关键词「${query}」。`);
  const seen = new Set<string>();
  const visitedTokens = new Set<string>();
  let examined = 0;
  const atCandidateLimit = () => maxCandidates > 0 && examined >= maxCandidates;

  const verifyCandidate = async (candidate: FashionCandidate, fromLlm = false) => {
    const { id, username, followers } = candidate;
    if (id === accountId || seen.has(id)) return false;
    seen.add(id);
    if (!(followers > minFollowers)) return false;
    if (!isAvailable(candidate)) {
      console.log(`目标 @${username} 已有子账号，继续检查下一位。`);
      return false;
    }
    examined++;
    const timelineUrl = `${origin}/api/accounts/${accountId}/users/${id}/tweets?${new URLSearchParams({
      max_results: '5',
      exclude: 'retweets,replies',
      'tweet.fields': 'public_metrics,created_at',
    })}`;
    const response = await fetchImpl(timelineUrl, { headers: { 'X-Local-Request': '1' } });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = `检查 @${username} 失败：${payload.error || `HTTP ${response.status}`}`;
      if (payload.code === 'account_suspended' || [401, 402, 429].includes(response.status)) {
        throw Object.assign(new Error(message), { code: payload.code });
      }
      console.log(message);
      return false;
    }
    const posts = (Array.isArray(payload.data) ? payload.data : [])
      .map((tweet: { public_metrics?: { reply_count?: number }; created_at?: string }) => ({
        createdAt: tweet.created_at, replyCount: Number(tweet.public_metrics?.reply_count ?? 0),
      }));
    const replies = posts.slice(0, 3).map(post => post.replyCount);
    const evaluation = evaluateFashionCandidate({ followers, replyCounts: replies, minFollowers, minReplies, requiredPosts });
    console.log(`时尚候选 @${username}：粉丝 ${followers}，最近回复 [${replies.join(', ')}] -> ${evaluation.reason}`);
    if (!evaluation.pass) return false;
    if (!fromLlm) return true;

    const activity = evaluateRecentActivity({ posts, activeDays, minReplies, minRecentPosts });
    if (!activity.active) console.log(`跳过 LLM 候选 @${username}：${activity.reason}`);
    return activity.active;
  };

  const tryLlmCandidates = async (wait = false) => {
    if (!llmCandidates || atCandidateLimit()) return;
    const usernames = await llmCandidates.take(wait);
    if (!usernames.length) return;
    let candidates: FashionCandidate[];
    try { candidates = await llmCandidates.lookup(usernames); }
    catch (error) {
      if ((error as { code?: string })?.code === 'account_suspended') throw error;
      console.warn('暂时无法从 X API 核验 LLM 候选身份。');
      return;
    }
    const byName = new Map(candidates.map(candidate => [candidate.username.toLowerCase(), candidate]));
    for (const username of usernames) {
      if (atCandidateLimit()) break;
      const candidate = byName.get(username.toLowerCase());
      if (!candidate) continue;
      let verified: boolean;
      try { verified = await verifyCandidate(candidate, true); }
      catch (error) {
        if ((error as { code?: string })?.code === 'account_suspended') throw error;
        seen.delete(candidate.id);
        console.warn(`暂时无法从 X API 核验 LLM 候选 @${candidate.username} 的原帖。`);
        return;
      }
      if (!verified || !reserve(candidate)) continue;
      console.log(`采用 LLM 联网搜索目标 @${candidate.username}（${candidate.id}）。`);
      return candidate.username;
    }
  };

  let nextToken: string | undefined;
  for (let page = 1; ; page++) {
    const llmTarget = await tryLlmCandidates();
    if (llmTarget) return llmTarget;
    const params = new URLSearchParams({ query });
    if (nextToken) {
      visitedTokens.add(nextToken);
      params.set('next_token', nextToken);
    }
    const searchUrl = `${origin}/api/accounts/${accountId}/search?${params}`;
    const searchResponse = await fetchImpl(searchUrl, { headers: { 'X-Local-Request': '1' } });
    const searchPayload = await searchResponse.json().catch(() => ({}));
    if (!searchResponse.ok) {
      if (searchResponse.status === 429 && searchPayload.code !== 'account_suspended') {
        const fallback = await tryLlmCandidates(true);
        if (fallback) return fallback;
      }
      throw new Error(`搜索时尚博主失败：${searchPayload.error || `HTTP ${searchResponse.status}`}`);
    }
    const users = Array.isArray(searchPayload.data) ? searchPayload.data : [];
    console.log(`关键词「${query}」第 ${page} 页返回 ${users.length} 个候选。`);
    for (const user of users) {
      if (atCandidateLimit()) break;
      const readyTarget = await tryLlmCandidates();
      if (readyTarget) return readyTarget;
      if (atCandidateLimit()) break;
      if (!user || typeof user.id !== 'string' || !/^\d{1,19}$/.test(user.id)) continue;
      if (typeof user.username !== 'string' || !/^[A-Za-z0-9_]{1,15}$/.test(user.username)) continue;
      const followers = Number(user.public_metrics?.followers_count ?? 0);
      const candidate = { id: user.id, username: user.username, followers };
      if (!await verifyCandidate(candidate)) continue;
      const verifiedTarget = await tryLlmCandidates();
      if (verifiedTarget) return verifiedTarget;
      if (reserve(candidate)) {
        console.log(`自动选择时尚博主 @${user.username}（${user.id}）。`);
        return user.username;
      }
      console.log(`目标 @${candidate.username} 已被其他账号占用，继续检查下一位。`);
    }
    const token = searchPayload.meta?.next_token;
    if (atCandidateLimit())
      throw new Error(`已达到配置的候选检查上限 ${maxCandidates}，未找到可用的博主。将 CLONE_TARGET_MAX_CANDIDATES 设为 0 可继续翻页。`);
    if (typeof token !== 'string' || !token) {
      console.log(`关键词「${query}」已无下一页。`);
      break;
    }
    if (visitedTokens.has(token)) {
      console.warn(`关键词「${query}」的翻页 token 重复，停止翻页。`);
      break;
    }
    nextToken = token;
    console.log(`当前页没有可用目标，继续搜索「${query}」第 ${page + 1} 页。`);
  }
  const llmTarget = await tryLlmCandidates(true);
  if (llmTarget) return llmTarget;
  throw new Error(`关键词「${query}」未找到符合条件且可用的时尚博主（粉丝 > ${minFollowers}，最近最多检查 3 条原帖，至少 ${requiredPosts} 条回复 >= ${minReplies}）；可用 --target 指定其他目标`);
}

/** 解析逗号分隔的搜索词；保留 X 用户搜索允许的字符。 */
export function parseFashionQueries(value: string | undefined): string[] {
  const valid = (value ?? '').split(',').map(query => query.trim()).filter(isUserSearchQuery);
  return valid.length ? valid : DEFAULT_FASHION_SEARCH_QUERIES;
}
