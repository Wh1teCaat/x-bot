import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { withExporterLock } from './exporter-lock.ts';

const REQUEST_GAP_MS = 200;

/** 同一个本地 API 端口上的各个子进程共用请求间隔和退避时间。 */
export function bitBrowserApiPacing(origin: string) {
  const root = resolve(process.env.NODE_ENV === 'test' && process.env.X_TEST_DATA_DIR || '.data');
  const path = resolve(root, `bitbrowser-api-${new URL(origin).port}.next`);
  const lockPath = `${path}.lock`;
  const withLock = async (action: (nextAt: number) => Promise<void>) => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await withExporterLock(async () => {
      const raw = await readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
      const nextAt = Number(raw);
      await action(Number.isSafeInteger(nextAt) ? nextAt : 0);
    }, { lockPath, pollMs: 20 });
  };
  const save = async (nextAt: number) => {
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, String(nextAt), { mode: 0o600 });
    await rename(tmp, path);
  };
  return {
    async wait() {
      // 释放文件锁后再等待，其他进程仍然可以延长退避时间。
      for (;;) {
        let waitMs = 0;
        await withLock(async nextAt => {
          const now = Date.now();
          waitMs = nextAt - now;
          if (waitMs <= 0) await save(now + REQUEST_GAP_MS);
        });
        if (waitMs <= 0) return;
        await setTimeout(waitMs);
      }
    },
    async defer(delayMs: number) {
      await withLock(async nextAt => {
        const until = Date.now() + delayMs;
        if (until > nextAt) await save(until);
      });
    },
  };
}
