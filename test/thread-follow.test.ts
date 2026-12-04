/** 验证原帖菜单关注和回复身份匹配的行为与边界。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectArabicReplyCandidates, partitionReplyCandidates } from '../scripts/replies/reply-candidates.ts';
import { followFromThread, matchThreadReply } from '../scripts/follow/thread-follow.ts';
import { runBrowserFollowBatch } from '../scripts/follow/browser-follow.ts';
import { FollowOutbox } from '../src/follow-outbox.ts';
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

test('browser fallback follows the exact exported reply and opens matching follower profiles via People search', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xbot-browser-follow-'));
  const db = join(dir, 'following.sqlite');
  const queue = new FollowOutbox(db), follows = new FollowStore(db);
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    queue.enqueue('1', [
      { id: '2', username: 'Author', source: JSON.stringify({ postUrl: 'https://x.com/root/status/10', replyIds: ['11'] }) },
      { id: '@fan', username: 'Fan', source: 'run:followers:root' },
      { id: '4', username: 'Stale', source: 'run:followers:root' },
      { id: '6', username: 'Reverted', source: 'run:followers:root' },
      { id: '5', username: 'SearchDown', source: 'run:followers:root' },
    ]);
    const context = await browser.newContext();
    const page = await context.newPage();
    const clicks: string[] = [], visited: string[] = [], fanActions: string[] = [];
    page.waitForTimeout = async delay => {
      assert.ok(delay >= 0 && delay <= 1000);
      fanActions.push('wait');
    };
    await page.exposeFunction('clicked', (name: string) => {
      clicks.push(name);
      if (name === 'Fan') fanActions.push('follow');
    });
    const actor = '<button data-testid="SideNav_AccountSwitcher_Button"><div>Me</div><div>@me</div></button>';
    await context.route('https://x.com/**', async route => {
      const url = new URL(route.request().url());
      visited.push(url.pathname);
      let body = '';
      if (url.pathname === '/root/status/10') body = `
        <article data-testid="tweet"><div data-testid="User-Name"><a href="/Author">Author</a></div><a href="/Author/status/11"><time>one</time></a>
          <button data-testid="caret" onclick="document.querySelector('#menu').hidden=false">More</button></article>
        <div id="menu" role="menu" hidden><button role="menuitem" onclick="clicked('Author');this.textContent='Unfollow @Author';this.parentElement.hidden=true;">Follow @Author</button></div>`;
      if (url.pathname === '/search') {
        assert.equal(url.searchParams.get('f'), 'user');
        const name = url.searchParams.get('q')!.slice(1);
        if (name === 'Fan') fanActions.push('search');
        body = name === 'SearchDown' ? '<main data-testid="primaryColumn">Something went wrong. Try reloading.</main>' :
          `<div data-testid="UserCell"><a href="/${name}">@${name}</a><button onclick="clicked('search-card')">Follow @${name}</button></div>`;
      }
      if (url.pathname === '/Fan' || url.pathname === '/Stale' || url.pathname === '/Reverted') {
        const name = url.pathname.slice(1);
        if (name === 'Fan') fanActions.push('profile');
        const id = name === 'Fan' ? '3' : name === 'Reverted' ? '6' : '99';
        body = `<main data-testid="primaryColumn"><button data-testid="${id}-follow" aria-label="Follow back @${name}" onclick="clicked('${name}');this.dataset.testid='${id}-unfollow';this.setAttribute('aria-label','Cancel follow request for @${name}');this.textContent='Pending'">Follow</button></main>`;
        if (name === 'Fan' && clicks.includes(name)) body = `<main data-testid="primaryColumn"><button data-testid="3-cancelFollowRequest" aria-label="Cancel follow request for @Fan">Pending</button></main>`;
      }
      await route.fulfill({ contentType: 'text/html', body: actor + body });
    });
    await assert.rejects(runBrowserFollowBatch(page, '1', 'me', ['2', '@fan', '4', '6', '5'], () => {}, () => false, dir), /X 用户搜索暂不可用/);
    assert.deepEqual(clicks, ['Author', 'Fan', 'Reverted']);
    assert.deepEqual(fanActions.slice(fanActions.indexOf('search') - 1, fanActions.indexOf('follow') + 1), ['wait', 'search', 'wait', 'profile', 'wait', 'follow']);
    assert.deepEqual(visited, ['/root/status/10', '/search', '/Fan', '/Fan', '/search', '/Stale', '/search', '/Reverted', '/Reverted', '/search']);
    assert.equal(follows.status('1', '2'), 'following');
    assert.equal(follows.status('1', '3'), 'pending');
    assert.equal(follows.status('1', '4'), undefined);
    assert.equal(follows.status('1', '6'), 'uncertain');
    assert.deepEqual(queue.db.prepare('SELECT target_id,status FROM follow_outbox ORDER BY target_id').all().map(row => [row.target_id, row.status]), [['2', 'done'], ['3', 'done'], ['4', 'manual'], ['5', 'queued'], ['6', 'manual']]);
    assert.equal(queue.db.prepare('SELECT count(*) AS n FROM follow_attempts').get().n, 3);
  } finally {
    await browser.close(); queue.close(); follows.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('excludes very short Arabic symbols and preserves the correct post association', () => {
  const csv = 'id,text,profileUrl,postUrl\n21,١٢٣,https://x.com/a,https://x.com/root/status/10\n22,في,https://x.com/b,https://x.com/root/status/10\n23,مرحبا,https://x.com/c,https://x.com/root/status/11\n';
  assert.deepEqual(collectArabicReplyCandidates(csv, '10').map(c => c.username), ['b']);
});
