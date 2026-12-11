/** 验证帖子回复数解析与页面选择的行为与边界。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { parseReplyCount, bestPost, findBloggerPosts, panelAction, scanAndExport } from '../scripts/replies/reply-export.ts';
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
    const session = {
      send: async method => ({
        'DOM.getDocument': { root: { nodeId: 1 } },
        'DOM.querySelector': { nodeId: 2 },
        'DOM.describeNode': { node: { shadowRoots: [{ nodeId: 3 }] } },
        'DOM.resolveNode': { object: { objectId: 'panel' } },
        'Runtime.callFunctionOn': { result: { value: true } },
      }[method]),
      detach: async () => {},
    };
    const context = {
      newPage: async () => ({
        goto: async () => {}, waitForTimeout: async () => {}, close: async () => { helpersClosed++; },
        evaluate: async (_, arg) => typeof arg === 'string' ? 1
          : { state: 'done', target: { code }, count: 0, stoppedWhy: 'end_of_list' },
      }),
      newCDPSession: async () => session,
    };
    const page = {
      context: () => context, waitForTimeout: async () => {}, bringToFront: async () => {},
      goto: async () => { navigations++; },
      locator: () => ({ first: () => ({ waitFor: async () => {}, innerText: async () => '', getAttribute: async () => '20 replies' }) }),
    };
    await assert.rejects(scanAndExport(page, post), code === '123' ? /未捕获回复.*end_of_list/ : /已有其他帖子任务/);
    const expected = code === '123' ? 2 : 1;
    assert.equal(navigations, expected);
    assert.equal(helpersClosed, expected);
  }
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
    await panelAction(session, 'open');
    await panelAction(session, 'scan');
    assert.equal(await page.locator('body').getAttribute('data-scanned'), 'intro');
    await session.detach();
  } finally { await browser.close(); }
});
