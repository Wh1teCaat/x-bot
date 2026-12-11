/** 读取博主帖子并控制 CommentCrate 扫描和导出回复。 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { actionDelay, pageAction } from '../browser/action-delay.ts';
import { usesPageDownloads } from '../browser/browser-connection.ts';
import { saveBitBrowserCsv } from '../browser/bitbrowser-download.ts';
import { bindTaskPage, getTaskPage } from '../browser/task-pages.ts';
import { waitForXPageContent } from '../browser/x-page-logo.ts';
import { bitBrowserHeadless } from '../browser/bitbrowser-client.ts';
import { ensureCommentCratePermission } from '../browser/commentcrate-permission.ts';

// 此对象只在浏览器扩展的页面执行上下文中存在，不在 Node 进程中使用。
declare const chrome: any;

const TAB_MARKER = 'x-bot-reply-collector';

/** Main work always uses its explicitly bound page. */
export async function getCollectorPage(context, boundPage?) {
  if (boundPage) {
    return bindTaskPage(context, boundPage, 'main');
  }
  const page = await getTaskPage(context, 'main');
  if (page.url() === 'about:blank') await pageAction(() => page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 30000 }), page);
  return page;
}

/** 解析页面显示的回复数量及常见单位。 */
export function parseReplyCount(text) {
  if (!text || !text.trim()) return 0;
  const normalized = text.trim().replace(/,/g, '');
  const match = normalized.match(/^(\d+(?:\.\d+)?)\s*([KMB万千]?)\s*(?:repl(?:y|ies)|回复|則回覆|回覆)?$/i);
  if (!match) return null;
  const factor = { k: 1e3, m: 1e6, b: 1e9, '万': 1e4, '千': 1e3 }[match[2].toLowerCase()] || 1;
  return Math.round(Number(match[1]) * factor);
}

/** 从可识别回复数的帖子中选出回复最多的一条。 */
export function bestPost(posts) {
  return posts.filter(p => Number.isFinite(p.replies)).reduce((best, post) => !best || post.replies > best.replies ? post : best, null);
}

/** 滚动收集当前时间线中最多十条可识别帖子；给定作者时只保留该作者的帖子。 */
async function collectPosts(page, guard, limit = 10, author?: string) {
  const posts = new Map();
  let unchanged = 0;
  for (let i = 0; i < 20 && posts.size < limit && unchanged < 4; i++) {
    await guard();
    const articles = await page.getByTestId('tweet').evaluateAll((items: Element[]) => items.flatMap(article => {
      // The timestamp link identifies the outer post, unlike embedded quoted posts.
      const href = article.querySelector('a:has(time)')?.getAttribute('href');
      const reply = article.querySelector<HTMLElement>('[data-testid="reply"]');
      return href && reply ? [{ href, visible: reply.innerText, label: reply.getAttribute('aria-label') }] : [];
    }));
    const before = posts.size;
    for (const { href, visible, label } of articles) {
      if (posts.size >= limit) break;
      if (!/^\/[^/]+\/status\/\d+$/.test(href) || posts.has(href)) continue;
      if (author && !href.toLowerCase().startsWith(`/${author.toLowerCase()}/status/`)) continue;
      const count = parseReplyCount(visible) ?? parseReplyCount(label);
      posts.set(href, { url: `https://x.com${href}`, replies: count });
    }
    unchanged = posts.size === before ? unchanged + 1 : 0;
    if (posts.size < limit) {
      await actionDelay(page);
      await guard();
      // 同一窗口的通知和聊天页可能成为活动标签，后台页的鼠标滚轮会卡住。
      await page.evaluate(() => window.scrollBy({ top: 1300, behavior: 'instant' }));
      await page.waitForTimeout(1800);
    }
  }
  return [...posts.values()];
}

