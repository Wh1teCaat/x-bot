import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { validateConfig } from '../src/runtime-config.ts';
import { discoverFashionTarget, evaluateRecentActivity } from '../scripts/clone_user/fashion-target.ts';
import { generatePostSearchKeywords, resolveTargetSearchKeywords } from '../scripts/clone_user/llm-search-keywords.ts';
import { discoverBrowserFashionTarget, type BrowserTargetDiscoveryOptions } from '../scripts/clone_user/browser-fashion-target.ts';
import { searchedTargetCandidates, supportsLlmTargetSearch } from '../scripts/clone_user/llm-target-search.ts';
import type { LlmClientLike } from '../scripts/browser/llm/llm-driver.ts';

function mockLlm(content: string, shouldReject = false): { client: LlmClientLike; calls: number } {
  const state = {
    calls: 0,
    client: {
      chat: {
        completions: {
          create: async () => {
            state.calls++;
            if (shouldReject) throw new Error('LLM timeout');
            return { choices: [{ finish_reason: 'stop', message: { content } }] };
          },
        },
      },
    } as LlmClientLike,
  };
  return state;
}

test('generatePostSearchKeywords validates JSON, deduplicates, excludes tried queries and rejects operators', async () => {
  const { client } = mockLlm(JSON.stringify({
    keywords: [
      '  runway street style  ',
      'Runway Street Style',
      'already tried',
      'from:someone fashion',
      'riyadh fashion week',
      'dubai couture',
    ],
  }));
  const keywords = await generatePostSearchKeywords({
    seedQueries: ['fashion'],
    excludeQueries: ['Already Tried'],
    count: 4,
    client,
    model: 'mock',
  });
  assert.deepEqual(keywords, ['runway street style', 'riyadh fashion week', 'dubai couture']);

  const bad = mockLlm('not json');
  await assert.rejects(generatePostSearchKeywords({ client: bad.client, model: 'mock' }), /JSON/);

  const onlyOperators = mockLlm(JSON.stringify({ keywords: ['from:vogue', 'filter:media'] }));
  await assert.rejects(generatePostSearchKeywords({ client: onlyOperators.client, model: 'mock' }), /有效的搜索关键词/);
});

test('resolveTargetSearchKeywords handles enabled, fallback and disabled states', async () => {
  const seed = ['chanel', 'vogue'];
  const ok = mockLlm(JSON.stringify({ keywords: ['paris runway look', 'milan street style'] }));
  assert.deepEqual(
    await resolveTargetSearchKeywords({ seedQueries: seed, enabled: true, client: ok.client, model: 'mock' }),
    ['paris runway look', 'milan street style'],
  );
  assert.equal(ok.calls, 1);

  const failing = mockLlm('', true);
  assert.deepEqual(
    await resolveTargetSearchKeywords({ seedQueries: seed, enabled: true, client: failing.client, model: 'mock' }),
    seed,
  );
  assert.equal(failing.calls, 1);

  const disabled = mockLlm(JSON.stringify({ keywords: ['unused'] }));
  assert.deepEqual(
    await resolveTargetSearchKeywords({ seedQueries: seed, enabled: false, client: disabled.client, model: 'mock' }),
    seed,
  );
  assert.equal(disabled.calls, 0);
});

