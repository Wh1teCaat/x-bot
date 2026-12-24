import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright';
import type { PageSnapshot } from './page-snapshot.ts';
import type { LlmBrowserTool } from './guarded-actions.ts';
import { runLlmBrowserLoop, type LlmClientLike, type LlmLoopResult } from './llm-driver.ts';

export type WarmupMode = 'readonly' | 'browse';

export type RunHumanWarmupOptions = {
  page: Page;
  accountId: string;
  username: string;
  guard: () => Promise<void>;
  signal: AbortSignal;
  mode?: WarmupMode;
  objective?: string;
  maxSteps?: number;
  maxDurationMs?: number;
  dataDir?: string;
  client?: LlmClientLike;
  model?: string;
  captureSnapshot?: (page: Page) => Promise<PageSnapshot>;
  paceDelay?: () => Promise<void>;
  traceDir?: string | null;
};

export const WARMUP_ALLOWED_TOOLS: readonly LlmBrowserTool[] = ['scroll', 'click', 'back', 'wait', 'goto_x', 'done', 'fail'];

function defaultObjective(mode: WarmupMode): string {
  if (mode === 'readonly') {
    return '在 X 首页时间线自然滚动浏览，可点开 1~2 条普通推文停留阅读后返回，不点赞、不关注、不回复、不发私信，浏览几步后调用 done 结束。';
  }
  return '在 X 首页时间线自然浏览，滚动查看内容并点开 1~2 条感兴趣的内容停留阅读后返回，不要关注、回复或发私信，完成后调用 done。';
}

function readPositiveInt(envValue: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(envValue);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.round(parsed), min), max);
}

/** 运行最小权限的拟人浏览任务（禁止输入与发信），支持随时通过 AbortSignal 中断。 */
export async function runHumanWarmup(options: RunHumanWarmupOptions): Promise<LlmLoopResult> {
  const mode: WarmupMode = options.mode ?? 'readonly';
  const maxSteps = options.maxSteps ?? readPositiveInt(process.env.LLM_BROWSER_WARMUP_MAX_STEPS, 8, 1, 30);
  const maxDurationMs = options.maxDurationMs ?? readPositiveInt(process.env.LLM_BROWSER_WARMUP_MAX_MS, 90_000, 10_000, 600_000);

  options.signal.throwIfAborted();
  await options.guard();

  const currentUrl = options.page.url();
  let onX = false;
  try {
    onX = new URL(currentUrl).origin === 'https://x.com';
  } catch {
    onX = false;
  }
  if (!onX) {
    await options.page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await options.guard();
  }

  const paceDelay = options.paceDelay ?? (async () => {
    const ms = 800 + Math.floor(Math.random() * 1700);
    await delay(ms, undefined, { signal: options.signal });
  });

  const extraSystemRules = mode === 'readonly'
    ? '当前处于严格只读浏览模式：禁止点击关注、点赞、转发、书签、回复或发私信按钮，只允许滚动、查看推文详情、返回和等待。'
    : '禁止点击关注、回复或发私信按钮；以自然阅读浏览为主，适时调用 done 结束。';

  return runLlmBrowserLoop({
    page: options.page,
    objective: options.objective?.trim() || defaultObjective(mode),
    allowedTools: WARMUP_ALLOWED_TOOLS,
    guard: options.guard,
    signal: options.signal,
    maxSteps,
    maxDurationMs,
    accountId: options.accountId,
    dataDir: options.dataDir,
    taskId: `warmup-${options.accountId}-${Date.now()}`,
    traceDir: options.traceDir,
    client: options.client,
    model: options.model,
    captureSnapshot: options.captureSnapshot,
    paceDelay,
    extraSystemRules,
  });
}
