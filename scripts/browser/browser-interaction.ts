import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Page } from 'playwright';

export type BrowserInteractionOptions = {
  signal?: AbortSignal;
  guard?: () => void | Promise<void>;
  random?: () => number;
};
type InteractionContext = BrowserInteractionOptions & { page: Page };

type Point = { x: number; y: number };
type Viewport = { width: number; height: number };
const pointerPositions = new WeakMap<Page, Point>();
const activeActions = new WeakSet<Page>();
const pendingPointerInput = new WeakSet<Page>();
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const words = new Intl.Segmenter(undefined, { granularity: 'word' });

type CommitOptions = BrowserInteractionOptions & { beforeCommit?: () => boolean | void | Promise<boolean | void> };

export class BrowserInteractionUncertainError extends Error {}

export function ensureBrowserInteractionIdle(page: Page) {
  if (activeActions.has(page) || pendingPointerInput.has(page)) throw new Error('当前标签页仍有动作待核实');
}

async function withInteraction<T>(page: Page, action: () => Promise<T>): Promise<T> {
  ensureBrowserInteractionIdle(page);
  activeActions.add(page);
  try { return await action(); }
  finally { activeActions.delete(page); }
}

async function check(options: BrowserInteractionOptions) {
  options.signal?.throwIfAborted();
  await options.guard?.();
  options.signal?.throwIfAborted();
}

function pause(ctx: InteractionContext, ms: number) {
  return delay(ms, undefined, { signal: ctx.signal });
}

function inputHold(random = Math.random) {
  return 35 + Math.floor(random() * 46);
}

/** CDP 输入超时后原请求仍可能完成，保持该页互斥直到它结算。 */
async function sendPointerInput(ctx: InteractionContext, send: () => Promise<void>) {
  ctx.signal?.throwIfAborted();
  pendingPointerInput.add(ctx.page);
  const input = Promise.resolve().then(() => {
    ctx.signal?.throwIfAborted();
    return send();
  }).finally(() => pendingPointerInput.delete(ctx.page));

  const deadline = new AbortController();
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline.signal]) : deadline.signal;
  const timeout = delay(1500, undefined, { signal }).then(() => {
    throw new BrowserInteractionUncertainError('指针操作超时，结果待核实');
  });
  try { await Promise.race([input, timeout]); }
  finally { deadline.abort(); }
}

function pointerPath(from: Point, to: Point, viewport: Viewport, random: () => number): Point[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 2) return [to];

  const bend = Math.min(distance * 0.24, 90) * (0.55 + random() * 0.45) * (random() < 0.5 ? -1 : 1);
  const control = (along: number, sideways: number): Point => ({
    x: from.x + dx * along - dy / distance * sideways,
    y: from.y + dy * along + dx / distance * sideways,
  });
  const first = control(0.25, bend);
  const second = control(0.7, bend * 0.6);
  const steps = Math.min(16, Math.max(6, Math.ceil(distance / 45)));
  return Array.from({ length: steps }, (_, index) => {
    const fraction = (index + 1) / steps;
    const t = fraction * fraction * (3 - 2 * fraction);
    const u = 1 - t;
    const coordinate = (axis: keyof Point) => u ** 3 * from[axis] + 3 * u ** 2 * t * first[axis] +
      3 * u * t ** 2 * second[axis] + t ** 3 * to[axis];
    return { x: Math.max(0, Math.min(viewport.width - 1, coordinate('x'))),
      y: Math.max(0, Math.min(viewport.height - 1, coordinate('y'))) };
  });
}

async function movePointer(ctx: InteractionContext, to: Point, viewport: Viewport) {
  const random = ctx.random ?? Math.random;
  const last = pointerPositions.get(ctx.page) ?? { x: 0, y: 0 };
  const from = { x: Math.min(last.x, viewport.width - 1), y: Math.min(last.y, viewport.height - 1) };
  for (const point of pointerPath(from, to, viewport, random)) {
    await sendPointerInput(ctx, async () => {
      await ctx.page.mouse.move(point.x, point.y);
      pointerPositions.set(ctx.page, point);
    });
    await pause(ctx, 10 + Math.floor(random() * 12));
  }
}

