import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { readBrowserProfile, readBrowserPosts } from '../scripts/browser/browser-profile.ts';
import { createBrowserMirrorClient } from '../scripts/mirror/browser-mirror-client.ts';
import { discoverBrowserFashionTarget } from '../scripts/clone_user/browser-fashion-target.ts';
import { withChatPageLock } from '../scripts/follow/account-outbox-lock.ts';

const options = { skip: process.env.XBOT_BROWSER_TEST !== '1', timeout: 25_000 };
const recentIso = new Date().toISOString();
const profile = `<a data-testid="AppTabBar_Profile_Link" href="/owner">Owner</a>
  <main data-testid="primaryColumn"><div data-testid="UserName">Target<br>@target</div><div data-testid="UserDescription">Independent fashion coverage</div>
  <button data-testid="2-follow">Follow</button><a href="/target/verified_followers">2.5K Followers</a></main>
  <article data-testid="tweet"><a href="/target/status/100"><time datetime="${recentIso}">Now</time></a><div data-testid="tweetText">Newest</div><button data-testid="reply">60</button></article>
  <article data-testid="tweet"><a href="/other/status/999"><time datetime="${recentIso}">Now</time></a><div data-testid="tweetText">Other author</div></article>
  <article data-testid="tweet"><span data-testid="socialContext">Pinned</span><a href="/target/status/50"><time>Old</time></a></article>
  <article data-testid="tweet"><a href="/target/status/99"><time datetime="${recentIso}">2h</time></a><div data-testid="tweetText">Earlier</div></article>`;

async function launch() {
  return chromium.launch({ headless: true, executablePath: existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
}

test('browser discovery reads identity, followers and reply counts from pages without local X API', options, async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    const urls: string[] = [];
    await page.route('https://x.com/**', route => {
      const url = new URL(route.request().url());
      urls.push(url.href);
      const query = url.searchParams.get('q');
      const body = url.pathname === '/search'
        ? `<a data-testid="AppTabBar_Profile_Link" href="/owner">Owner</a><main data-testid="primaryColumn">
           ${query === 'fashion'
             ? `<article data-testid="tweet"><a href="/agency/status/11"><time>1d</time></a><a href="/bioMention">@bioMention</a><button data-testid="reply">45</button></article>
                <article data-testid="tweet"><a href="/target/status/22"><time>1h</time></a><button data-testid="reply">35</button></article>`
             : '<h2>No results for this term</h2>'}</main>`
        : url.pathname === '/agency'
          ? profile.replaceAll('target', 'agency').replace('2-follow', '3-follow').replaceAll(recentIso, '2020-01-01T00:00:00.000Z')
          : profile;
      return route.fulfill({ contentType: 'text/html', body });
    });
    assert.deepEqual(await readBrowserProfile(page, 'owner', 'target'), { id: '2', username: 'target', followers: 2500 });
    assert.deepEqual((await readBrowserPosts(page, 'target')).map(post => post.id), ['100', '99']);
    const reserved: string[] = [];
    const result = await discoverBrowserFashionTarget(page, 'owner', { accountId: '1', queries: ['fashion campaigns', 'fashion'], minFollowers: 1000, minReplies: 50, requiredPosts: 1, maxCandidates: 10,
      isAvailable: candidate => candidate.id !== '1', reserve: candidate => { reserved.push(candidate.id); return true; } });
    assert.equal(result, 'target');
    assert.deepEqual(reserved, ['2']);
    const searches = urls.filter(url => url.includes('/search?')).map(url => new URL(url).searchParams.get('q'));
    assert.deepEqual(searches, ['fashion campaigns', 'fashion']);
    assert.ok(urls.includes('https://x.com/agency'));
    assert.ok(!urls.includes('https://x.com/bioMention'));
    assert.ok(urls.every(url => !url.includes('/api/')));
  } finally { await browser.close(); }
});

test('browser mirror uses its own composer and preserves unconfirmed submissions without clicking again', options, async t => {
  const browser = await launch();
  const root = mkdtempSync(join(tmpdir(), 'browser-mirror-'));
  let client: Awaited<ReturnType<typeof createBrowserMirrorClient>> | undefined;
  try {
    const context = await browser.newContext();
    const main = await context.newPage(), chat = await context.newPage(), notifications = await context.newPage();
    await chat.goto('about:blank');
    await notifications.goto('about:blank');
    const submissions: string[] = [];
    let closeCalls = 0;
    t.mock.method(context.request, 'get', async url => {
      assert.equal(url, 'https://pbs.twimg.com/media/test.png');
      return { ok: () => true, headers: () => ({ 'content-type': 'image/png' }), body: async () => Buffer.from([137, 80, 78, 71]) };
    });
    await context.route('https://x.com/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/CreateTweet')) {
        submissions.push(route.request().postData() ?? '');
        if (submissions.length === 2) return route.fulfill({ status: 429, json: { errors: ['rate limited'] } });
        return route.fulfill({ json: submissions.length < 4 ? { data: { create_tweet: { tweet_results: { result: { rest_id: '200' } } } } } : { errors: ['unconfirmed'] } });
      }
      return route.fulfill({ contentType: 'text/html', body: path === '/compose/post' ? `
        <a data-testid="AppTabBar_Profile_Link" href="/owner">Owner</a>
        <main data-testid="primaryColumn"><div data-testid="tweetTextarea_0" contenteditable>Background draft</div>
        <input type="file" data-testid="fileInput"><button data-testid="tweetButton">Background Post</button></main>
        <div role="dialog"><div data-testid="tweetTextarea_0" contenteditable></div>
        <input type="file" data-testid="fileInput"><button data-testid="tweetButton">Post</button></div>
        <script>
          const dialog = document.querySelector('[role=dialog]');
          dialog.querySelector('button').onclick=()=>fetch('/i/api/graphql/test/CreateTweet',{
            method:'POST',body:JSON.stringify({text: dialog.querySelector('[contenteditable]').innerText, files: dialog.querySelector('input').files.length})
          });
        </script>` : profile });
    });
    client = await createBrowserMirrorClient('1', { root, openTask: async () => ({ page: main, username: 'owner', close: async () => { closeCalls++; } }) });
    assert.equal(await client.lookup('target'), '2');
    const timeline = await client.fetchTimeline('2', '99');
    assert.deepEqual(timeline.tweets.map(post => post.id), ['100']);
    assert.equal(timeline.newestId, '100');
    assert.deepEqual(await withChatPageLock('1', () => client!.postTweet('Hello 世界', ['https://pbs.twimg.com/media/test.png']), root), { id: '200' });
    await assert.rejects(client.postTweet('Retry after 429', []), { status: 429 });
    assert.deepEqual(await client.postTweet('Retry after 429', []), { id: '200' });
    await assert.rejects(client.postTweet('Check me', []), /未确认/);
    await assert.rejects(client.postTweet('Check me', []), /待核实/);
    assert.deepEqual(submissions.map(body => JSON.parse(body)), [
      { text: 'Hello 世界', files: 1 }, { text: 'Retry after 429', files: 0 }, { text: 'Retry after 429', files: 0 }, { text: 'Check me', files: 0 },
    ]);
    assert.equal(await main.getByTestId('primaryColumn').getByTestId('tweetTextarea_0').innerText(), 'Background draft');
    assert.equal(chat.url(), 'about:blank');
    assert.equal(notifications.url(), 'about:blank');
    await client.close(); client = undefined;
    assert.equal(closeCalls, 1);
  } finally { await client?.close(); await browser.close(); rmSync(root, { recursive: true, force: true }); }
});
