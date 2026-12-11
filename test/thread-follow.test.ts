/** 验证原帖菜单关注和回复身份匹配的行为与边界。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectArabicReplyCandidates, partitionReplyCandidates } from '../scripts/replies/reply-candidates.ts';
import { followFromThread, matchThreadReply } from '../scripts/follow/thread-follow.ts';
import { runBrowserFollowBatch } from '../scripts/follow/browser-follow.ts';
import { connectBitBrowserCDP } from '../scripts/browser/browser-connection.ts';
import { FOLLOW_BATCH_INTERVAL_MS, FollowOutbox } from '../src/follow-outbox.ts';
import { FollowStore } from '../src/follow-store.ts';

const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('filters CSV reply language, validates post ID and deduplicates authors', () => {
  const csv = 'id,text,profileUrl,postUrl\n11,مرحبا,https://x.com/User,https://x.com/root/status/10\n12,hello,https://x.com/User,https://x.com/root/status/10\n13,السعودية,https://x.com/user,https://x.com/root/status/10\n14,مرحبا,https://x.com/Other,https://x.com/root/status/99\n';
  const c = collectArabicReplyCandidates(csv, '10');
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].replyIds, ['11', '13']);
  assert.equal(matchThreadReply('/User/status/11', c[0]), true);
  assert.equal(matchThreadReply('/Other/status/11', c[0]), false);
  assert.equal(matchThreadReply('/User/status/12', c[0]), false);
});

test('puts Arabic authors directly in the set and sends only remaining authors for evaluation', () => {
  const csv = 'id,text,profileUrl,postUrl\n11,hello,https://x.com/A,https://x.com/root/status/10\n12,مرحبا,https://x.com/a,https://x.com/root/status/10\n13,hello,https://x.com/B,https://x.com/root/status/10\n14,world,https://x.com/b,https://x.com/root/status/10\n';
  const { direct, remaining } = partitionReplyCandidates(csv, '10');
  assert.deepEqual(direct.map(c => c.username), ['A']);
  assert.deepEqual(direct[0].replyIds, ['11', '12']);
  assert.deepEqual(remaining.map(c => c.username), ['B']);
  assert.deepEqual(remaining[0].replyIds, ['13', '14']);
});

test('matches exact reply and follows via its menu without opening a profile', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage();
  const calls = [];
  const statuses = new Map();
  const store = {
    status: (a, n) => statuses.get(`${a}:${n}`),
    reserve: (a, n) => { statuses.set(`${a}:${n}`, 'uncertain'); return true; },
    record: (a, n, s) => statuses.set(`${a}:${n}`, s),
  };
  await page.route('https://x.com/**', async route => {
    calls.push(route.request().url());
    await route.fulfill({ contentType: 'text/html', body: `<!doctype html><a data-testid="AppTabBar_Profile_Link" href="/me">Profile</a>
      <article data-testid="tweet"><div data-testid="User-Name"><a href="/root">root</a></div><a href="/root/status/10"><time>time</time></a></article>
      <article id="target" data-testid="tweet"><div data-testid="User-Name"><a href="/Target">target</a></div><a href="/Target/status/11"><time>time</time></a><button data-testid="caret" onclick="document.querySelector('#menu').hidden=false">More</button></article>
      <article data-testid="tweet"><div data-testid="User-Name"><a href="/Other">other</a></div><a href="/Other/status/12"><time>time</time></a><button data-testid="caret" onclick="document.querySelector('#other-menu').hidden=false">More</button></article>
      <div id="menu" role="menu" hidden><button role="menuitem" id="follow" onclick="this.textContent='Unfollow @Target';document.querySelector('#menu').hidden=true;document.body.append(document.querySelector('#target'))">Follow @Target</button></div>
      <div id="other-menu" role="menu" hidden><button role="menuitem">Follow @Other</button></div>` });
  });
  page.waitForTimeout = async () => {};
  try {
    const result = await followFromThread(page, { url: 'https://x.com/root/status/10' }, [{ username: 'Target', replyIds: ['11'] }, { username: 'Other', replyIds: ['12'] }], store, async () => {}, () => {}, { maxNewFollows: 1 });
    assert.deepEqual(result.matched, [{ username: 'Target', status: 'following' }]);
    assert.deepEqual(result.unresolved, ['other']);
    assert.equal(result.probeSucceeded, true);
    assert.equal(statuses.get('me:target'), 'following');
    assert.equal(statuses.has('me:other'), false);
    assert.deepEqual(calls, ['https://x.com/root/status/10']);
  } finally { await browser.close(); }
});

test('does not follow a user from a reply ID absent from the selected set', () => {
  const candidate = { username: 'author', replyIds: ['123'] };
  assert.equal(matchThreadReply('/author/status/456', candidate), false);
  assert.equal(matchThreadReply('/other/status/123', candidate), false);
});

test('browser Outbox opens profiles in a hidden tab and verifies identity, follow results and rate limits', { skip: process.env.XBOT_BROWSER_TEST !== '1', timeout: 25000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xbot-browser-follow-'));
  const db = join(dir, 'following.sqlite');
  const queue = new FollowOutbox(db), follows = new FollowStore(db);
  // Attach without Playwright's default focus emulation, as for a running BitBrowser window.
  const chrome = spawn(executablePath, ['--headless', '--remote-debugging-port=0', `--user-data-dir=${join(dir, 'chrome')}`, '--no-first-run', 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  const closed = new Promise<void>(resolve => chrome.once('close', () => resolve()));
  const debugUrl = new Promise<string>((resolve, reject) => {
    let startup = '';
    chrome.stderr.setEncoding('utf8').on('data', chunk => {
      if (startup.length >= 4000) startup = startup.slice(-4000);
      startup += chunk;
      const match = startup.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) resolve(match[1]);
    });
    chrome.once('error', reject);
    chrome.once('exit', code => reject(new Error(`Chrome exited before opening its debugger (${code})`)));
  });
  let browser: Browser | undefined;
  try {
    browser = await connectBitBrowserCDP(await debugUrl);
    queue.enqueue('1', [
      { id: '2', username: 'Author', source: JSON.stringify({ postUrl: 'https://x.com/root/status/10', replyIds: ['11'] }) },
      { id: '@fan', username: 'Fan', source: 'run:followers:root' },
      { id: '4', username: 'Stale', source: 'run:followers:root' },
      { id: '6', username: 'Reverted', source: 'run:followers:root' },
      { id: '7', username: '7', source: 'inbound-follow' },
      { id: '8', username: 'Limited', source: 'run:followers:root' },
      { id: '9', username: 'Later', source: 'run:followers:root' },
      { id: '10', username: 'Unconfirmed', source: 'reply' },
      { id: '11', username: 'Covered', source: 'reply' },
    ]);
    follows.record('1', '6', 'following');
    const context = browser.contexts()[0];
    const [page] = context.pages();
    const collector = await context.newPage();
    const clicks: string[] = [], visited: string[] = [], fanActions: string[] = [];
    const activations: Array<{ visibility: string; trusted: boolean }> = [];
    let submitted = false;
    page.waitForTimeout = async delay => {
      assert.ok(delay >= 0 && delay <= 1000);
      fanActions.push('wait');
    };
    await page.exposeFunction('clicked', (name: string, visibility: string, trusted: boolean) => {
      clicks.push(name);
      activations.push({ visibility, trusted });
      if (name === 'Fan') fanActions.push('follow');
    });
    const actor = '<button data-testid="SideNav_AccountSwitcher_Button"><div>Me</div><div>@me</div></button>';
    await context.route('https://x.com/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/Collector/status/11') return route.fulfill({ contentType: 'text/html', body: '<main>Collecting</main>' });
      if (url.pathname === '/i/api/1.1/friendships/create.json') {
        await new Promise(resolve => setTimeout(resolve, 100));
        submitted = true;
        return route.fulfill({ json: { following: true } });
      }
      visited.push(url.pathname);
      if (url.pathname === '/Limited') return route.fulfill({ status: 429, contentType: 'text/html', body: '<html>Rate limit</html>' });
      const byId = url.pathname === '/i/user/7';
      const name = byId ? 'Inbound' : url.pathname.slice(1);
      const id = { Author: '2', Fan: '3', Stale: '99', Reverted: '6', Inbound: '7', Unconfirmed: '10', Covered: '11' }[name];
      if (!id) return route.fulfill({ status: 404, contentType: 'text/html', body: '<html>Not found</html>' });
      if (name === 'Fan') fanActions.push('profile');
      const result = name === 'Fan' ? 'Pending' : 'Following';
      const label = name === 'Fan' ? `Cancel follow request for @${name}` : `Unfollow @${name}`;
      const followed = (name === 'Author' ? submitted : name !== 'Unconfirmed' && clicks.includes(name)) || name === 'Inbound';
      const submit = name === 'Author' ? "void fetch('/i/api/1.1/friendships/create.json', { method: 'POST' });" : '';
      const control = followed ? `<button data-testid="${id}-unfollow" aria-label="${label}">${result}</button>` :
        `<button data-testid="${id}-follow" aria-label="Follow back @${name}" onclick="(async () => {
          ${submit} await clicked('${name}', document.visibilityState, event.isTrusted); this.dataset.testid='${id}-unfollow'; this.setAttribute('aria-label','${label}'); this.textContent='${result}';
        })()">Follow</button>`;
      const redirect = byId ? "<script>history.replaceState(null, '', '/Inbound')</script>" : '';
      const overlay = name === 'Covered' ? '<div style="position:fixed;inset:0;z-index:10">Overlay</div>' : '';
      await route.fulfill({ contentType: 'text/html', body: `${redirect}${actor}<main data-testid="primaryColumn">${control}</main>${overlay}` });
    });
    await collector.goto('https://x.com/Collector/status/11');
    await collector.bringToFront();
    assert.equal(await page.evaluate(() => document.visibilityState), 'hidden');
    let extraPages = 0;
    context.on('page', () => { extraPages++; });
    const started = Date.now();
    await assert.rejects(runBrowserFollowBatch(page, '1', 'me', ['2', '@fan', '4', '6', '7', '10', '11', '8', '9'], () => {}, () => false, dir), /HTTP 429/);
    assert.deepEqual(clicks, ['Author', 'Fan', 'Unconfirmed']);
    assert.deepEqual(activations, Array.from({ length: 3 }, () => ({ visibility: 'hidden', trusted: true })));
    assert.deepEqual(fanActions.slice(fanActions.indexOf('profile') - 1, fanActions.indexOf('follow') + 1), ['wait', 'profile', 'wait', 'follow']);
    assert.deepEqual(visited, ['/Author', '/Author', '/Fan', '/Fan', '/Stale', '/Reverted', '/i/user/7', '/Unconfirmed', '/Unconfirmed', '/Covered', '/Limited']);
    assert.equal(follows.status('1', '2'), 'following');
    assert.equal(follows.status('1', '3'), 'pending');
    assert.equal(follows.status('1', '4'), undefined);
    assert.equal(follows.status('1', '6'), 'uncertain');
    assert.equal(follows.status('1', '7'), 'following');
    assert.equal(follows.status('1', '10'), 'uncertain');
    assert.deepEqual(queue.db.prepare('SELECT target_id,status FROM follow_outbox ORDER BY CAST(target_id AS INTEGER)').all().map(row => [row.target_id, row.status]),
      [['2', 'done'], ['3', 'done'], ['4', 'manual'], ['6', 'manual'], ['7', 'done'], ['8', 'queued'], ['9', 'queued'], ['10', 'manual'], ['11', 'manual']]);
    assert.match(String(queue.db.prepare("SELECT error FROM follow_outbox WHERE target_id='11'").get()?.error), /被遮挡/);
    assert.equal(queue.db.prepare('SELECT count(*) AS n FROM follow_attempts').get().n, 4);
    assert.ok(queue.nextBatch('1') >= started + FOLLOW_BATCH_INTERVAL_MS);
    assert.equal(extraPages, 0);
    assert.equal(collector.url(), 'https://x.com/Collector/status/11');
    assert.equal(await collector.evaluate(() => document.visibilityState), 'visible');
  } finally {
    await browser?.close();
    chrome.kill(); await closed;
    queue.close(); follows.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('excludes very short Arabic symbols and preserves the correct post association', () => {
  const csv = 'id,text,profileUrl,postUrl\n21,١٢٣,https://x.com/a,https://x.com/root/status/10\n22,في,https://x.com/b,https://x.com/root/status/10\n23,مرحبا,https://x.com/c,https://x.com/root/status/11\n';
  assert.deepEqual(collectArabicReplyCandidates(csv, '10').map(c => c.username), ['b']);
});