/** 打开指定博主的公开主页，收集其本人帖子和回复数。 */
export async function findBloggerPosts(page, blogger, guard = () => {}) {
  if (!/^[A-Za-z0-9_]{1,15}$/.test(blogger)) throw new Error('博主用户名无效');
  await actionDelay(page);
  await guard();
  await page.goto(`https://x.com/${blogger}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.evaluate(key => sessionStorage.setItem(key, '1'), TAB_MARKER);
  await waitForXPageContent(page, page.getByTestId('tweet').locator('a:has(time)').first(), 30000, 'attached');
  return collectPosts(page, guard, 10, blogger);
}

const EXTENSION_ID = 'haaahmifcccbgagmopbhbkgabgblmcbl';

// CommentCrate's panel is a closed shadow root. CDP resolves it without changing
// the extension or injecting code into the X page.
/** 通过 CDP 穿透扩展面板并执行指定控件操作。 */
export async function panelAction(session, action) {
  const doc = await session.send('DOM.getDocument', { depth: -1, pierce: true });
  const { nodeId } = await session.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#commentcrate-panel-host' });
  if (!nodeId) throw new Error('CommentCrate 面板尚未加载。');
  const { node } = await session.send('DOM.describeNode', { nodeId, depth: 1, pierce: true });
  const shadow = node.shadowRoots?.[0];
  if (!shadow) throw new Error('无法读取 CommentCrate 面板。');
  const { object } = await session.send('DOM.resolveNode', { nodeId: shadow.nodeId });
  try {
    const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
      objectId: object.objectId, returnByValue: true,
      functionDeclaration: `function(action) {
        const selectors = { open: '.pillopen', scan: 'button[aria-label="Scan comments"]', download: '.dlbtn', csv: '[data-format="csv"]' };
        const visible = e => !!e && !e.hidden && !e.disabled && !!e.getClientRects().length;
        const scan = this.querySelector(selectors.scan);
        const intro = this.querySelector('.intro button.go');
        // 首次安装的引导页面会遮住普通按钮，其 Scan 按钮执行同一个扫描动作。
        if (action === 'open' && (visible(scan) || visible(intro))) return true;
        const element = action === 'scan' && !visible(scan) && visible(intro) ? intro : this.querySelector(selectors[action]);
        if (!element || element.hidden || element.disabled || !element.getClientRects().length) return false;
        element.click(); return true;
      }`, arguments: [{ value: action }],
    });
    if (exceptionDetails || !result.value) throw new Error(`CommentCrate ${action} 控件不可用。`);
  } finally { await session.send('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {}); }
}

class EmptyReplyScanError extends Error {}

/** 只在目标扫描已结束且结果为零时重新加载一次。 */
export async function scanAndExport(page, post, outputDir = '.data/reply-exports', guard = () => {}) {
  try {
    return await scanAndExportOnce(page, post, outputDir, guard);
  } catch (error) {
    if (!(error instanceof EmptyReplyScanError)) throw error;
    await guard();
    console.warn(`${error.message}；重新加载原帖后重试一次。`);
    return scanAndExportOnce(page, post, outputDir, guard);
  }
}

/** 启动 CommentCrate 扫描并将结果下载到本地 CSV。 */
async function scanAndExportOnce(page, post, outputDir, guard) {
  const context = page.context();
  let helper, session;
  await actionDelay(page);
  await guard();
  await page.goto(post.url, { waitUntil: 'domcontentloaded' });
  await guard();
  await waitForXPageContent(page, page.locator('[data-testid="primaryColumn"]').first(), 15000);
  await pageAction(() => page.bringToFront(), page);
  const postText = await page.locator('[data-testid="tweetText"]').first().innerText({ timeout: 5000 }).catch(() => '');
  // 帖子上的回复计数用于说明扩展实际扫到多少（X 的计数包含页面上未展开/被折叠的回复）。
  const replyLabel = await page.locator('[data-testid="reply"]').first().getAttribute('aria-label', { timeout: 3000 }).catch(() => null);
  const displayedReplies = Number(String(replyLabel || '').replace(/,/g, '').match(/\d+/)?.[0]) || undefined;
  const expectedPostId = new URL(post.url).pathname.split('/').pop();
  try {
    await guard();
    helper = await pageAction(() => context.newPage());
    await pageAction(() => helper.goto(`chrome-extension://${EXTENSION_ID}/popup/popup.html`), helper);
    await ensureCommentCratePermission(helper, { headless: bitBrowserHeadless() });
    await pageAction(() => page.bringToFront(), page);
    // The extension itself injects its normal scripts only with previously granted site access.
    await actionDelay(helper);
    const tabId = await helper.evaluate(async expectedId => {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const matches = tabs.filter(tab => {
        const url = tab.url ? new URL(tab.url) : null;
        return url?.origin === 'https://x.com' && /^\/(?:[\w]+|i\/web)\/status\/\d+\/?$/.test(url.pathname) &&
          url.pathname.split('/').filter(Boolean).at(-1) === expectedId;
      });
      if (matches.length !== 1 || !matches[0].id) throw new Error('无法唯一确认待导出的帖子标签页');
      const [tab] = matches;
      const platform = globalThis.CommentCrate.platformsMeta.PLATFORMS.find(p => p.id === 'x');
      const perms = globalThis.CommentCrate.permissions.create(chrome);
      try { await chrome.tabs.sendMessage(tab.id, { type: 'cc:status' }); }
      catch { await perms.inject(tab.id, platform); }
      return tab.id;
    }, expectedPostId);
    const status = () => helper.evaluate(id => chrome.tabs.sendMessage(id, { type: 'cc:status' }), tabId);
    session = await context.newCDPSession(page);
    for (let attempt = 0; attempt < 2; attempt++) {
      await guard();
      if (attempt) {
        await actionDelay(page);
        await guard();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(3000);
        await actionDelay(helper);
        await helper.evaluate(async id => {
          const platform = globalThis.CommentCrate.platformsMeta.PLATFORMS.find(p => p.id === 'x');
          try { await chrome.tabs.sendMessage(id, { type: 'cc:status' }); }
          catch { await globalThis.CommentCrate.permissions.create(chrome).inject(id, platform); }
        }, tabId);
      }
      await page.waitForTimeout(1000);
      await actionDelay(page);
      await panelAction(session, 'open');
      await page.waitForTimeout(500);
      let current = await status();
      const activeForPost = s => ['running', 'waiting_visible', 'done'].includes(s?.state) && s?.target?.code === expectedPostId;
      if (['running', 'waiting_visible', 'done'].includes(current?.state) && !activeForPost(current)) throw new Error('插件中已有其他帖子任务，未重复启动扫描');
      if (activeForPost(current)) break;
      try {
        await actionDelay(page);
        await guard();
        await panelAction(session, 'scan');
      } catch (error) {
        current = await status();
        if (activeForPost(current)) break;
        throw error;
      }
      for (let i = 0; i < 15; i++) {
        await guard();
        await page.waitForTimeout(1000);
        current = await status();
        if (current.state !== 'idle') break;
      }
      if (['running', 'waiting_visible', 'done'].includes(current?.state) && !activeForPost(current)) throw new Error('插件任务与目标帖子不一致');
      if (current?.state !== 'idle') break;
      if (!attempt) console.log('扫描没有反应，刷新页面后重试一次。');
      else throw new Error('两次点击 Scan 后扫描都没有启动。');
    }
    let current;
    let lastCount = -1, quietSince = Date.now();
    for (let i = 0; i < 600; i++) {
      await guard();
      current = await status();
      if (current.state === 'done' || current.state === 'error') break;
      if (current.state === 'waiting_visible') {
        await page.bringToFront();
        quietSince = Date.now();
        await page.waitForTimeout(1000);
        continue;
      }
      const count = Number(current.count) || 0;
      if (count > lastCount) { lastCount = count; quietSince = Date.now(); }
      else if (lastCount > 0 && Date.now() - quietSince >= 5000) {
        // 帖子回复按用户要求：超过 5 秒没有新增评论就停止，保留已抓到的结果。
        console.log('超过 5 秒没有新增评论，停止扫描并下载已有结果。');
        await pageAction(() => helper.evaluate(id => chrome.tabs.sendMessage(id, { type: 'cc:stop' }), tabId), helper).catch(() => {});
        for (let j = 0; j < 20; j++) {
          await page.waitForTimeout(500);
          current = await status();
          if (current.state === 'done' || current.state === 'error') break;
        }
        break;
      }
      await page.waitForTimeout(1000);
    }
    if (current?.state !== 'done') throw new Error(`扫描未完成：${current?.error || current?.state || '状态不可用'}；请检查页面。`);
    if (current.target?.code !== expectedPostId) throw new Error('结束的扫描与目标帖子不一致');
    if (!current.count) {
      const reason = /^[a-z0-9_]{1,60}$/i.test(current.stoppedWhy) ? current.stoppedWhy : '未知';
      throw new EmptyReplyScanError(`CommentCrate 扫描完成但未捕获回复（帖子 ${expectedPostId}，显示回复数 ${displayedReplies ?? post.replies ?? '未知'}，停止原因 ${reason}）`);
    }
    // 扫描刚结束时面板偶尔还没渲染出下载按钮，短重试几次再判定失败。
    for (let attempt = 0; ; attempt++) {
      try {
        await pageAction(() => panelAction(session, 'download'), page);
        break;
      } catch (error) {
        if (attempt >= 9) throw error;
        await page.waitForTimeout(500);
        await pageAction(() => panelAction(session, 'open'), page).catch(() => {});
      }
    }
    await mkdir(outputDir, { recursive: true });
    const id = new URL(post.url).pathname.split('/').pop();
    const destination = path.join(outputDir, `${id}-${Date.now()}.csv`);
    const trigger = async () => {
      await actionDelay(page);
      await guard();
      await panelAction(session, 'csv');
    };
    if (usesPageDownloads(context.browser())) await saveBitBrowserCsv(page, destination, trigger);
    else {
      const [file] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), trigger()]);
      const failure = await file.failure();
      if (failure) throw new Error(`下载失败：${failure}`);
      await file.saveAs(destination);
    }
    return { destination, count: current.count, stoppedWhy: current.stoppedWhy, expectedCount: displayedReplies, plan: current.plan || null, text: postText.trim().slice(0, 2000) };
  } finally {
    await session?.detach().catch(() => {});
    if (helper) await pageAction(() => helper.close()).catch(() => {});
  }
}