test('evaluateRecentActivity requires both recency and reply count >= minReplies', () => {
  const now = Date.parse('2026-12-14T12:00:00.000Z');

  // 近期 2 条且回复 >= 50 -> 通过
  const pass = evaluateRecentActivity({
    posts: [
      { createdAt: '2026-12-12T10:00:00.000Z', replyCountText: '85' },
      { createdAt: '2026-12-03T10:00:00.000Z', replyCountText: '1.2K' },
      { createdAt: '2026-10-01T10:00:00.000Z', replyCountText: '500' },
    ],
    activeDays: 14,
    minReplies: 50,
    minRecentPosts: 2,
    now,
  });
  assert.equal(pass.active, true);
  assert.equal(pass.recentPosts, 2);
  assert.equal(pass.qualifyingRecentPosts, 2);

  // 近期发了很多贴但回复都低于 50 -> 不通过
  const lowReplies = evaluateRecentActivity({
    posts: [
      { createdAt: '2026-12-12T10:00:00.000Z', replyCountText: '12' },
      { createdAt: '2026-12-11T10:00:00.000Z', replyCountText: '49' },
      { createdAt: '2026-10-01T10:00:00.000Z', replyCountText: '300' },
    ],
    activeDays: 14,
    minReplies: 50,
    minRecentPosts: 2,
    now,
  });
  assert.equal(lowReplies.active, false);
  assert.equal(lowReplies.recentPosts, 2);
  assert.equal(lowReplies.qualifyingRecentPosts, 0);

  // 相对时间兜底 + 高回复 -> 通过
  const fallback = evaluateRecentActivity({
    posts: [
      { timeText: 'Now', replyCount: 60 },
      { timeText: '3h', replyCountText: '55' },
    ],
    activeDays: 14,
    minReplies: 50,
    minRecentPosts: 2,
    now,
  });
  assert.equal(fallback.active, true);
  assert.equal(fallback.qualifyingRecentPosts, 2);

  const relativeDays = evaluateRecentActivity({
    posts: [
      { timeText: '4d', replyCount: 60 },
      { timeText: '5天前', replyCount: 80 },
      { timeText: '14d', replyCount: 90 },
    ],
    activeDays: 14, minReplies: 50, minRecentPosts: 2, now,
  });
  assert.equal(relativeDays.qualifyingRecentPosts, 2);
});

