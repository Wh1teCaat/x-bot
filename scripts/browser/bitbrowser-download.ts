import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { Page } from 'playwright';

/** 部分比特内核只支持页面级下载设置。用专属目录接收这次插件导出的 CSV。 */
export async function saveBitBrowserCsv(page: Page, destination: string, trigger: () => Promise<void>) {
  const parent = resolve(dirname(destination));
  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(join(parent, '.bitbrowser-download-'));
  let session: Awaited<ReturnType<ReturnType<Page['context']>['newCDPSession']>> | undefined;
  try {
    session = await page.context().newCDPSession(page);
    await session.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: temporary });
    await trigger();
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const files = await readdir(temporary, { withFileTypes: true });
      const csv = files.filter(file => file.isFile() && /\.csv$/i.test(file.name));
      if (csv.length > 1) throw new Error('插件返回了多个 CSV 下载，无法确定本次导出的文件');
      if (csv.length === 1 && files.length === 1) {
        await rename(join(temporary, csv[0].name), destination);
        return;
      }
      await setTimeout(250);
    }
    throw new Error('比特浏览器未在指定目录完成 CSV 下载');
  } finally {
    await session?.send('Page.setDownloadBehavior', { behavior: 'default' }).catch(() => {});
    await session?.detach().catch(() => {});
    await rm(temporary, { recursive: true, force: true });
  }
}
