import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireBitWindow } from '../scripts/browser/bitbrowser-window-lease.ts';
import { BitBrowserWindowMissingError } from '../scripts/browser/bitbrowser-client.ts';

test('优先租原窗口，原窗口忙时换空闲窗口，释放后可复用', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bit-lease-'));
  const api = 'http://127.0.0.1:54345';
  try {
    await writeFile(join(root, 'bitbrowser-pool.json'), JSON.stringify({ version: 1, origin: api, slots: [{ number: 1, id: 'one', verified: true }, { number: 2, id: 'two', verified: true }] }));
    const opts = { root, isOpen: async () => false, isIsolated: async () => true, pollMs: 10 };
    const first = await acquireBitWindow('1', 'one', api, opts);
    const second = await acquireBitWindow('2', 'one', api, opts);
    assert.equal(first.windowId, 'one'); assert.equal(second.windowId, 'two');
    await first.release();
    const third = await acquireBitWindow('3', 'one', api, opts);
    assert.equal(third.windowId, 'one');
    await third.release(); await second.release();
    const fourth = await acquireBitWindow('4', 'one', api, { ...opts, isOpen: async id => id === 'one' });
    assert.equal(fourth.windowId, 'two'); await fourth.release();
    const missing = () => { throw new BitBrowserWindowMissingError(); };
    const fallback = await acquireBitWindow('5', 'one', api, { ...opts, isIsolated: async id => id === 'one' ? missing() : true });
    assert.equal(fallback.windowId, 'two'); await fallback.release();
    let prepared = 0;
    await assert.rejects(acquireBitWindow('6', 'one', api, {
      ...opts, isIsolated: async () => missing(), prepare: async () => {
        prepared++;
        return { version: 1, origin: api, slots: [] };
      },
    }), BitBrowserWindowMissingError);
    assert.equal(prepared, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
