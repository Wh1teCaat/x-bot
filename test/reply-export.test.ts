/** 验证帖子回复数解析与页面选择的行为与边界。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EmptyReplyScanError, formatRepliesCsv, parseReplyCount, bestPost, findBloggerPosts, panelAction, scanAndExport } from '../scripts/replies/reply-export.ts';
import { partitionReplyCandidates } from '../scripts/replies/reply-candidates.ts';
import { handleEmptyReplyExportFailure } from '../scripts/loop/reply-export-failure.ts';
import { ProcessedPosts } from '../scripts/loop/processed-posts.ts';
import { chromium } from 'playwright';
import { bindTaskPage, getTaskPage } from '../scripts/browser/task-pages.ts';
import { getCollectorPage } from '../scripts/replies/reply-export.ts';
import { waitForXPageContent, XPageLogoTimeout } from '../scripts/browser/x-page-logo.ts';

test('main page stays bound while listener tabs are reordered, navigated and reselected', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const context = await browser.newContext();
    await context.route('https://x.com/**', route => route.fulfill({ contentType: 'text/html', body: '<main>Fixture</main>' }));
    const unrelated = await context.newPage();
    await unrelated.goto('https://x.com/home');
    const chat = await getTaskPage(context, 'chat');
    await chat.goto('https://x.com/i/chat');
    const notifications = await getTaskPage(context, 'notifications');
    await notifications.goto('https://x.com/notifications');
    const main = await getCollectorPage(context);
    assert.ok(![chat, notifications, unrelated].includes(main));
    await main.goto('https://x.com/author');
    await notifications.bringToFront();
    assert.equal(await getCollectorPage(context), main);
    assert.equal(await getCollectorPage(context, main), main);
    await assert.rejects(bindTaskPage(context, chat, 'main'), /其他用途/);
    await (await getCollectorPage(context)).goto('https://x.com/search?q=fixture');
    assert.equal(chat.url(), 'https://x.com/i/chat');
    assert.equal(notifications.url(), 'https://x.com/notifications');
    assert.equal(unrelated.url(), 'https://x.com/home');
    await main.close();
    await assert.rejects(getCollectorPage(context), /已关闭/);
    assert.equal(chat.isClosed(), false);
  } finally { await browser.close(); }
});

test('collects the timeline while the notification tab is active', { skip: process.env.XBOT_BROWSER_TEST !== '1', timeout: 15000 }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const context = await browser.newContext();
    await context.route('https://x.com/author', route => route.fulfill({
      contentType: 'text/html',
      body: `<main style="min-height:3000px"><article data-testid="tweet"></article>
        <article data-testid="tweet"><a href="/author/status/101"><time>today</time></a><button data-testid="reply">2</button></article>
        </main><script>
          addEventListener('scroll', () => {
            const main = document.querySelector('main');
            for (let id = 102; id <= 110; id++) main.insertAdjacentHTML('beforeend',
              '<article data-testid="tweet"><a href="/author/status/' + id + '"><time>today</time></a><button data-testid="reply">3</button></article>');
          }, { once: true });
        </script>`,
    }));
    const main = await context.newPage();
    const notifications = await context.newPage();
    await notifications.bringToFront();
    const posts = await findBloggerPosts(main, 'author');
    assert.equal(posts.length, 10);
    assert.deepEqual(posts[0], { url: 'https://x.com/author/status/101', replies: 2 });
    assert.equal(posts.at(-1)?.url, 'https://x.com/author/status/110');
  } finally { await browser.close(); }
});

test('parses visible reply counts and rejects unrecognized text', () => {
  for (const [input, expected] of [['', 0], ['1,234', 1234], ['1.9K', 1900], ['2M', 2000000], ['3万', 30000], ['45 replies', 45], ['unavailable', null]]) {
    assert.equal(parseReplyCount(input), expected);
  }
});

test('recognizes a stuck X logo only after content times out', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const page = await browser.newPage();
    await page.route('https://x.com/**', route => route.fulfill({
      contentType: 'text/html', body: '<div id="placeholder"><svg aria-label="X" width="24" height="24"></svg></div>',
    }));
    await page.goto('https://x.com/home');
    const main = page.getByTestId('primaryColumn');
    await assert.rejects(waitForXPageContent(page, main, 50), XPageLogoTimeout);
    await page.evaluate(() => {
      const content = document.createElement('main');
      content.dataset.testid = 'primaryColumn';
      content.textContent = 'Timeline';
      document.body.append(content);
    });
    await waitForXPageContent(page, main, 50);
    await assert.rejects(waitForXPageContent(page, page.getByTestId('tweet'), 50), { name: 'TimeoutError' });
  } finally { await browser.close(); }
});

test('chooses the first highest count and ignores unreadable counts', () => {
  assert.deepEqual(bestPost([{ replies: null }, { replies: 12, url: 'a' }, { replies: 12, url: 'b' }, { replies: 4 }]), { replies: 12, url: 'a' });
  assert.equal(bestPost([{ replies: null }]), null);
});

test('retries one finished empty scan while a different post result cannot be retried', async () => {
  const post = { url: 'https://x.com/author/status/123', replies: 20 };
  for (const code of ['123', '456']) {
    let navigations = 0;
    let helpersClosed = 0;
    let scanClicks = 0;
    let statusState: any = code === '123'
      ? { state: 'idle', target: null, count: 0 }
      : { state: 'done', target: { code }, count: 0, stoppedWhy: 'end_of_list', startedAt: 1000 };
    const session = {
      send: async (method: string, params?: any) => {
        if (method === 'Runtime.callFunctionOn') {
          const action = params?.arguments?.[0]?.value;
          if (action === 'scan') {
            scanClicks++;
            statusState = { state: 'running', target: { code }, count: 0, startedAt: 1000 * scanClicks };
            return { result: { value: { alreadyOpen: true } } };
          }
          return { result: { value: { alreadyOpen: true } } };
        }
        return ({
          'DOM.getDocument': { root: { nodeId: 1 } },
          'DOM.querySelector': { nodeId: 2 },
          'DOM.describeNode': { node: { shadowRoots: [{ nodeId: 3 }] } },
          'DOM.resolveNode': { object: { objectId: 'panel' } },
        } as Record<string, unknown>)[method];
      },
      detach: async () => {},
    };
    const context = {
      newPage: async () => ({
        goto: async () => {}, waitForTimeout: async () => {}, close: async () => { helpersClosed++; },
        evaluate: async (_fn: unknown, arg: unknown) => {
          if (typeof arg === 'string') return 1;
          const current = statusState;
          if (current.state === 'running') {
            statusState = { state: 'done', target: { code }, count: 0, stoppedWhy: 'end_of_list', startedAt: current.startedAt };
          }
          return current;
        },
      }),
      newCDPSession: async () => session,
    };
    const page = {
      context: () => context, waitForTimeout: async () => {}, bringToFront: async () => {},
      url: () => post.url,
      goto: async () => { navigations++; },
      reload: async () => {},
      locator: () => ({ first: () => ({ waitFor: async () => {}, innerText: async () => '', getAttribute: async () => '20 replies' }) }),
    };
    await assert.rejects(scanAndExport(page, post), code === '123' ? /未捕获回复.*end_of_list/ : /已有其他帖子任务/);
    const expected = code === '123' ? 2 : 1;
    assert.equal(navigations, expected);
    assert.equal(helpersClosed, expected);
    assert.equal(scanClicks, code === '123' ? 2 : 0);
  }
});

test('retry refuses stale done+count=0 and confirms a second scan actually starts', async () => {
  const post = { url: 'https://x.com/author/status/123', replies: 20 };

  // 场景 1：首次和重试进入时均看到旧 done(count=0, startedAt=1000)，点击 Scan 后以新 startedAt 确认发起第二次扫描。
  {
    let navigations = 0;
    let scanClicks = 0;
    let currentStatus: any = { state: 'done', target: { code: '123' }, count: 0, stoppedWhy: 'end_of_list', startedAt: 1000 };
    const session = {
      send: async (method: string, params?: any) => {
        if (method === 'Runtime.callFunctionOn') {
          const action = params?.arguments?.[0]?.value;
          if (action === 'scan') {
            scanClicks++;
            currentStatus = { state: 'done', target: { code: '123' }, count: 0, stoppedWhy: 'end_of_list', startedAt: 1000 + scanClicks * 1000 };
            return { result: { value: { alreadyOpen: true } } };
          }
          return { result: { value: { alreadyOpen: true } } };
        }
        return ({
          'DOM.getDocument': { root: { nodeId: 1 } },
          'DOM.querySelector': { nodeId: 2 },
          'DOM.describeNode': { node: { shadowRoots: [{ nodeId: 3 }] } },
          'DOM.resolveNode': { object: { objectId: 'panel' } },
        } as Record<string, unknown>)[method];
      },
      detach: async () => {},
    };
    const context = {
      newPage: async () => ({
        goto: async () => {}, waitForTimeout: async () => {}, close: async () => {},
        evaluate: async (_fn: unknown, arg: unknown) => typeof arg === 'string' ? 1 : currentStatus,
      }),
      newCDPSession: async () => session,
    };
    const page = {
      context: () => context, waitForTimeout: async () => {}, bringToFront: async () => {},
      url: () => post.url,
      goto: async () => { navigations++; },
      reload: async () => {},
      locator: () => ({ first: () => ({ waitFor: async () => {}, innerText: async () => '', getAttribute: async () => '20 replies' }) }),
    };
    await assert.rejects(scanAndExport(page, post), EmptyReplyScanError);
    assert.equal(navigations, 2);
    assert.equal(scanClicks, 2, 'must actually click Scan on both initial stale done and retry');
  }

  // 场景 2：重试点击 Scan 后状态一直停留在旧 done(startedAt=1000)，不得把旧结果当成新扫描结果。
  {
    let scanClicks = 0;
    let reloads = 0;
    let currentStatus: any = { state: 'idle', target: null, count: 0 };
    const session = {
      send: async (method: string, params?: any) => {
        if (method === 'Runtime.callFunctionOn') {
          const action = params?.arguments?.[0]?.value;
          if (action === 'scan') {
            scanClicks++;
            // 第一次点击正常启动并结束为空；重试期间点击不再更新 startedAt，模拟旧 done 卡住。
            if (scanClicks === 1) {
              currentStatus = { state: 'done', target: { code: '123' }, count: 0, stoppedWhy: 'end_of_list', startedAt: 1000 };
            }
            return { result: { value: { alreadyOpen: true } } };
          }
          return { result: { value: { alreadyOpen: true } } };
        }
        return ({
          'DOM.getDocument': { root: { nodeId: 1 } },
          'DOM.querySelector': { nodeId: 2 },
          'DOM.describeNode': { node: { shadowRoots: [{ nodeId: 3 }] } },
          'DOM.resolveNode': { object: { objectId: 'panel' } },
        } as Record<string, unknown>)[method];
      },
      detach: async () => {},
    };
    const context = {
      newPage: async () => ({
        goto: async () => {}, waitForTimeout: async () => {}, close: async () => {},
        evaluate: async (_fn: unknown, arg: unknown) => typeof arg === 'string' ? 1 : currentStatus,
      }),
      newCDPSession: async () => session,
    };
    const page = {
      context: () => context, waitForTimeout: async () => {}, bringToFront: async () => {},
      url: () => post.url,
      goto: async () => {},
      reload: async () => { reloads++; },
      locator: () => ({ first: () => ({ waitFor: async () => {}, innerText: async () => '', getAttribute: async () => '20 replies' }) }),
    };
    await assert.rejects(scanAndExport(page, post), /重试点击 Scan 后未确认启动新扫描/);
    assert.equal(scanClicks, 3, '1 initial scan + 2 retry scan attempts before failing');
    assert.equal(reloads, 1);
  }
});

test('multi-post empty export failure stays per-post pending retry while single-post throws', () => {
  const err = new EmptyReplyScanError('CommentCrate 扫描完成但未捕获回复（帖子 111，显示回复数 20，停止原因 end_of_list）', 2000);
  const posts = [
    { url: 'https://x.com/blogger/status/111', replies: 20 },
    { url: 'https://x.com/blogger/status/222', replies: 30 },
  ];
  const state: any = {
    followAccountId: '999',
    blogger: 'blogger',
    singlePost: false,
    phase: 'replies',
    posts,
    postIndex: 0,
    post: posts[0],
    results: [],
    candidates: [{ username: 'should_clear' }],
    follow: { matched: [{ username: 'should_clear' }], unresolved: [] },
  };

  const first = handleEmptyReplyExportFailure(state, err, { noFollowers: false, now: () => '2026-12-21T06:00:00.000Z' });
  assert.equal(first.nextStage, 'export');
  assert.equal(first.nextStatus, 'running');
  assert.equal(state.postIndex, 1);
  assert.equal(state.post.url, posts[1].url);
  assert.equal(state.failedPosts.length, 1);
  assert.equal(state.failedPosts[0].status, 'pending_retry');
  assert.equal(state.failedPosts[0].postUrl, posts[0].url);
  assert.match(state.failedPosts[0].retryCommand, /--post-url https:\/\/x\.com\/blogger\/status\/111/);
  assert.deepEqual(state.candidates, []);
  assert.equal(state.follow, undefined);

  // 验证历史导入也不会把待补抓的失败帖误标为已处理。
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, state TEXT NOT NULL)');
  db.prepare('INSERT INTO runs VALUES (?, ?)').run('run-1', JSON.stringify(state));
  const processed = new ProcessedPosts(db);
  processed.importHistory('999');
  assert.equal(processed.has('999', posts[0].url), false);
  db.close();

  // 最后一帖也为空时推进到粉丝导出或完成（noFollowers=true）。
  const second = handleEmptyReplyExportFailure(state, err, { noFollowers: true, now: () => '2026-12-21T06:01:00.000Z' });
  assert.equal(second.nextStage, 'done');
  assert.equal(second.nextStatus, 'completed');
  assert.equal(state.failedPosts.length, 2);

  // 单帖任务继续明确报错，不吞异常。
  const singleState: any = {
    followAccountId: '999',
    singlePost: true,
    phase: 'replies',
    posts: [posts[0]],
    postIndex: 0,
    post: posts[0],
  };
  assert.throws(() => handleEmptyReplyExportFailure(singleState, err), EmptyReplyScanError);
  assert.equal(singleState.failedPosts, undefined);
});

test('handles CommentCrate onboarding and an already open panel', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage();
  try {
    await page.setContent('<div id="commentcrate-panel-host"></div>');
    await page.evaluate(() => {
      const root = document.querySelector('#commentcrate-panel-host')!.attachShadow({ mode: 'closed' });
      root.innerHTML = '<div class="intro"><button class="go">Scan</button></div><button aria-label="Scan comments" style="display:none">Scan</button>';
      root.querySelector('.go')!.addEventListener('click', () => { document.body.dataset.scanned = 'intro'; });
    });
    const session = await page.context().newCDPSession(page);
    await panelAction(page, session, 'open');
    await panelAction(page, session, 'scan');
    assert.equal(await page.locator('body').getAttribute('data-scanned'), 'intro');
    await session.detach();
  } finally { await browser.close(); }
});

test('finds the CommentCrate scan button by its class when its label is localized', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage();
  try {
    await page.setContent('<div id="commentcrate-panel-host"></div>');
    await page.evaluate(() => {
      const root = document.querySelector('#commentcrate-panel-host')!.attachShadow({ mode: 'closed' });
      root.innerHTML = '<button class="primary scanbtn" aria-label="댓글 가져오기"><span>가져오기</span></button>';
      root.querySelector('.scanbtn')!.addEventListener('click', () => { document.body.dataset.scanned = 'yes'; });
    });
    const session = await page.context().newCDPSession(page);
    await panelAction(page, session, 'open');
    assert.equal(await page.locator('body').getAttribute('data-scanned'), null);
    await panelAction(page, session, 'scan');
    assert.equal(await page.locator('body').getAttribute('data-scanned'), 'yes');
    await session.detach();
  } finally { await browser.close(); }
});

test('falls back to DOM reply scraping on X new frontend without data-testid and writes compatible CSV', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const csv = formatRepliesCsv([
    { id: '9001', text: 'hello, "world"\nline2', profileUrl: 'https://x.com/alice', postUrl: 'https://x.com/blogger/status/8000' },
  ]);
  const parsed = partitionReplyCandidates(csv, '8000');
  assert.equal(parsed.remaining.length, 1);
  assert.equal(parsed.remaining[0].username, 'alice');

  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  const dir = await mkdtemp(join(tmpdir(), 'xbot-dom-replies-'));
  try {
    const page = await browser.newPage();
    const postUrl = 'https://x.com/20thcentury/status/2129984306034749737';
    await page.route('https://x.com/**', route => route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><main>
        <article>
          <div>20th Century Studios</div><div>@20thcentury</div>
          <a href="/20thcentury/status/2129984306034749737">Dec 8</a>
          <div>Main post text</div>
          <button aria-label="106 Replies. Reply">106</button>
        </article>
        <article>
          <div>Ad Account</div><div>@ad_only</div><div>Sponsored text</div>
        </article>
        <article>
          <div>Moon Roll</div><div>@moonroll</div>
          <a href="/moonroll/status/2130018932652183690">Dec 8</a>
          <div>Awesome trailer!</div><div>47</div>
        </article>
        <article>
          <div>The Metal One</div><div>@Marker1Mark</div>
          <a href="/Marker1Mark/status/2129987085490880705">Dec 8</a>
          <div>HE RETURNS</div><div>37</div>
        </article>
      </main>`,
    }));
    const result = await scanAndExport(page, { url: postUrl, replies: 106 }, dir);
    assert.equal(result.plan, 'dom-fallback');
    assert.equal(result.count, 2);
    const content = await readFile(result.destination, 'utf8');
    const candidates = partitionReplyCandidates(content, '2129984306034749737');
    assert.deepEqual(candidates.remaining.map(c => c.username), ['moonroll', 'Marker1Mark']);
    assert.equal(candidates.remaining[0].replies[0], 'Awesome trailer!');
    assert.equal(candidates.remaining[1].replies[0], 'HE RETURNS');
  } finally {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});