export function sampleClickPoints(random = Math.random): Point[] {
  const samples = Array.from({ length: 5 }, () => ({ x: 0.15 + random() * 0.7, y: 0.15 + random() * 0.7 }));
  samples.push({ x: 0.5, y: 0.5 });
  return samples;
}

function readClickTarget(locator: Locator, samples: Point[], timeout: number, position?: Point, rejectBackground = false) {
  return locator.evaluate((element, { samples, position, rejectBackground }) => {
    if (rejectBackground && document.hidden) throw new Error('后台标签页不可用，等待前台后再点击');
    if (element.matches(':disabled') || element.closest('[inert], [aria-disabled="true"]')) {
      throw new Error('目标元素处于禁用状态');
    }
    if (!position) element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const rect = element.getBoundingClientRect();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const style = getComputedStyle(element);
    const origin = { x: rect.left + (parseFloat(style.borderLeftWidth) || 0),
      y: rect.top + (parseFloat(style.borderTopWidth) || 0) };
    const left = Math.max(0, origin.x);
    const top = Math.max(0, origin.y);
    const right = Math.min(viewport.width - 1, rect.right - (parseFloat(style.borderRightWidth) || 0));
    const bottom = Math.min(viewport.height - 1, rect.bottom - (parseFloat(style.borderBottomWidth) || 0));
    if (left >= right || top >= bottom) throw new Error('点击目标在视口内不可见');

    const candidates = position ? [{ x: origin.x + position.x, y: origin.y + position.y }]
      : samples.map(sample => ({ x: left + (right - left) * sample.x, y: top + (bottom - top) * sample.y }));
    const point = candidates.find(({ x, y }) => {
      if (x < left || x > right || y < top || y > bottom) return false;
      let hit = document.elementFromPoint(x, y);
      while (hit && !element.contains(hit)) {
        const shadow = hit.shadowRoot;
        if (!shadow) return false;
        hit = shadow.elementFromPoint(x, y);
        if (!shadow.contains(hit)) return false;
      }
      return hit !== null;
    });
    if (!point) throw new Error('点击目标被遮挡或落点已移动');
    const enterActivates = element.matches('button, a[href], input[type="button"], input[type="submit"], input[type="reset"]');
    return { point, viewport, hidden: document.hidden, enterActivates, position: { x: point.x - origin.x, y: point.y - origin.y } };
  }, { samples, position, rejectBackground }, { timeout });
}

async function commit(options: CommitOptions, action: () => Promise<void>) {
  options.signal?.throwIfAborted();
  if (await options.beforeCommit?.() === false) return;
  options.signal?.throwIfAborted();
  try { await action(); }
  catch (error) { throw new BrowserInteractionUncertainError('点击结果待核实，已停止该动作', { cause: error }); }
}

export function clickBrowserElement(page: Page, locator: Locator, options: CommitOptions & {
  timeout?: number;
  rejectBackground?: boolean;
} = {}): Promise<void> {
  return withInteraction(page, async () => {
    const { timeout = 5000, rejectBackground = false } = options;
    await check(options);
    const samples = sampleClickPoints(options.random);
    const initial = await readClickTarget(locator, samples, timeout, undefined, rejectBackground);

    const backgroundClick = async (position: Point) => {
      await check(options);
      const current = await readClickTarget(locator, [], timeout, position, rejectBackground);
      const hold = inputHold(options.random);
      if (current.enterActivates) await commit(options, () => locator.press('Enter', { timeout, delay: hold }));
      else await commit(options, () => locator.click({ position: current.position, timeout, delay: hold }));
    };

    // 后台仅对原生可键盘激活的目标预先选择 Enter，其余仍保留单次 Locator 点击。
    if (initial.hidden) {
      await backgroundClick(initial.position);
      return;
    }

    options.signal?.throwIfAborted();
    await locator.click({ position: initial.position, trial: true, timeout: Math.min(timeout, 2500) });
    const target = await readClickTarget(locator, [], timeout, initial.position, rejectBackground);
    if (target.hidden) {
      await backgroundClick(initial.position);
      return;
    }
    await movePointer({ ...options, page }, target.point, target.viewport);
    await check(options);
    const live = await readClickTarget(locator, [], timeout, initial.position, rejectBackground);
    if (live.hidden) {
      await backgroundClick(initial.position);
      return;
    }
    if (Math.hypot(live.point.x - target.point.x, live.point.y - target.point.y) > 1) {
      throw new Error('鼠标移动后点击目标已移位');
    }
    await commit(options, () => locator.click({ position: live.position, timeout, delay: inputHold(options.random) }));
  });
}