test('browser target discovery filters search candidates and checks ready LLM results before continuing', async t => {
  const now = Date.parse('2026-12-14T12:00:00.000Z');
  const visitedUrls: string[] = [];
  let currentUrl = 'about:blank';
  let view = 0;
  let scrollTop = 0;
  let unavailableProfile: string | undefined;
  const currentQuery = () => new URL(currentUrl).searchParams.get('q');

  const profiles: Record<string, {
    id: string;
    followers: string;
    posts: Array<{ id: string; text: string; images: string[]; replyCountText: string; createdAt: string; timeText: string }>;
  }> = {
    low_reply_user: {
      id: '100',
      followers: '10K Followers',
      posts: [],
    },
    one_hit_user: {
      id: '101',
      followers: '5K Followers',
      posts: [
        { id: '1', text: 'viral post', images: [], replyCountText: '120', createdAt: '2026-12-12T00:00:00.000Z', timeText: '2d' },
        { id: '2', text: 'quiet post', images: [], replyCountText: '3', createdAt: '2026-12-10T00:00:00.000Z', timeText: '4d' },
      ],
    },
    active_blogger: {
      id: '202',
      followers: '8.2K Followers',
      posts: [
        { id: '10', text: 'hot runway post', images: [], replyCountText: '75', createdAt: '2026-12-13T10:00:00.000Z', timeText: '1d' },
        { id: '11', text: 'another hot post', images: [], replyCountText: '60', createdAt: '2026-12-10T10:00:00.000Z', timeText: '4d' },
      ],
    },
  };

  const page = {
    url: () => currentUrl,
    goto: async (url: string) => {
      currentUrl = url;
      view = 0;
      scrollTop = 0;
      visitedUrls.push(url);
      if (unavailableProfile && url.endsWith(`/${unavailableProfile}`)) return { status: () => 404 };
      return null;
    },
    evaluate: async () => false,
    evaluateHandle: async () => ({
      evaluate: async (fn: Function, args?: { step: number }) => {
        if (args) {
          scrollTop += args.step;
          view = Math.floor(scrollTop / 850);
          return;
        }
        if (fn.toString().includes('document.hidden')) return { top: scrollTop, max: 5000, hidden: true, viewport: { height: 1000, width: 800 } };
        return scrollTop;
      },
      dispose: async () => undefined,
    }),
    waitForFunction: async () => ({ jsonValue: async () => '/owner', dispose: async () => undefined }),
    mouse: { wheel: async () => undefined },
    waitForTimeout: async () => undefined,
    getByTestId: (testId: string | RegExp) => {
      if (testId === 'AppTabBar_Profile_Link') {
        return { first: () => ({ waitFor: async () => undefined, getAttribute: async () => '/owner' }) };
      }
      if (testId === 'tweet') {
        return {
          first: () => ({ waitFor: async () => undefined }),
          or: () => ({ first: () => ({
            waitFor: async () => {
              if (currentQuery() === 'loading timeout') throw Object.assign(new Error('Timeout'), { name: 'TimeoutError' });
            },
          }) }),
          evaluateAll: async (_fn: unknown, handle?: string) => {
            if (currentUrl.includes('/search?')) {
              const q = currentQuery();
              if (q === 'kw1') {
                return [
                  { author: 'old_hit', postId: '9000', replyCountText: '800', createdAt: '2026-10-01T00:00:00.000Z' },
                  { author: 'low_reply_user', postId: '9001', replyCountText: '5' },
                  { author: 'one_hit_user', postId: '9002', replyCountText: '120' },
                ];
              }
              if (q === 'kw2_regen') {
                return [{ author: 'active_blogger', postId: '9003', replyCountText: '90' }];
              }
              if (q === 'broad fashion') {
                return [
                  { author: 'old_hit', postId: '9004', replyCountText: '400', createdAt: '2026-10-01T00:00:00.000Z' },
                  { author: 'one_hit_user', postId: '9005', replyCountText: '43' },
                  { author: 'active_blogger', postId: '9006', replyCountText: '39' },
                  { author: 'low_reply_user', postId: '9007', replyCountText: '5' },
                ];
              }
              return [];
            }
            if (handle === 'active_blogger') return profiles[handle].posts.slice(view ? 1 : 0, view ? 2 : 1);
            return handle ? (profiles[handle]?.posts ?? []) : [];
          },
        };
      }
      if (testId === 'UserName') {
        const handle = new URL(currentUrl).pathname.slice(1);
        return { first: () => ({ waitFor: async () => undefined, innerText: async () => `Display\n@${handle}` }) };
      }
      if (testId === 'primaryColumn') {
        return {
          getByText: () => ({ first: () => ({ isVisible: async () => currentQuery() === 'no results' }) }),
          getByTestId: () => ({
            first: () => ({
              waitFor: async () => undefined,
              getAttribute: async () => {
                const handle = new URL(currentUrl).pathname.slice(1);
                return `${profiles[handle].id}-follow`;
              },
            }),
          }),
        };
      }
      return { first: () => ({ waitFor: async () => undefined }) };
    },
    locator: () => ({
      first: () => ({
        innerText: async () => {
          const handle = new URL(currentUrl).pathname.slice(1);
          return profiles[handle]?.followers ?? '0';
        },
      }),
    }),
  } as unknown as Page;

  const regeneratedFrom: string[][] = [];
  const reserved: string[] = [];
  const options: BrowserTargetDiscoveryOptions = {
    accountId: '1',
    queries: ['kw1'],
    minFollowers: 1000,
    minReplies: 50,
    requiredPosts: 2,
    maxCandidates: 10,
    activeDays: 14,
    minRecentPosts: 2,
    maxKeywordRounds: 3,
    now: () => now,
    regenerateKeywords: async (tried) => {
      regeneratedFrom.push([...tried]);
      return ['kw2_regen'];
    },
    isAvailable: c => c.id !== '1',
    reserve: c => { reserved.push(c.id); return true; },
  };
  const chosen = await discoverBrowserFashionTarget(page, 'owner', options);

  assert.equal(chosen, 'active_blogger');
  assert.deepEqual(reserved, ['202']);
  assert.deepEqual(regeneratedFrom, [['kw1']]);
  assert.equal(visitedUrls.some(u => u.endsWith('/low_reply_user')), false);
  assert.equal(visitedUrls.some(u => u.endsWith('/old_hit')), false);
  assert.equal(visitedUrls.some(u => u.endsWith('/one_hit_user')), true);
  assert.equal(visitedUrls.some(u => u.endsWith('/active_blogger')), true);
  const searchUrls = visitedUrls.filter(u => u.includes('/search?'));
  assert.equal(searchUrls.length, 2);
  assert.deepEqual(searchUrls.map(url => new URL(url).searchParams.get('q')), ['kw1', 'kw2_regen']);
  assert.equal(new URL(searchUrls[1]).searchParams.get('f'), 'live');

  await t.test('checks ordinary keywords in order and still enforces profile thresholds', async () => {
    visitedUrls.length = 0;
    reserved.length = 0;
    const chosen = await discoverBrowserFashionTarget(page, 'owner', {
      ...options,
      queries: ['no results', 'broad fashion'],
      regenerateKeywords: async () => assert.fail('ordinary keyword should find a verified candidate'),
    });
    assert.equal(chosen, 'active_blogger');
    assert.deepEqual(reserved, ['202']);
    assert.deepEqual(visitedUrls.filter(url => url.includes('/search?')).map(url => new URL(url).searchParams.get('q')), [
      'no results', 'broad fashion',
    ]);
    assert.deepEqual(visitedUrls.filter(url => !url.includes('/search?')), [
      'https://x.com/one_hit_user',
      'https://x.com/active_blogger',
    ]);
  });

  await t.test('distinguishes no results, load timeouts and unreadable posts', async () => {
    visitedUrls.length = 0;
    await assert.rejects(discoverBrowserFashionTarget(page, 'owner', {
      ...options,
      queries: ['no results', 'loading timeout', 'unreadable posts'],
      maxKeywordRounds: 1,
    }), /已搜索 3 个关键词（1 次无结果、1 次加载超时、1 次未识别出帖子），检查 0 个作者主页、核验 0 个候选时间线/);
    assert.equal(visitedUrls.length, 3);
  });

  await t.test('verifies a model list that arrives during the regular search', async () => {
    visitedUrls.length = 0;
    reserved.length = 0;
    let delivered = false;
    const fromLlm = await discoverBrowserFashionTarget(page, 'owner', {
      ...options,
      regenerateKeywords: async () => assert.fail('should finish before requesting more search keywords'),
      takeLlmCandidates: async wait => {
        assert.ok(!wait);
        if (delivered || !visitedUrls.some(url => url.includes('q=kw1'))) return [];
        delivered = true;
        return ['owner', 'one_hit_user', 'active_blogger'];
      },
    });
    assert.equal(fromLlm, 'active_blogger');
    assert.deepEqual(reserved, ['202']);
    assert.equal(visitedUrls.filter(url => url.endsWith('/one_hit_user')).length, 1);
    assert.ok(!visitedUrls.some(url => url.endsWith('/owner')));
  });

  await t.test('stops checking a ready result when the browser circuit opens', async () => {
    visitedUrls.length = 0;
    reserved.length = 0;
    await assert.rejects(discoverBrowserFashionTarget(page, 'owner', {
      ...options,
      takeLlmCandidates: async () => visitedUrls.length ? ['active_blogger'] : [],
      guard: () => { if (visitedUrls.length) throw new Error('X 页面熔断中'); },
    }), /熔断/);
    assert.equal(visitedUrls.length, 1);
    assert.deepEqual(reserved, []);
  });

  await t.test('continues to new keywords when the first profile is unavailable', async () => {
    reserved.length = 0;
    unavailableProfile = 'one_hit_user';
    try {
      assert.equal(await discoverBrowserFashionTarget(page, 'owner', options), 'active_blogger');
      assert.deepEqual(reserved, ['202']);
    } finally { unavailableProfile = undefined; }
  });
});

