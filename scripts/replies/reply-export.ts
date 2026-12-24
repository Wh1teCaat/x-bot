/** 读取博主帖子并控制 CommentCrate 扫描和导出回复。 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { actionDelay, pageAction } from '../browser/action-delay.ts';
import { usesPageDownloads } from '../browser/browser-connection.ts';
import { saveBitBrowserCsv } from '../browser/bitbrowser-download.ts';
import { bindTaskPage, getTaskPage } from '../browser/task-pages.ts';
import { gotoXPage, waitForXPageContent } from '../browser/x-page-logo.ts';
import { bitBrowserHeadless } from '../browser/bitbrowser-client.ts';
import { ensureCommentCratePermission } from '../browser/commentcrate-permission.ts';
import { BrowserInteractionUncertainError, clickBrowserPoint, sampleClickPoints, scrollBrowserPage } from '../browser/browser-interaction.ts';
import type { CDPSession, Page } from 'playwright';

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
    const extract = (items: Element[]) => items.flatMap(article => {
      // The timestamp link identifies the outer post, unlike embedded quoted posts.
      const href = article.querySelector('a:has(time)')?.getAttribute('href')
        ?? article.querySelector('a[href*="/status/"]')?.getAttribute('href');
      const reply = (article.querySelector<HTMLElement>('[data-testid="reply"]')
        ?? article.querySelector<HTMLElement>('button[aria-label*="Repl" i], button[aria-label*="回复"], button[aria-label*="回覆"], button[aria-label*="返信"]'));
      return href && reply ? [{ href, visible: reply.innerText, label: reply.getAttribute('aria-label') }] : [];
    });
    let articles = await page.getByTestId('tweet').evaluateAll(extract);
    if (!articles.length && typeof page.locator('article').evaluateAll === 'function') {
      articles = await page.locator('article').evaluateAll(extract);
    }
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
      await scrollBrowserPage(page, 1300, { guard });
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
  await gotoXPage(page, `https://x.com/${blogger}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.evaluate(key => sessionStorage.setItem(key, '1'), TAB_MARKER);
  await waitForXPageContent(page, page.locator('[data-testid="tweet"] a:has(time), article a[href*="/status/"]').first(), 30000, 'attached');
  return collectPosts(page, guard, 10, blogger);
}

const EXTENSION_ID = 'haaahmifcccbgagmopbhbkgabgblmcbl';

// CommentCrate's panel is a closed shadow root. CDP resolves it without changing
// the extension or injecting code into the X page.
/** CDP 只读取扩展控件的位置；点击仍由当前标签页的指针派发。 */
export async function panelAction(page: Page, session: CDPSession, action: 'open' | 'scan' | 'download' | 'csv', guard = () => {}) {
  const doc = await session.send('DOM.getDocument', { depth: -1, pierce: true });
  const { nodeId } = await session.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#commentcrate-panel-host' });
  if (!nodeId) throw new Error('CommentCrate 面板尚未加载。');
  const { node } = await session.send('DOM.describeNode', { nodeId, depth: 1, pierce: true });
  const shadow = node.shadowRoots?.[0];
  if (!shadow) throw new Error('无法读取 CommentCrate 面板。');
  const { object } = await session.send('DOM.resolveNode', { nodeId: shadow.nodeId });
  try {
    const samples = sampleClickPoints();
    await clickBrowserPoint(page, async previous => {
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        objectId: object.objectId, returnByValue: true,
        functionDeclaration: `function(action, samples, previous) {
          const selectors = { open: '.pillopen', download: '.dlbtn', csv: '[data-format="csv"]' };
          const visible = e => !!e && !e.hidden && !e.disabled && e.getAttribute('aria-disabled') !== 'true' &&
            getComputedStyle(e).visibility === 'visible' && !!e.getClientRects().length;
          const scan = this.querySelector('button.scanbtn') ?? this.querySelector('button[aria-label="Scan comments"]');
          const intro = this.querySelector('.intro button.go');
          if (action === 'open' && (visible(scan) || visible(intro))) return { alreadyOpen: true };
          const element = action === 'scan' ? (visible(scan) ? scan : intro) : this.querySelector(selectors[action]);
          if (document.hidden || !visible(element)) return null;
          if (!previous) element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
          const rect = element.getBoundingClientRect();
          const viewport = { width: window.innerWidth, height: window.innerHeight };
          const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
          const right = Math.min(viewport.width - 1, rect.right), bottom = Math.min(viewport.height - 1, rect.bottom);
          if (left >= right || top >= bottom) return null;
          const candidates = previous ? [previous] : samples.map(p => ({ x: left + (right - left) * p.x, y: top + (bottom - top) * p.y }));
          const point = candidates.find(({ x, y }) => x >= left && x <= right && y >= top && y <= bottom &&
            document.elementFromPoint(x, y) === this.host && element.contains(this.elementFromPoint(x, y)));
          return point ? { point, viewport } : null;
        }`, arguments: [{ value: action }, { value: samples }, { value: previous ?? null }],
      });
      if (exceptionDetails || !result.value) throw new Error(`CommentCrate ${action} 控件不可用。`);
      if (result.value.alreadyOpen) return null;
      return result.value;
    }, { guard });
  } finally { await session.send('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {}); }
}

export class EmptyReplyScanError extends Error {
  readonly code = 'empty_reply_scan';
  readonly startedAt?: unknown;
  constructor(message: string, startedAt?: unknown) {
    super(message);
    this.name = 'EmptyReplyScanError';
    this.startedAt = startedAt;
  }
}

/** 只在目标扫描已结束且结果为零时重新加载一次，并强制确认启动了新扫描。 */
export async function scanAndExport(page, post, outputDir = '.data/reply-exports', guard = () => {}) {
  try {
    return await scanAndExportOnce(page, post, outputDir, guard);
  } catch (error) {
    if (!(error instanceof EmptyReplyScanError)) throw error;
    await guard();
    console.warn(`${error.message}；重新加载原帖后重试一次。`);
    return scanAndExportOnce(page, post, outputDir, guard, {
      forceNewScan: true,
      previousStartedAt: error.startedAt,
    });
  }
}

function csvCell(value: unknown): string {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 生成与 CommentCrate 兼容的回复 CSV（含 partitionReplyCandidates 必需的四列）。 */
export function formatRepliesCsv(rows: Array<{ id: string; text: string; profileUrl: string; postUrl: string }>): string {
  const header = 'id,text,profileUrl,postUrl';
  const body = rows.map(row => [row.id, row.text, row.profileUrl, row.postUrl].map(csvCell).join(','));
  return [header, ...body].join('\n') + '\n';
}

/** X 新版无 data-testid 前端下，直接从页面 <article> 滚动采集回复并写入同格式 CSV。 */
export async function exportRepliesFromDom(
  page: Page,
  post: { url: string; replies?: number | null },
  outputDir: string,
  guard: () => unknown,
  meta: { expectedPostId: string; postText: string; displayedReplies?: number; maxReplies?: number },
) {
  const { expectedPostId, postText, displayedReplies, maxReplies = 200 } = meta;
  const replies = new Map<string, { id: string; text: string; profileUrl: string; postUrl: string }>();
  let unchanged = 0;
  let quietSince = Date.now();
  let stoppedWhy = 'dom_end_of_list';

  for (let step = 0; step < 40 && replies.size < maxReplies; step++) {
    await guard();
    const batch = await page.locator('article').evaluateAll((articles, mainPostId) => articles.flatMap(article => {
      const links = Array.from(article.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"]'));
      let username: string | undefined;
      let id: string | undefined;
      for (const link of links) {
        const match = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,19})(?:\/|$)/.exec(link.getAttribute('href') || '');
        if (match) { username = match[1]; id = match[2]; break; }
      }
      if (!username || !id || id === mainPostId) return [];
      const tweetTextEl = article.querySelector<HTMLElement>('[data-testid="tweetText"]');
      let text = tweetTextEl?.innerText?.trim() ?? '';
      if (!text) {
        const lines = ((article as HTMLElement).innerText || '').split('\n').map(l => l.trim()).filter(Boolean);
        const handleIdx = lines.findIndex(l => l.toLowerCase() === `@${username!.toLowerCase()}`);
        let bodyLines = handleIdx >= 0 ? lines.slice(handleIdx + 1) : lines;
        // 去掉紧跟在 @handle 后的日期行（如 "Dec 8" / "2h" / "12月8日"）
        if (bodyLines.length && /^(?:\d+[smhdw]|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}(?:,\s*\d{4})?|\d{1,2}月\d{1,2}日)$/i.test(bodyLines[0])) {
          bodyLines = bodyLines.slice(1);
        }
        // 去掉末尾纯互动计数行（回复/转推/点赞数字或 GIF/ALT 标签）
        while (bodyLines.length && /^(?:\d+(?:\.\d+)?[KMB万千]?|GIF|ALT|Show more|Show original|Translated from .+)$/i.test(bodyLines[bodyLines.length - 1])) {
          bodyLines.pop();
        }
        text = bodyLines.join(' ').trim();
      }
      return [{ id, username, text }];
    }), expectedPostId);

    const before = replies.size;
    for (const item of batch) {
      if (replies.size >= maxReplies) break;
      if (replies.has(item.id)) continue;
      replies.set(item.id, {
        id: item.id,
        text: item.text,
        profileUrl: `https://x.com/${item.username}`,
        postUrl: post.url,
      });
    }
    if (replies.size > before) {
      unchanged = 0;
      quietSince = Date.now();
    } else {
      unchanged++;
    }
    if (replies.size >= maxReplies) {
      stoppedWhy = 'cap';
      break;
    }
    if (unchanged >= 4 || (replies.size > 0 && Date.now() - quietSince >= 5000)) {
      stoppedWhy = unchanged >= 4 ? 'dom_end_of_list' : 'dom_quiet_timeout';
      break;
    }
    const moreButton = page.locator('main button, main [role="button"]').filter({
      hasText: /^(?:Show more replies|Show additional replies|Show probable spam|显示更多回复|顯示更多回覆|さらに返信を表示)$/i,
    }).first();
    if (await moreButton.isVisible().catch(() => false)) {
      await moreButton.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(1000);
    }
    await scrollBrowserPage(page, 1100, { guard: () => { void guard(); } });
    await page.waitForTimeout(1200);
  }

  if (!replies.size) {
    throw new EmptyReplyScanError(`DOM 滚动采集完成但未捕获回复（帖子 ${expectedPostId}，显示回复数 ${displayedReplies ?? post.replies ?? '未知'}，停止原因 ${stoppedWhy}）`);
  }
  await mkdir(outputDir, { recursive: true });
  const destination = path.join(outputDir, `${expectedPostId}-${Date.now()}.csv`);
  await writeFile(destination, formatRepliesCsv([...replies.values()]), 'utf8');
  return {
    destination,
    count: replies.size,
    stoppedWhy,
    expectedCount: displayedReplies,
    plan: 'dom-fallback',
    text: postText.trim().slice(0, 2000),
  };
}

