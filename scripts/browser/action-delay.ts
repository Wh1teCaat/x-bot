/** 为脚本直接发起的浏览器操作提供随机等待。 */
import { setTimeout } from 'node:timers/promises';

type PageTimer = { waitForTimeout(delayMs: number): Promise<unknown> };

/** 在一次浏览器操作前随机等待，默认上限为 1000 毫秒。 */
export async function actionDelay(page?: PageTimer, random = Math.random, maxDelayMs = 1000, signal?: AbortSignal) {
  const delay = Math.floor(random() * (maxDelayMs + 1));
  if (page && !signal) await page.waitForTimeout(delay);
  else await setTimeout(delay, undefined, { signal });
}

/** 为每一次导航、输入、点击或标签页操作单独随机等待。 */
export async function pageAction<T>(action: () => Promise<T>, page?: PageTimer, maxDelayMs?: number): Promise<T> {
  await actionDelay(page, Math.random, maxDelayMs);
  return action();
}

// Count actual profile navigations, including profiles that later fail validation.
/** 创建访问计数器，每访问十个主页附加一次随机等待。 */
export function createProfileVisitDelay(page, random = Math.random) {
  let visits = 0;
  return async () => {
    visits++;
    if (visits % 10 === 0) await page.waitForTimeout(Math.floor(random() * 5001));
  };
}
