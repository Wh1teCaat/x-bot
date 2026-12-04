/** 验证浏览器操作随机等待及访问计数的行为与边界。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionDelay, createProfileVisitDelay, pageAction } from '../scripts/browser/action-delay.ts';

test('adds a random delay within the requested inclusive range', async () => {
  const delays = [];
  const page = { waitForTimeout: async ms => delays.push(ms) };
  await actionDelay(page, () => 0);
  await actionDelay(page, () => 0.5);
  await actionDelay(page, () => 0.999999);
  assert.deepEqual(delays, [0, 500, 1000]);
});

test('waits before each individual action and preserves its result', async () => {
  const events: (string | number)[] = [];
  const page = { waitForTimeout: async (ms: number) => { events.push(ms); } };
  const value = await pageAction(async () => { events.push('navigate'); return 42; }, page);
  await pageAction(async () => { events.push('click'); }, page);
  assert.equal(value, 42);
  assert.equal(events[1], 'navigate');
  assert.equal(events[3], 'click');
  for (const i of [0, 2]) assert.ok(typeof events[i] === 'number' && events[i] >= 0 && events[i] <= 1000);
});

test('waits only after every tenth profile visit', async () => {
  const delays = [];
  const visit = createProfileVisitDelay({ waitForTimeout: async ms => delays.push(ms) }, () => 0.999999);
  for (let i = 0; i < 21; i++) await visit();
  assert.deepEqual(delays, [5000, 5000]);
});