test('LLM target search accepts only valid usernames backed by a completed search', () => {
  const source = 'https://example.org/fashion-creators';
  const message = {
    content: `\`\`\`json\n${JSON.stringify({ candidates: [
      { username: '@FashionDesk', sourceUrl: `${source}#accounts` },
      { username: 'fashiondesk', sourceUrl: source },
      { username: 'NamedCreator', sourceUrl: 'https://example.org/model-shortened-the-url' },
      { username: 'made_up', sourceUrl: 'https://example.org/other' },
      { username: 'bad/name', sourceUrl: source },
      null,
    ] })}\n\`\`\``,
    server_tool_calls: [{ calls: [{ type: 'deepseek_web_search', status: 'completed', sources: [{ url: source, snippet: 'Creators include @NamedCreator.' }] }] }],
  };
  assert.deepEqual(searchedTargetCandidates(message), ['FashionDesk', 'NamedCreator']);
  assert.deepEqual(searchedTargetCandidates({ ...message, server_tool_calls: [] }), []);
  assert.deepEqual(searchedTargetCandidates({ ...message, content: 'invalid JSON' }), []);
  const env = { LLM_BASE_URL: 'https://api.deepseek.com/v1', LLM_API_KEY: 'fixture', LLM_MODEL: 'fixture' };
  assert.equal(supportsLlmTargetSearch(env), true);
  assert.equal(supportsLlmTargetSearch({ ...env, LLM_BASE_URL: 'https://api.deepseek.com.example.org' }), false);
});

