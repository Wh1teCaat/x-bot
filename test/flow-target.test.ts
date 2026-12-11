/** 验证统一流程只复用已 clone 的持久化目标。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveFlowTarget, verifyRequestedTargetId } from '../scripts/loop/flow-target.ts';

const base = { cloned: false, copiedFromUsername: null } as any;

test('uses a persisted target for a cloned account', () => {
  assert.equal(resolveFlowTarget({ ...base, cloned: true, copiedFromUsername: 'YahooNewsTopics' }), 'YahooNewsTopics');
  assert.equal(resolveFlowTarget({ ...base, cloned: true, copiedFromUsername: 'YahooNewsTopics' }, '@yahoonewstopics'), 'YahooNewsTopics');
});

test('refuses to switch target on a cloned account', () => {
  assert.throws(() => resolveFlowTarget({ ...base, cloned: true, copiedFromUsername: 'YahooNewsTopics' }, 'other'), /不能直接更换目标/);
});

test('accepts a selected target before any profile copy', () => {
  assert.throws(() => resolveFlowTarget(base), /缺少目标博主/);
  assert.equal(resolveFlowTarget(base, '@YahooNewsTopics'), 'YahooNewsTopics');
});

test('verifies the same target in the browser when X API cannot resolve it', async () => {
  for (const status of [402, 429, 502, undefined]) {
    let reads = 0;
    const reasons: string[] = [];
    const id = await verifyRequestedTargetId({
      apiLookup: async () => {
        if (status) throw Object.assign(new Error('unavailable'), { status });
        return undefined;
      },
      browserLookup: async () => { reads++; return '24929621'; },
      onFallback: reason => reasons.push(reason),
    });
    assert.equal(id, '24929621');
    assert.equal(reads, 1);
    assert.equal(reasons.length, 1);
  }
});

test('uses the API result directly and preserves suspended-account and identity errors', async () => {
  const browserLookup = async () => assert.fail('unexpected browser lookup');
  assert.equal(await verifyRequestedTargetId({ apiLookup: async () => '24929621', browserLookup }), '24929621');
  for (const error of [
    Object.assign(new Error('account suspended'), { status: 409, code: 'account_suspended' }),
    new Error('用户查询返回无效身份'),
  ]) {
    await assert.rejects(verifyRequestedTargetId({ apiLookup: async () => { throw error; }, browserLookup }), error);
  }
});