/** 让不能用 Locator 表达的控件复用轨迹，调用方负责验证控件的坐标。 */
export function clickBrowserPoint(page: Page, resolveTarget: (previous?: Point) => Promise<{ point: Point; viewport: Viewport } | null>,
  options: CommitOptions = {}): Promise<void> {
  return withInteraction(page, async () => {
    await check(options);
    const target = await resolveTarget();
    if (!target) return;
    const context = { ...options, page };
    await movePointer(context, target.point, target.viewport);
    await check(options);
    const live = await resolveTarget(target.point);
    if (!live) return;
    if (Math.hypot(live.point.x - target.point.x, live.point.y - target.point.y) > 1) throw new Error('鼠标移动后点击目标已移位');
    await commit(options, () => sendPointerInput(context, () =>
      page.mouse.click(live.point.x, live.point.y, { delay: inputHold(options.random) })));
  });
}

export function pressBrowserKey(page: Page, key: string, options: BrowserInteractionOptions & {
  locator?: Locator;
  timeout?: number;
} = {}): Promise<void> {
  return withInteraction(page, async () => {
    await check(options);
    const hold = inputHold(options.random);
    if (options.locator) await options.locator.press(key, { delay: hold, timeout: options.timeout ?? 5000 });
    else await page.keyboard.press(key, { delay: hold });
  });
}

function scrollSegments(delta: number, random: () => number): number[] {
  const count = 4 + Math.floor(random() * 3);
  const path: number[] = [];
  let previous = 0;
  for (let index = 1; index <= count; index++) {
    const t = index / count;
    const total = Math.round(delta * t * t * (3 - 2 * t));
    if (total !== previous) path.push(total - previous);
    previous = total;
  }
  return path;
}

export function scrollBrowserPage(page: Page, distance: number | { viewportFraction: number }, options: BrowserInteractionOptions = {}) {
  return withInteraction(page, () => scrollPage({ ...options, page }, distance));
}

