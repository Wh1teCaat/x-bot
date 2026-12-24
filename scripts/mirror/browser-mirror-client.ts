import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { openBrowserAccountTask, assertBrowserOwner } from '../browser/browser-account-task.ts';
import { readBrowserProfile, readBrowserPosts } from '../browser/browser-profile.ts';
import { waitForAccountAction } from '../follow/account-outbox-lock.ts';
import { withExporterLock } from '../browser/exporter-lock.ts';
import { resolve } from 'node:path';
import { clickBrowserElement, scrollBrowserPage, typeBrowserText } from '../browser/browser-interaction.ts';

export async function createBrowserMirrorClient(accountId: string, { openTask = openBrowserAccountTask, root = '.data' } = {}) {
  const task = await openTask(accountId);
  const { page, username } = task;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(`${root}/browser-post-outbox.sqlite`);
    db.exec(`PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS posts (
      account TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(account,fingerprint));`);
  } catch (error) { db?.close(); await task.close(); throw error; }
  let target: { id: string; username: string } | undefined;
  return {
    async close() { try { db.close(); } finally { await task.close(); } },
    async lookup(handle: string) {
      target = await readBrowserProfile(page, username, handle);
      return target.id;
    },
    async fetchTimeline(targetId: string, sinceId?: string) {
      if (!target || target.id !== targetId) throw new Error('镜像目标身份不一致');
      const profile = await readBrowserProfile(page, username, target.username);
      if (profile.id !== targetId) throw new Error('镜像目标数字 ID 已变化');
      await page.getByTestId('tweet').first().waitFor({ state: 'visible', timeout: 15_000 });
      const found = new Map<string, Awaited<ReturnType<typeof readBrowserPosts>>[number]>();
      let reached = !sinceId;
      for (let scroll = 0; scroll < 20; scroll++) {
        for (const post of await readBrowserPosts(page, target.username)) found.set(post.id, post);
        if (sinceId && [...found.keys()].some(id => BigInt(id) <= BigInt(sinceId))) reached = true;
        if ((sinceId && reached) || (!sinceId && found.size >= 3)) break;
        await scrollBrowserPage(page, 1000);
        await page.waitForTimeout(1200);
      }
      if (!reached) throw new Error('浏览器尚未读取到镜像水位，保留断点');
      const tweets = [...found.values()].filter(post => !sinceId || BigInt(post.id) > BigInt(sinceId))
        .sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1);
      return { tweets, newestId: tweets[0]?.id ?? sinceId ?? null };
    },
    async fetchMedia(_tweetId: string): Promise<string[]> { throw new Error('浏览器镜像从帖子页面读取图片'); },
    async uploadImage(url: string) {
      if (!/^https:\/\/pbs\.twimg\.com\/media\//.test(url)) throw new Error('镜像图片地址无效');
      return { media_id: url };
    },
    async postTweet(text: string, mediaUrls: string[]) {
      return withExporterLock(async () => {
        const fingerprint = createHash('sha256').update(JSON.stringify([text, mediaUrls])).digest('hex');
        const previous = db.prepare('SELECT state FROM posts WHERE account=? AND fingerprint=?').get(accountId, fingerprint);
        if (previous?.state === 'uncertain') throw new Error('该镜像帖子存在待核实的发送结果');
        await page.goto('https://x.com/compose/post', { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await assertBrowserOwner(page, username);
        const composer = page.getByRole('dialog').filter({ has: page.getByTestId('tweetTextarea_0') });
        const editor = composer.getByTestId('tweetTextarea_0');
        await editor.waitFor({ state: 'visible', timeout: 15_000 });
        if ((await editor.innerText()).trim()) throw new Error('镜像发布页面存在未发送草稿');
        await typeBrowserText(page, editor, text);
        if (mediaUrls.length) {
          const files = [];
          for (const url of mediaUrls) {
            if (!/^https:\/\/pbs\.twimg\.com\/media\//.test(url)) throw new Error('镜像图片地址无效');
            const response = await page.context().request.get(url, { maxRedirects: 0, timeout: 20_000 });
            const mimeType = response.headers()['content-type']?.split(';')[0];
            if (!response.ok() || !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) throw new Error('镜像图片读取失败');
            const buffer = await response.body();
            if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw new Error('镜像图片大小无效');
            files.push({ name: `mirror-${files.length}.${mimeType.split('/')[1]}`, mimeType, buffer });
          }
          await composer.getByTestId('fileInput').setInputFiles(files);
        }
        await waitForAccountAction(accountId, { root });
        if (new URL(page.url()).pathname !== '/compose/post' || (await editor.innerText()).trim() !== text.trim()) throw new Error('镜像草稿或页面未通过核对');
        await assertBrowserOwner(page, username);
        const send = composer.getByTestId('tweetButton');
        await send.waitFor({ state: 'visible', timeout: 15_000 });
        const response = page.waitForResponse(r => new URL(r.url()).hostname === 'x.com' && /\/CreateTweet$/.test(new URL(r.url()).pathname), { timeout: 30_000 }).catch(() => null);
        await clickBrowserElement(page, send, {
          timeout: 10_000,
          guard: () => assertBrowserOwner(page, username),
          beforeCommit: async () => {
            if (new URL(page.url()).pathname !== '/compose/post' || (await editor.innerText()).trim() !== text.trim()) {
              throw new Error('镜像草稿或页面未通过核对');
            }
            db.prepare("INSERT INTO posts VALUES (?,?,'uncertain') ON CONFLICT(account,fingerprint) DO UPDATE SET state='uncertain'").run(accountId, fingerprint);
          },
        });
        const result = await response;
        if (result?.status() === 429) {
          db.prepare('DELETE FROM posts WHERE account=? AND fingerprint=?').run(accountId, fingerprint);
          throw Object.assign(new Error('X 发帖返回 HTTP 429'), { status: 429 });
        }
        const body = result?.ok() ? await result.json().catch(() => null) : null;
        const id = body?.data?.create_tweet?.tweet_results?.result?.rest_id;
        if (typeof id !== 'string' || !/^\d{1,19}$/.test(id)) throw new Error('镜像发布结果未确认，请人工核对');
        db.prepare("UPDATE posts SET state='sent' WHERE account=? AND fingerprint=?").run(accountId, fingerprint);
        return { id };
      }, { lockPath: resolve(root, `mirror-page-${accountId}.lock`), timeoutMs: 120_000, pollMs: 50 });
    },
  };
}
