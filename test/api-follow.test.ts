/** 验证API 授权账号选择、用户解析和关注断点的行为与边界。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalFollowClient, followApiUnavailable, followCandidatesApi } from '../scripts/follow/api-follow.ts';

test('follow waits for the account throttle after jitter and before making the request', async () => {
  const order: string[] = [];
  const client = new LocalFollowClient({ sleep: async () => { order.push('jitter'); }, fetchImpl: async () => {
    order.push('request'); return Response.json({ data: { following: true } });
  } });
  await client.follow('1', '2', async () => { order.push('throttle'); });
  assert.deepEqual(order, ['jitter', 'throttle', 'request']);
  await assert.rejects(client.follow('1', '2', async () => { throw new Error('cancelled before sending'); }), /cancelled/);
  assert.equal(order.filter(step => step === 'request').length, 1);
});

test('pins authorization and resolves usernames in a batch', async () => {
  const calls = [];
  const client = new LocalFollowClient({ fetchImpl: async (url, init) => {
    calls.push({ url, init });
    const value = url.endsWith('/api/accounts') ? { accounts: [{ user: { id: '1', username: 'me' }, scope: 'users.read follows.write' }] } : { data: [{ id: '22', username: 'Alice' }] };
    return new Response(JSON.stringify(value));
  } });
  assert.equal((await client.selectAccount()).id, '1');
  assert.deepEqual(await client.lookup('1', [{ username: 'alice' }]), { alice: '22' });
  assert.match(calls[1].url, /users\/by\?usernames=alice/);
});

test('requests public metrics for a batch and keeps valid zero counts', async () => {
  const user = { id: '123', username: 'Alice', public_metrics: { followers_count: 0, following_count: 12 } };
  const client = new LocalFollowClient({ sleep: async () => {}, fetchImpl: async input => {
    const url = new URL(String(input));
    assert.equal(url.searchParams.get('usernames'), 'alice');
    assert.equal(url.searchParams.get('user.fields'), 'public_metrics');
    return Response.json({ data: [user] });
  } });
  assert.deepEqual(await client.lookupBatch('42', ['alice'], true), [user]);
});

test('uses fallback only when the follow did not reach X or the API explicitly rejected access', () => {
  assert.equal(followApiUnavailable({ status: 402 }), true);
  assert.equal(followApiUnavailable({ status: 403, code: 'follow_api_unavailable' }), true);
  assert.equal(followApiUnavailable({ code: 'local_service_offline' }), true);
  assert.equal(followApiUnavailable({ status: 403 }), false);
  assert.equal(followApiUnavailable({ status: 502 }), false);
  assert.equal(followApiUnavailable({ status: 502 }, true), true);
  assert.equal(followApiUnavailable({ status: 429 }, true), false);
  assert.equal(followApiUnavailable({ status: 409, code: 'account_suspended' }, true), false);
});

test('follows resolved IDs, persists progress and half-open makes at most one new request', async () => {
  const calls = [], saves = [];
  const client = { follow: async (account, target) => { calls.push([account, target]); return { data: { following: true } }; } };
  const candidates = [{ username: 'A' }, { username: 'B' }, { username: 'missing' }];
  const result = await followCandidatesApi({ client, accountId: '1', candidates, ids: { a: '2', b: '3' }, save: async value => saves.push(value), maxNewFollows: 1 });
  assert.deepEqual(calls, [['1', '2']]);
  assert.deepEqual(result.unresolved, ['b', 'missing']);
  assert.equal(result.probeSucceeded, true); assert.equal(saves.length, 1);
});

test('does not repeat persisted users and reports unresolved names', async () => {
  const calls = [];
  const result = await followCandidatesApi({ client: { follow: async (...args) => { calls.push(args); return { data: { pending_follow: true } }; } }, accountId: '1', candidates: [{ username: 'A' }, { username: 'B' }, { username: 'C' }], ids: { a: '2', b: '3' }, progress: { matched: [{ username: 'A', status: 'following' }] }, save: async () => {} });
  assert.deepEqual(calls, [['1', '3']]); assert.deepEqual(result.unresolved, ['c']);
  assert.equal(result.matched[1].status, 'pending');
});