async function scrollPage(ctx: InteractionContext, requested: number | { viewportFraction: number }): Promise<{ moved: number; atEdge: boolean }> {
  await check(ctx);
  const random = ctx.random ?? Math.random;
  const surface = await ctx.page.evaluateHandle(last => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const root = document.scrollingElement ?? document.documentElement;
    const dialog = [...document.querySelectorAll('[aria-modal="true"], [role="dialog"]')]
      .reverse().find(element => element.getClientRects().length && getComputedStyle(element).visibility === 'visible');
    const region = dialog ?? document.querySelector('[data-testid="primaryColumn"], main') ?? root;
    const rect = region.getBoundingClientRect();
    const x = Math.max(0, rect.left);
    const y = Math.max(0, rect.top);
    const right = Math.min(viewport.width - 1, rect.right);
    const bottom = Math.min(viewport.height - 1, rect.bottom);
    const point = last && last.x >= x && last.x < right && last.y >= y && last.y < bottom
      ? last
      : { x: right > x ? (x + right) / 2 : viewport.width / 2, y: bottom > y ? (y + bottom) / 2 : viewport.height / 2 };

    const hit = document.elementFromPoint(point.x, point.y);
    for (let element = hit; element && element !== root; element = element.parentElement) {
      if (/^(auto|scroll|overlay)$/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight) {
        return { element, point, viewport };
      }
      if (element === dialog) break;
    }
    return { element: dialog ?? root, point, viewport };
  }, pointerPositions.get(ctx.page));

  try {
    const start = await surface.evaluate(({ element, point, viewport }) => ({
      top: element.scrollTop, max: element.scrollHeight - element.clientHeight, hidden: document.hidden, point, viewport,
    }));
    const delta = Math.round(typeof requested === 'number' ? requested : requested.viewportFraction * start.viewport.height);
    const available = delta > 0 ? start.max - start.top : start.top;
    const distance = Math.sign(delta) * Math.min(Math.abs(delta), Math.max(0, Math.round(available)));
    if (distance === 0) return { moved: 0, atEdge: true };

    let useDom = start.hidden;
    if (!useDom) await movePointer(ctx, start.point, start.viewport);
    for (const step of scrollSegments(distance, random)) {
      await check(ctx);
      const scrolledByDom = await surface.evaluate(({ element, point }, { step, useDom }) => {
        if (!element.isConnected) throw new Error('滚动区域已移除');
        if (useDom || document.hidden) {
          element.scrollBy({ top: step, behavior: 'instant' });
          return true;
        }
        if (!element.contains(document.elementFromPoint(point.x, point.y))) throw new Error('滚动区域被遮挡');
        return false;
      }, { step, useDom });
      if (scrolledByDom) useDom = true;
      else await sendPointerInput(ctx, () => ctx.page.mouse.wheel(0, step));
      await pause(ctx, 22 + Math.floor(random() * 27));
    }

    let moved = 0;
    for (let check = 0; check < 4; check++) {
      moved = Math.round(await surface.evaluate(({ element }) => element.scrollTop) - start.top);
      if (useDom || moved * Math.sign(delta) >= Math.abs(distance) - 1 || check === 3) break;
      await pause(ctx, 60);
    }
    return { moved, atEdge: Math.abs(distance) < Math.abs(delta) };
  } finally { await surface.dispose().catch(() => {}); }
}

/** 按字素输入，保留中日韩字符及组合 emoji，并在单词之间留出停顿。 */
export async function typeDmText(text: string, insert: (character: string) => Promise<void>, wait: (ms: number) => Promise<void>, random = Math.random) {
  let typedWord = false;
  for (const { segment, isWordLike } of words.segment(text)) {
    if (isWordLike && typedWord) await wait(120 + Math.floor(random() * 141));
    for (const { segment: character } of graphemes.segment(segment)) {
      await insert(character);
      await wait(18 + Math.floor(random() * 38));
    }
    if (isWordLike) typedWord = true;
  }
}

export function typeBrowserText(page: Page, locator: Locator, text: string, options: BrowserInteractionOptions & {
  timeout?: number;
  replace?: boolean;
  wait?: (ms: number) => Promise<void>;
  checkInput?: () => void;
  typer?: typeof typeDmText;
} = {}): Promise<void> {
  return withInteraction(page, async () => {
    const { timeout = 4000, typer = typeDmText } = options;
    await check(options);
    if (!await locator.isEditable({ timeout })) throw new Error('目标输入框不可编辑');
    if (options.replace) await locator.fill('', { timeout });
    await locator.focus({ timeout });
    const wait = options.wait ?? (ms => delay(ms, undefined, { signal: options.signal }));
    await typer(text, async character => {
      options.signal?.throwIfAborted();
      options.checkInput?.();
      const focused = await locator.evaluate(element => element === (element.getRootNode() as Document | ShadowRoot).activeElement &&
        !element.matches(':disabled, [readonly]') && !element.closest('[inert], [aria-disabled="true"], [aria-readonly="true"]'),
      undefined, { timeout });
      if (!focused) throw new Error('输入时目标焦点已变化或输入框不可编辑');
      options.signal?.throwIfAborted();
      await page.keyboard.insertText(character);
    }, wait, options.random);
  });
}
