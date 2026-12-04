import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BitBrowserClient, BitBrowserRateLimitError, BitBrowserWindowMissingError, localBitBrowserOrigin } from '../scripts/browser/bitbrowser-client.ts';

test('仅允许本地 API 和本地浏览器调试端点', async () => {
  assert.equal(localBitBrowserOrigin('http://127.0.0.1:54345'), 'http://127.0.0.1:54345');
  for (const input of ['https://127.0.0.1:54345', 'http://example.com:54345', 'http://127.0.0.1:54345/other', 'http://user:pass@localhost:54345']) assert.throws(() => localBitBrowserOrigin(input));
  let received: any;
  const client = new BitBrowserClient('http://localhost:54345', async (url, init) => {
    received = { url, method: init.method, body: JSON.parse(String(init.body)) };
    if (String(url).endsWith('/health')) return Response.json({});
    return Response.json({ success: true, data: { ws: 'ws://127.0.0.1:43210/devtools/browser/abc-def', coreVersion: '130' } });
  });
  await client.health();
  const result = await client.open('window_1', ['/tmp/a', '/tmp/b']);
  assert.equal(result.ws, 'ws://127.0.0.1:43210/devtools/browser/abc-def');
  assert.deepEqual(received.body, { id: 'window_1', ignoreDefaultUrls: true, newPageUrl: 'about:blank', args: ['--load-extension=/tmp/a,/tmp/b'] });
  await assert.rejects(client.open('window/1'), /窗口 ID/);
  await assert.rejects(client.open('window1', ['/tmp/a,b']), /扩展路径/);
  const malicious = new BitBrowserClient('http://localhost:54345', async () => Response.json({ success: true, data: { ws: 'ws://evil.example:1234/devtools/browser/abc' } }));
  await assert.rejects(malicious.open('window1'), /本机浏览器端点/);
});

test('不会把接口返回的敏感错误信息写入异常', async () => {
  const client = new BitBrowserClient('http://localhost:54345', async () => Response.json({ success: false, msg: 'cookie=secret' }));
  await assert.rejects(client.open('window1'), error => error instanceof Error && !error.message.includes('secret'));
});

test('识别比特 API 报告窗口不存在，其他失败继续报错', async () => {
  const api = 'http://localhost:54345';
  const missing = new BitBrowserClient(api, async () => Response.json({ success: false, msg: '服务调用成功，但没有找到相应数据！' }));
  assert.equal(await missing.windowExists('window1'), false);
  await assert.rejects(missing.isolated('window1'), BitBrowserWindowMissingError);
  const present = new BitBrowserClient(api, async () => Response.json({ success: true, data: { syncCookies: true } }));
  assert.equal(await present.windowExists('window1'), true);
  assert.equal(await present.isolated('window1'), false);
  const failure = new BitBrowserClient(api, async () => Response.json({ success: false, msg: '客户端服务异常' }));
  await assert.rejects(failure.windowExists('window1'), /操作失败/);
});

test('HTTP 200 的限流提示和 HTTP 429 都会退避，窗口缺失仍能正确识别', async () => {
  const replies = [
    Response.json({ success: false, msg: '请求频繁，请调整请求频率' }),
    Response.json({ success: false }, { status: 429, headers: { 'Retry-After': '3' } }),
    Response.json({ success: false, msg: '服务调用成功，但没有找到相应数据！' }),
  ];
  let requests = 0;
  const deferred: number[] = [];
  const client = new BitBrowserClient('http://localhost:54345', async () => replies.shift()!, { wait: async () => { requests++; }, defer: async delay => { deferred.push(delay); } });
  assert.equal(await client.windowExists('window1'), false);
  assert.equal(requests, 3);
  assert.deepEqual(deferred, [1000, 3000]);
});

test('连续限流会停止重试，并通知其他进程继续等待', async () => {
  let requests = 0;
  const deferred: number[] = [];
  const client = new BitBrowserClient('http://localhost:54345', async () => {
    requests++;
    return Response.json({ success: false, msg: '请求频繁，请调整请求频率' });
  }, { wait: async () => {}, defer: async delay => { deferred.push(delay); } });
  await assert.rejects(client.windowExists('window1'), BitBrowserRateLimitError);
  assert.equal(requests, 3);
  assert.deepEqual(deferred, [1000, 2000, 4000]);
});