test('API target discovery checks ready LLM candidates before reserving a regular match', async () => {
  const ready: string[] = [];
  const reserved: string[] = [];
  const calls: string[] = [];
  const followers = 2100;
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const chosen = await discoverFashionTarget({
    accountId: '1', origin: 'http://127.0.0.1:3000', queries: ['fashion'],
    minReplies: 50, minFollowers: 1000, activeDays: 14, minRecentPosts: 2,
    isAvailable: candidate => candidate.id !== '4',
    reserve: candidate => { reserved.push(candidate.id); return true; },
    llmCandidates: {
      take: async wait => { assert.ok(!wait); return ready.splice(0); },
      lookup: async usernames => usernames.map((username, index) => ({ id: String(3 + index), username, followers })),
    },
    fetchImpl: async input => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path.endsWith('/search')) {
        return Response.json({ data: [{ id: '2', username: 'normal', public_metrics: { followers_count: followers } }] });
      }
      if (path.endsWith('/2/tweets')) ready.push('stale', 'taken', 'good');
      const created_at = path.endsWith('/3/tweets') ? old : now;
      return Response.json({ data: [60, 70].map(reply_count => ({ created_at, public_metrics: { reply_count } })) });
    },
  });
  assert.equal(chosen, 'good');
  assert.deepEqual(reserved, ['5']);
  assert.ok(!calls.some(path => path.endsWith('/4/tweets')));
});

test('API discovery can check LLM candidate profiles when its search endpoint is rate limited', async () => {
  const pulls: boolean[] = [];
  const reserved: string[] = [];
  const result = await discoverFashionTarget({
    accountId: '1', origin: 'http://127.0.0.1:3000', queries: ['fashion'],
    minRecentPosts: 1,
    reserve: candidate => { reserved.push(candidate.id); return true; },
    llmCandidates: {
      take: async (wait = false) => { pulls.push(wait); return wait ? ['candidate'] : []; },
      lookup: async () => [{ id: '6', username: 'candidate', followers: 2000 }],
    },
    fetchImpl: async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/search')) return Response.json({ error: 'rate limited' }, { status: 429 });
      return Response.json({ data: [{ created_at: new Date().toISOString(), public_metrics: { reply_count: 60 } }] });
    },
  });
  assert.equal(result, 'candidate');
  assert.deepEqual(pulls, [false, true]);
  assert.deepEqual(reserved, ['6']);
});

test('runtime config validates LLM target discovery and activity window settings', () => {
  const defaults = validateConfig({});
  assert.equal(defaults.LLM_TARGET_KEYWORDS_ENABLED, true);
  assert.equal(defaults.LLM_TARGET_SEARCH_ENABLED, true);
  assert.equal(defaults.CLONE_TARGET_ACTIVE_DAYS, 14);
  assert.equal(defaults.CLONE_TARGET_MIN_RECENT_POSTS, 2);

  assert.throws(() => validateConfig({ LLM_TARGET_KEYWORDS_ENABLED: 'true' }), /类型/);
  assert.throws(() => validateConfig({ CLONE_TARGET_ACTIVE_DAYS: 0 }), /范围/);
  assert.throws(() => validateConfig({ CLONE_TARGET_MIN_RECENT_POSTS: 25 }), /范围/);
});
