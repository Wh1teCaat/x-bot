import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BitBrowserClient } from '../scripts/browser/bitbrowser-client.ts';
import { loadBitPool, prepareBitPool } from '../scripts/browser/bitbrowser-pool-state.ts';
import { acquireBitWindow } from '../scripts/browser/bitbrowser-window-lease.ts';

const apiUrl = 'http://127.0.0.1:54345';
const absent = { success: false, msg: '服务调用成功，但没有找到相应数据！' };
const isolated = { syncCookies: false, syncIndexedDb: false, syncExtensions: false, syncUserExtensions: false, syncLocalStorage: false };

function mockBitBrowser() {
  const windows = new Map<string, { id: string; name: string; remark: string }>();
  let created = 0;
  const client = new BitBrowserClient(apiUrl, async (url, init) => {
    const path = new URL(String(url)).pathname;
    const input = JSON.parse(String(init.body));
    if (path === '/browser/detail' && !windows.has(input.id)) return Response.json(absent);
    if (path === '/browser/list') return Response.json({ success: true, data: { list: [...windows.values()], totalNum: windows.size } });
    if (path === '/browser/update') {
      for (const [key, value] of Object.entries(isolated)) assert.equal(input[key], value);
      const id = `window-${++created}`;
      windows.set(id, { id, name: input.name, remark: input.remark });
      return Response.json({ success: true, data: { id } });
    }
    if (path === '/browser/detail') return Response.json({ success: true, data: isolated });
    assert.ok(['/health', '/browser/pids/alive'].includes(path));
    return Response.json({ success: true });
  });
  return { windows, client, created: () => created };
}

test('并发启动按需创建一个窗口，验证失败后用原窗口续试', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bit-provision-'));
  const { client, created } = mockBitBrowser();
  try {
    await assert.rejects(prepareBitPool(root, { apiUrl, client, verify: async () => { throw new Error('加载插件失败'); } }), /加载插件失败/);
    const first = (await loadBitPool(root, apiUrl)).slots[0];
    assert.equal(first.verified, undefined);
    let verifications = 0;
    const opts = { apiUrl, client, verify: async () => { verifications++; } };
    const pools = await Promise.all([prepareBitPool(root, opts), prepareBitPool(root, opts)]);
    assert.equal(created(), 1);
    assert.equal(verifications, 1);
    for (const pool of pools) assert.deepEqual(pool.slots, [{ ...first, verified: true }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('首选窗口缺失时恢复已有的项目窗口，窗口忙时按需创建空位', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bit-recover-'));
  const { windows, client, created } = mockBitBrowser();
  try {
    await writeFile(join(root, 'bitbrowser-pool.json'), JSON.stringify({ version: 1, origin: apiUrl, slots: [{ number: 1, id: 'stale', verified: true }] }));
    windows.set('external', { id: 'external', name: 'x-bot-pool-1', remark: 'foreign' });
    windows.set('existing', { id: 'existing', name: 'x-bot-pool-1', remark: 'x-bot isolated pool' });
    const opts = {
      root,
      isOpen: (id: string) => client.isOpen(id),
      isIsolated: (id: string) => client.isolated(id),
      prepare: (dir: string, input: Parameters<typeof prepareBitPool>[1]) => prepareBitPool(dir, { ...input, client, verify: async () => {} }),
    };
    const first = await acquireBitWindow('1', 'stale', apiUrl, opts);
    assert.equal(first.windowId, 'existing');
    assert.equal(created(), 0);
    try {
      const second = await acquireBitWindow('2', 'stale', apiUrl, opts);
      assert.equal(second.windowId, 'window-1');
      await second.release();
      assert.equal(created(), 1);
      assert.deepEqual((await loadBitPool(root, apiUrl)).slots.map(({ number, id }) => [number, id]), [[1, 'existing'], [2, 'window-1']]);
    } finally { await first.release(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
