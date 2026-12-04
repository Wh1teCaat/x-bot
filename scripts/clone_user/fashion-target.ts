/** 未指定 --target 时，用 X API 搜索时尚相关博主并检查最近帖子的回复量。 */
import { DEFAULT_FASHION_SEARCH_QUERIES, isUserSearchQuery } from '../../src/user-search-query.ts';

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
  const hasCandidateLimit = maxCandidates > 0;
  let examined = 0;
  let nextToken: string | undefined;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ query });
    if (nextToken) {
      visitedTokens.add(nextToken);
      params.set('next_token', nextToken);
    }
    const searchUrl = `${origin}/api/accounts/${accountId}/search?${params}`;
    const searchResponse = await fetchImpl(searchUrl, { headers: { 'X-Local-Request': '1' } });
    const searchPayload = await searchResponse.json().catch(() => ({}));
    if (!searchResponse.ok) throw new Error(`搜索时尚博主失败：${searchPayload.error || `HTTP ${searchResponse.status}`}`);
    const users = Array.isArray(searchPayload.data) ? searchPayload.data : [];
    console.log(`关键词「${query}」第 ${page} 页返回 ${users.length} 个候选。`);
    for (const user of users) {
      if (hasCandidateLimit && examined >= maxCandidates) break;
      if (!user || typeof user.id !== 'string' || !/^\d{1,19}$/.test(user.id)) continue;
      if (typeof user.username !== 'string' || !/^[A-Za-z0-9_]{1,15}$/.test(user.username)) continue;
      if (user.id === accountId || seen.has(user.id)) continue;
      seen.add(user.id);
      const followers = Number(user.public_metrics?.followers_count ?? 0);
      if (!(followers > minFollowers)) continue;
      const candidate = { id: user.id, username: user.username, followers };
      if (!isAvailable(candidate)) {
        console.log(`目标 @${candidate.username} 已有子账号，继续检查下一位。`);
        continue;
      }
      examined++;
      const timelineUrl = `${origin}/api/accounts/${accountId}/users/${user.id}/tweets?${new URLSearchParams({
        max_results: '5',
        exclude: 'retweets,replies',
        'tweet.fields': 'public_metrics,created_at',
      })}`;
      const timelineResponse = await fetchImpl(timelineUrl, { headers: { 'X-Local-Request': '1' } });
      const timelinePayload = await timelineResponse.json().catch(() => ({}));
      if (!timelineResponse.ok) {
        const message = `检查 @${user.username} 失败：${timelinePayload.error || `HTTP ${timelineResponse.status}`}`;
        if ([401, 402, 429].includes(timelineResponse.status)) throw new Error(message);
        console.log(message);
        continue;
      }
      const replies = (Array.isArray(timelinePayload.data) ? timelinePayload.data : [])
        .slice(0, 3)
        .map((tweet: { public_metrics?: { reply_count?: number } }) => Number(tweet.public_metrics?.reply_count ?? 0));
      const evaluation = evaluateFashionCandidate({ followers, replyCounts: replies, minFollowers, minReplies, requiredPosts });
      console.log(`时尚候选 @${user.username}：粉丝 ${followers}，最近回复 [${replies.join(', ')}] -> ${evaluation.reason}`);
      if (!evaluation.pass) continue;
      if (reserve(candidate)) {
        console.log(`自动选择时尚博主 @${user.username}（${user.id}）。`);
        return user.username;
      }
      console.log(`目标 @${candidate.username} 已被其他账号占用，继续检查下一位。`);
    }
    const token = searchPayload.meta?.next_token;
    if (hasCandidateLimit && examined >= maxCandidates)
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
  throw new Error(`关键词「${query}」未找到符合条件且可用的时尚博主（粉丝 > ${minFollowers}，最近最多检查 3 条原帖，至少 ${requiredPosts} 条回复 >= ${minReplies}）；可用 --target 指定其他目标`);
}

/** 解析逗号分隔的搜索词；保留 X 用户搜索允许的字符。 */
export function parseFashionQueries(value: string | undefined): string[] {
  const valid = (value ?? '').split(',').map(query => query.trim()).filter(isUserSearchQuery);
  return valid.length ? valid : DEFAULT_FASHION_SEARCH_QUERIES;
}
