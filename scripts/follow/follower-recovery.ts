import { setTimeout as delay } from 'node:timers/promises';
import { FollowStore, type FollowerRelationship } from '../../src/follow-store.ts';
import { receiveFollowEvents, type ActivityHttp, type ChatEvent, type DmEvent, type FollowEvent } from './activity-stream.ts';

const RETRY_MS = 15 * 60_000;
type SnapshotOptions = { accountId: string; onFollow: (event: FollowEvent) => void; signal: AbortSignal; path?: string };
type SnapshotFollower = { username: string; relationship: FollowerRelationship };

function followerRelationship(value: unknown): FollowerRelationship {
  if (!Array.isArray(value) || !value.every(flag => typeof flag === 'string') || !value.includes('followed_by')) return 'unknown';
  if (value.includes('following')) return 'mutual';
  if (value.includes('follow_request_sent')) return 'pending';
  return 'inbound_only';
}

/** 完整分页后比较快照。补录失败时保留原快照，下次重试用同一个事件 ID。 */
export async function syncFollowers(opts: SnapshotOptions & {
  fetchPage: (token?: string) => Promise<unknown>;
}) {
  const { accountId, fetchPage, signal } = opts;
  const followers = new Map<string, SnapshotFollower>();
  const tokens = new Set<string>();
  let token: string | undefined;
  do {
    signal.throwIfAborted();
    const result = await fetchPage(token) as {
      data?: { id: string; username?: string; connection_status?: unknown }[];
      errors?: unknown[];
      meta?: { next_token?: string; result_count?: number };
    } | null;
    const data = result?.data === undefined ? [] : result.data;
    if (!result?.meta || !Array.isArray(data) || result.meta.result_count !== data.length ||
        (result.errors !== undefined && (!Array.isArray(result.errors) || result.errors.length))) {
      throw new Error('X 返回的粉丝列表不完整');
    }
    for (const user of data) {
      if (typeof user?.id !== 'string' || !/^\d{1,19}$/.test(user.id) || user.id === accountId) {
        throw new Error('X 粉丝列表包含无效用户 ID');
      }
      followers.set(user.id, {
        username: typeof user.username === 'string' ? user.username : '',
        relationship: followerRelationship(user.connection_status),
      });
    }
    token = result.meta.next_token;
    if (token !== undefined) {
      if (typeof token !== 'string' || !token || tokens.has(token)) throw new Error('X 粉丝列表分页游标无效');
      tokens.add(token);
    }
  } while (token !== undefined);

  return reconcileFollowerSnapshot(opts, followers);
}

export function reconcileFollowerSnapshot(opts: SnapshotOptions, followers: ReadonlyMap<string, SnapshotFollower>) {
  const { accountId, onFollow, signal } = opts;
  signal.throwIfAborted();
  const store = new FollowStore(opts.path ?? '.data/following.sqlite');
  try {
    const previous = store.followerSnapshot(accountId);
    const relationships = new Map<string, FollowerRelationship>();
    const counts = { mutual: 0, inbound_only: 0, pending: 0, unknown: 0 };
    let recovered = 0;
    for (const [followerId, { username, relationship }] of followers) {
      relationships.set(followerId, relationship);
      counts[relationship]++;
      if (relationship === 'unknown' && (!previous || previous.has(followerId))) continue;
      onFollow({ eventId: `followers-sync:${accountId}:${followerId}`, accountId, followerId, followerUsername: username,
        ...(relationship !== 'unknown' ? { verifiedRelationship: relationship } : {}) });
      recovered++;
    }
    store.replaceFollowerSnapshot(accountId, relationships);
    return { baseline: !previous, count: followers.size, recovered, relationships: counts };
  } finally { store.close(); }
}

/** 合并重连请求，单次对账结束后才处理新请求，失败时退避重试。 */
export function createFollowerRecovery(parent: AbortSignal, sync: (signal: AbortSignal) => Promise<void>, logFailure: (error: unknown) => void) {
  const recovery = new AbortController();
  const signal = AbortSignal.any([parent, recovery.signal]);
  let work: Promise<void> | undefined;
  let requested = false;

  async function reconcile() {
    while (requested && !signal.aborted) {
      requested = false;
      try { await sync(signal); }
      catch (error) {
        if (signal.aborted) break;
        requested = true;
        logFailure(error);
        await delay(RETRY_MS, undefined, { signal }).catch(() => {});
      }
    }
  }

  function request() {
    if (signal.aborted) return;
    requested = true;
    work ??= reconcile().finally(() => {
      work = undefined;
      if (requested) request();
    });
  }

  return { request, async close() { recovery.abort(); await work; } };
}

/** 运行入站关注监听和独立的粉丝对账任务，分页和限流等待不阻塞事件流。 */
export async function receiveRecoverableFollowEvents(opts: {
  accountId: string;
  api: ActivityHttp;
  controller: AbortController;
  onFollow: (event: FollowEvent) => void;
  onState: (state: string) => void;
  onDm: (event: DmEvent) => void;
  onChat: (event: ChatEvent) => void;
  fallbackToBrowser?: boolean;
}) {
  const { accountId, api, controller, onFollow, onState, onDm, onChat } = opts;
  const port = Number(process.env.PORT || 3000);

  async function fetchPage(signal: AbortSignal, token?: string) {
    const params = new URLSearchParams({ max_results: '1000', 'user.fields': 'connection_status' });
    if (token) params.set('pagination_token', token);
    const response = await fetch(`http://127.0.0.1:${port}/api/accounts/${accountId}/users/${accountId}/followers?${params}`, {
      headers: { 'X-Local-Request': '1' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`粉丝接口 HTTP ${response.status}`);
    }
    return response.json();
  }

  const recovery = createFollowerRecovery(controller.signal, async signal => {
    const result = await syncFollowers({ accountId, fetchPage: token => fetchPage(signal, token), onFollow, signal });
    const { mutual, inbound_only, pending, unknown } = result.relationships;
    const status = result.baseline ? `已建立粉丝基线，共 ${result.count} 人。` : `粉丝对账完成，当前 ${result.count} 人。`;
    console.log(`${status} 已核对 ${result.recovered} 人的回关和欢迎状态。互关 ${mutual} 人，单向关注 ${inbound_only} 人，待批准 ${pending} 人，未核验 ${unknown} 人。`);
  }, error => console.warn(`粉丝对账失败，15 分钟后重试：${error instanceof Error ? error.message : String(error)}`));

  try { await receiveFollowEvents(api, controller, onFollow, onState, onDm, onChat, recovery.request, opts.fallbackToBrowser); }
  finally { await recovery.close(); }
}
