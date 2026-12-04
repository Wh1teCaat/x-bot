/** 验证自动选择时尚博主的粉丝和回复阈值。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountStore } from '../src/account-store.ts';
import { discoverFashionTarget, evaluateFashionCandidate, parseFashionQueries } from '../scripts/clone_user/fashion-target.ts';

const base = { minFollowers: 1000, minReplies: 50, requiredPosts: 2 };

test('requires followers above 1000 and 2 of the latest 3 posts at 50+ replies', () => {
  assert.equal(evaluateFashionCandidate({ ...base, followers: 1001, replyCounts: [50, 80, 0] }).pass, true);
  assert.equal(evaluateFashionCandidate({ ...base, followers: 1000, replyCounts: [50, 80, 0] }).pass, false);
  assert.equal(evaluateFashionCandidate({ ...base, followers: 5000, replyCounts: [49, 100, 100] }).pass, true);
  assert.equal(evaluateFashionCandidate({ ...base, followers: 5000, replyCounts: [10, 20, 30] }).pass, false);
  assert.equal(evaluateFashionCandidate({ ...base, followers: 5000, replyCounts: [50, 60] }).pass, false);
});

test('a single recent original post with exactly fifty replies qualifies in single-post mode', () => {
  const criteria = { ...base, followers: 1001, requiredPosts: 1 };
  assert.equal(evaluateFashionCandidate({ ...criteria, replyCounts: [50] }).pass, true);
  assert.equal(evaluateFashionCandidate({ ...criteria, replyCounts: [0, 50, 0] }).pass, true);
  assert.equal(evaluateFashionCandidate({ ...criteria, replyCounts: [49] }).pass, false);
  assert.equal(evaluateFashionCandidate({ ...criteria, replyCounts: [] }).pass, false);
  assert.equal(evaluateFashionCandidate({ ...criteria, replyCounts: [0, 0, 0, 50] }).pass, false);
});

test('parses configured fashion search queries', () => {
  assert.deepEqual(parseFashionQueries('fashion, أزيَاء عربية, ربيع ٢٠٢٦, bad!, موضة\u061c'), ['fashion', 'أزيَاء عربية', 'ربيع ٢٠٢٦']);
  const defaults = parseFashionQueries(undefined);
  assert.deepEqual(defaults.slice(0, 4), ['chanel', 'met gala', 'fashion week', 'vogue korea']);
  assert.ok(defaults.includes('أزياء عربية'));
  assert.ok(defaults.every(query => parseFashionQueries(query)[0] === query));
});

test('concurrent searches skip historical clones and page forward if another account claims a match', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-clone-selection-'));
  const first = new AccountStore(dir);
  const second = new AccountStore(dir);
  try {
    first.upsert({ uuid: '3', username: 'olderClone', cloned: true, copiedFromUsername: 'OldTarget' });
    const a = first.upsert({ uuid: '1', username: 'alice' });
    const b = second.upsert({ uuid: '2', username: 'bob' });
    const { promise: bothExamining, resolve: release } = Promise.withResolvers<void>();
    const pages: string[] = [];
    let competingChecks = 0;
    const candidate = (id: string, username: string) => ({ id, username, public_metrics: { followers_count: 2000 } });
    const fetchImpl: typeof fetch = async input => {
      const url = new URL(String(input));
      const [, , , account, route, id] = url.pathname.split('/');
      if (route === 'search') {
        const token = url.searchParams.get('next_token');
        pages.push(`${account}:${token ?? 'first'}`);
        if (!token) return Response.json({
          data: [candidate('11', 'oldtarget'), candidate('12', 'weak'), candidate('13', 'popular')],
          meta: { next_token: 'page 2/+=' },
        });
        assert.equal(token, 'page 2/+=');
        return Response.json({ data: [candidate('13', 'popular'), candidate('14', 'another')] });
      }
      assert.notEqual(id, '11', 'historical target should be skipped before fetching its timeline');
      if (id === '13') {
        if (++competingChecks === 2) release();
        await bothExamining;
      }
      return Response.json({ data: (id === '12' ? [1, 2, 3] : [80, 70, 0]).map(reply_count => ({ public_metrics: { reply_count } })) });
    };
    const discover = (store: AccountStore, child: { id: number; uuid: string }) => discoverFashionTarget({
      accountId: child.uuid, origin: 'http://127.0.0.1:3000', queries: ['fashion'], fetchImpl,
      isAvailable: target => !store.cloneTargetTaken(child.id, target),
      reserve: target => store.reserveCloneTarget(child.id, target),
    });
    const [aTarget, bTarget] = await Promise.all([discover(first, a), discover(second, b)]);
    assert.deepEqual(new Set([aTarget, bTarget]), new Set(['popular', 'another']));
    assert.equal(competingChecks, 2);
    assert.equal(pages.filter(page => page.endsWith(':page 2/+=')).length, 1);

    const assigned = first.getCloneTarget(a.id)!;
    assert.equal(assigned.username, aTarget);
    first.completeClone(a.id, { name: 'Selected target' });
    assert.equal(second.getByUuid('1')?.username, a.username);
    assert.equal(second.getByUuid('1')?.copiedFromUuid, assigned.id);
    assert.equal(second.getByUuid('1')?.copiedFromUsername, aTarget);
    assert.equal(second.reserveCloneTarget(b.id, { id: assigned.id, username: 'renamedTarget' }), false);
  } finally {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('each search draws one keyword and keeps it through pagination and exhaustion', async () => {
  const requests: [string, string | null][] = [];
  let draws = 0;
  for (const [accountId, draw, keyword] of [['1', 0.9, 'ootd'], ['2', 0.1, 'fashion']] as const) {
    requests.length = 0;
    await assert.rejects(discoverFashionTarget({
      accountId, origin: 'http://127.0.0.1:3000', queries: ['fashion', 'ootd'],
      random: () => { draws++; return draw; },
      fetchImpl: async input => {
        const params = new URL(String(input)).searchParams;
        const token = params.get('next_token');
        requests.push([params.get('query')!, token]);
        const nextToken = !token || keyword === 'ootd' ? 'next-page' : undefined;
        return Response.json({ data: [], meta: { next_token: nextToken } });
      },
    }), new RegExp(`关键词「${keyword}」未找到符合条件且可用`));
    assert.deepEqual(requests, [[keyword, null], [keyword, 'next-page']]);
  }
  assert.equal(draws, 2);
});

test('default search follows the cursor after forty failures; an explicit cap reports why it stopped', async () => {
  const queryPages: number[] = [];
  const fetchImpl: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/search')) {
      const page = Number(url.searchParams.get('next_token') ?? 1);
      queryPages.push(page);
      return Response.json({
        data: Array.from({ length: page === 5 ? 1 : 10 }, (_, i) => {
          const id = String((page - 1) * 10 + i + 1);
          return { id, username: `blogger${id}`, public_metrics: { followers_count: 2000 } };
        }),
        meta: page < 5 ? { next_token: String(page + 1) } : {},
      });
    }
    const good = url.pathname.endsWith('/41/tweets');
    return Response.json({ data: (good ? [90, 80, 10] : [1, 2, 3]).map(reply_count => ({ public_metrics: { reply_count } })) });
  };
  const search = { accountId: '99', origin: 'http://127.0.0.1:3000', queries: ['fashion'], fetchImpl };
  assert.equal(await discoverFashionTarget(search), 'blogger41');
  assert.deepEqual(queryPages, [1, 2, 3, 4, 5]);
  queryPages.length = 0;
  await assert.rejects(discoverFashionTarget({ ...search, maxCandidates: 40 }), /候选检查上限 40/);
  assert.deepEqual(queryPages, [1, 2, 3, 4]);
});