/** 启动 CommentCrate 扫描并将结果下载到本地 CSV；X 新版前端自动回退到 DOM 滚动采集。 */
async function scanAndExportOnce(
  page,
  post,
  outputDir,
  guard,
  options: { forceNewScan?: boolean; previousStartedAt?: unknown } = {},
) {
  const { forceNewScan = false, previousStartedAt } = options;
  const context = page.context();
  let helper, session;
  const expectedPostId = new URL(post.url).pathname.split('/').pop();
  const ensureTargetPostLoaded = async () => {
    await waitForXPageContent(page, page.locator('[data-testid="primaryColumn"], main, article').first(), 15000);
    if (typeof page.url === 'function') {
      const currentUrl = page.url();
      if (currentUrl && currentUrl !== 'about:blank') {
        const pathname = new URL(currentUrl).pathname.replace(/\/$/, '');
        if (!pathname.endsWith(`/status/${expectedPostId}`)) {
          throw new Error(`目标帖子页面未加载完成（当前地址 ${currentUrl}，期望帖子 ${expectedPostId}）`);
        }
      }
    }
  };
  await actionDelay(page);
  await guard();
  await gotoXPage(page, post.url, { waitUntil: 'domcontentloaded' });
  await guard();
  await ensureTargetPostLoaded();
  await pageAction(() => page.bringToFront(), page);
  const postText = await page.locator('[data-testid="tweetText"], article').first().innerText({ timeout: 5000 }).catch(() => '');
  // 帖子上的回复计数用于说明扩展实际扫到多少（X 的计数包含页面上未展开/被折叠的回复）。
  const replyLabel = await page.locator('[data-testid="reply"], article button[aria-label*="Repl" i], article button[aria-label*="回复"], article button[aria-label*="回覆"], article button[aria-label*="返信"]').first().getAttribute('aria-label', { timeout: 3000 }).catch(() => null);
  const displayedReplies = Number(String(replyLabel || '').replace(/,/g, '').match(/\d+/)?.[0]) || undefined;
  const isNewXFrontend = typeof page.evaluate === 'function'
    ? await page.evaluate(() =>
        document.querySelectorAll('article[data-testid="tweet"]').length === 0 &&
        document.querySelectorAll('article').length > 0,
      ).catch(() => false)
    : false;
  if (isNewXFrontend) {
    console.log(`检测到 X 新版无 data-testid 前端，改用 DOM 滚动采集帖子 ${expectedPostId} 的回复。`);
    return exportRepliesFromDom(page, post, outputDir, guard, { expectedPostId, postText, displayedReplies });
  }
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
        await guard();
        await ensureTargetPostLoaded();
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
      await panelAction(page, session, 'open', guard);
      await page.waitForTimeout(500);
      let current = await status();
      const isTargetPost = s => s?.target?.code === expectedPostId;
      const isRunningForPost = s => ['running', 'waiting_visible'].includes(s?.state) && isTargetPost(s);
      const isDoneForPost = s => s?.state === 'done' && isTargetPost(s);
      const isOtherPostTask = s => ['running', 'waiting_visible', 'done'].includes(s?.state) && !isTargetPost(s);
      if (isOtherPostTask(current)) throw new Error('插件中已有其他帖子任务，未重复启动扫描');
      // 仅首次且已有非空结果时直接复用 done；重试或旧的空 done 必须重新点击 Scan 并确认新扫描启动。
      if (isRunningForPost(current) || (!forceNewScan && isDoneForPost(current) && Number(current?.count) > 0)) break;

      const baselineState = current?.state;
      const baselineStartedAt = current?.startedAt;
      const staleStartedAt = previousStartedAt ?? (isDoneForPost(current) ? baselineStartedAt : undefined);
      let sawTransition = false;
      const isConfirmedNewScan = s => {
        if (!s || !isTargetPost(s)) return false;
        if (s.state === 'running' || s.state === 'waiting_visible') return true;
        if (s.state === 'done') {
          if (staleStartedAt !== undefined && s.startedAt !== undefined && s.startedAt !== staleStartedAt) return true;
          if (baselineStartedAt !== undefined && s.startedAt !== undefined && s.startedAt !== baselineStartedAt) return true;
          if (sawTransition || baselineState === 'idle') return true;
        }
        return false;
      };

      try {
        await actionDelay(page);
        await guard();
        await panelAction(page, session, 'scan', guard);
      } catch (error) {
        current = await status();
        if (isOtherPostTask(current)) throw new Error('插件任务与目标帖子不一致');
        if (isConfirmedNewScan(current)) break;
        throw error;
      }
      let startedNewScan = false;
      for (let i = 0; i < 15; i++) {
        await guard();
        await page.waitForTimeout(1000);
        current = await status();
        if (isOtherPostTask(current)) throw new Error('插件任务与目标帖子不一致');
        if (baselineState === 'done' && current?.state === 'idle') sawTransition = true;
        if (isConfirmedNewScan(current)) {
          startedNewScan = true;
          break;
        }
      }
      if (startedNewScan) {
        if (forceNewScan || baselineState === 'done') {
          console.log(`CommentCrate 已确认启动帖子 ${expectedPostId} 的新扫描（状态 ${current.state}${current.startedAt !== undefined ? `，startedAt=${current.startedAt}` : ''}）。`);
        }
        break;
      }
      if (!attempt) console.log('扫描没有反应，刷新页面后重试一次。');
      else throw new Error(forceNewScan ? '重试点击 Scan 后未确认启动新扫描。' : '两次点击 Scan 后扫描都没有启动。');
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
      throw new EmptyReplyScanError(`CommentCrate 扫描完成但未捕获回复（帖子 ${expectedPostId}，显示回复数 ${displayedReplies ?? post.replies ?? '未知'}，停止原因 ${reason}）`, current.startedAt);
    }
    // 扫描刚结束时面板偶尔还没渲染出下载按钮，短重试几次再判定失败。
    for (let attempt = 0; ; attempt++) {
      try {
        await pageAction(() => panelAction(page, session, 'download', guard), page);
        break;
      } catch (error) {
        if (error instanceof BrowserInteractionUncertainError || attempt >= 9) throw error;
        await page.waitForTimeout(500);
        await pageAction(() => panelAction(page, session, 'open', guard), page).catch(error => {
          if (error instanceof BrowserInteractionUncertainError) throw error;
        });
      }
    }
    await mkdir(outputDir, { recursive: true });
    const id = new URL(post.url).pathname.split('/').pop();
    const destination = path.join(outputDir, `${id}-${Date.now()}.csv`);
    const trigger = async () => {
      await actionDelay(page);
      await guard();
      await panelAction(page, session, 'csv', guard);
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
