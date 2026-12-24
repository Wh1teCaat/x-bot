import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright';
import { actionDelay } from '../action-delay.ts';
import { waitForAccountAction } from '../../follow/account-outbox-lock.ts';
import { clickBrowserElement, ensureBrowserInteractionIdle, pressBrowserKey, scrollBrowserPage, typeBrowserText } from '../browser-interaction.ts';

export type LlmBrowserTool = 'click' | 'type' | 'scroll' | 'press' | 'goto_x' | 'back' | 'wait' | 'done' | 'fail';

export type LlmAction =
  | { tool: 'click'; ref: string; reason?: string }
  | { tool: 'type'; ref: string; text: string; reason?: string }
  | { tool: 'scroll'; direction: 'up' | 'down'; pixels?: number; reason?: string }
  | { tool: 'press'; key: string; reason?: string }
  | { tool: 'goto_x'; path: string; reason?: string }
  | { tool: 'back'; reason?: string }
  | { tool: 'wait'; ms?: number; reason?: string }
  | { tool: 'done'; reason: string }
  | { tool: 'fail'; reason: string };

export type GuardedActionContext = {
  page: Page;
  allowedTools: readonly LlmBrowserTool[];
  guard: () => Promise<void>;
  signal: AbortSignal;
  accountId?: string;
  dataDir?: string;
  paceDelay?: () => Promise<void>;
  random?: () => number;
  typeText?: (text: string, insert: (ch: string) => Promise<void>, wait: (ms: number) => Promise<void>) => Promise<void>;
};

const activeActions = new WeakSet<Page>();

export type ActionExecutionResult = {
  done?: boolean;
  failed?: boolean;
  summary: string;
};

const refPattern = /^e\d{1,3}$/;
const allowedKeys = new Set(['Escape', 'Enter', 'PageDown', 'PageUp', 'Tab', 'Space']);
const blockedXPaths = /^\/(?:logout|settings|i\/flow|account\/)(?:\/|$)/i;
/** 仅允许站内安全路径，禁止跳转到外部域名或登出/账号安全设置等敏感路由。 */
export function validateXPath(path: string): string {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\s\0\\]/.test(path)) {
    throw new Error('目标站内路径无效');
  }
  const parsed = new URL(path, 'https://x.com');
  if (parsed.origin !== 'https://x.com') {
    throw new Error('禁止跳转到外部域名');
  }
  if (blockedXPaths.test(parsed.pathname)) {
    throw new Error(`禁止访问受限路径：${parsed.pathname}`);
  }
  return `https://x.com${parsed.pathname}${parsed.search}`;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(Math.max(num, min), max);
}

function pause(ctx: GuardedActionContext, ms: number) {
  return delay(ms, undefined, { signal: ctx.signal });
}

async function pace(ctx: GuardedActionContext) {
  if (ctx.paceDelay) await ctx.paceDelay();
  else await actionDelay(undefined, ctx.random, 1000, ctx.signal);
  ctx.signal.throwIfAborted();
}

/** 在权限白名单、账号校验、熔断护栏和拟人节奏控制下执行单步 LLM 动作。 */
export async function executeGuardedAction(ctx: GuardedActionContext, action: LlmAction): Promise<ActionExecutionResult> {
  if (!ctx.allowedTools.includes(action.tool)) {
    throw new Error(`当前任务不允许执行工具：${action.tool}`);
  }
  if (activeActions.has(ctx.page)) {
    throw new Error('当前标签页仍有动作待核实');
  }
  ensureBrowserInteractionIdle(ctx.page);
  activeActions.add(ctx.page);
  try { return await runAction(ctx, action); }
  finally { activeActions.delete(ctx.page); }
}

async function runAction(ctx: GuardedActionContext, action: LlmAction): Promise<ActionExecutionResult> {
  ctx.signal.throwIfAborted();
  await ctx.guard();
  ctx.signal.throwIfAborted();

  if (action.tool === 'done') {
    return { done: true, summary: action.reason };
  }
  if (action.tool === 'fail') {
    return { failed: true, summary: action.reason };
  }

  if (action.tool === 'wait') {
    const ms = clampInt(action.ms, 1500, 500, 8000);
    await pause(ctx, ms);
    await ctx.guard();
    return { summary: `等待 ${ms}ms` };
  }

  if (action.tool === 'scroll') {
    const pixels = clampInt(action.pixels, 480, 120, 1200);
    const dy = action.direction === 'up' ? -pixels : pixels;
    const { moved, atEdge } = await scrollBrowserPage(ctx.page, dy, { signal: ctx.signal, random: ctx.random });
    await pace(ctx);
    await ctx.guard();
    if (!moved) return { summary: atEdge ? '滚动区域已到边界' : '滚动没有产生位移' };
    return { summary: `向${moved < 0 ? '上' : '下'}滚动 ${Math.abs(moved)}px` };
  }

  if (action.tool === 'press') {
    if (!allowedKeys.has(action.key)) {
      throw new Error(`不允许的按键：${action.key}`);
    }
    await pressBrowserKey(ctx.page, action.key, { signal: ctx.signal, random: ctx.random });
    await pace(ctx);
    await ctx.guard();
    return { summary: `按键 ${action.key}` };
  }

  if (action.tool === 'goto_x') {
    const targetUrl = validateXPath(action.path);
    await pace(ctx);
    await ctx.page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await ctx.guard();
    return { summary: `打开 ${targetUrl}` };
  }

  if (action.tool === 'back') {
    await pace(ctx);
    await ctx.page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => null);
    await ctx.guard();
    return { summary: '返回上一页' };
  }

  if (action.tool === 'click') {
    if (!refPattern.test(action.ref)) {
      throw new Error(`无效的元素编号：${action.ref}`);
    }
    const locator = ctx.page.locator(`[data-xbot-ref="${action.ref}"]`);
    await locator.waitFor({ state: 'visible', timeout: 5000 });
    if (ctx.accountId) {
      await waitForAccountAction(ctx.accountId, { root: ctx.dataDir, signal: ctx.signal });
      await ctx.guard();
    }
    await pace(ctx);
    await clickBrowserElement(ctx.page, locator, { ...ctx, rejectBackground: true, timeout: 2500 });
    await ctx.guard();
    return { summary: `点击 [${action.ref}]` };
  }

  if (action.tool === 'type') {
    if (!refPattern.test(action.ref)) {
      throw new Error(`无效的输入元素编号：${action.ref}`);
    }
    if (!action.text || action.text.length > 500) {
      throw new Error('输入文本为空或超出 500 字上限');
    }
    const locator = ctx.page.locator(`[data-xbot-ref="${action.ref}"]`);
    await locator.waitFor({ state: 'visible', timeout: 5000 });
    if (ctx.accountId) {
      await waitForAccountAction(ctx.accountId, { root: ctx.dataDir, signal: ctx.signal });
      await ctx.guard();
    }
    await typeBrowserText(ctx.page, locator, action.text, { ...ctx, typer: ctx.typeText });
    await ctx.guard();
    return { summary: `向 [${action.ref}] 输入 ${action.text.length} 字` };
  }

  throw new Error(`未知动作类型`);
}
