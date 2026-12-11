import { FollowStore } from '../../src/follow-store.ts';
import { FollowOutbox } from '../../src/follow-outbox.ts';
import type { FollowEvent } from './activity-stream.ts';

/** 将单向关注加入现有 Outbox；待批准和不确定状态不能重复请求。 */
export function queueInboundFollow(event: FollowEvent, path = '.data/following.sqlite') {
  const store = new FollowStore(path);
  try {
    const { accountId, followerId, verifiedRelationship } = event;
    if (verifiedRelationship === 'mutual') store.recordVerifiedFollowerStatus(accountId, followerId, 'following');
    if (verifiedRelationship === 'pending') store.recordVerifiedFollowerStatus(accountId, followerId, 'pending');
    const recorded = store.recordInboundFollow(event.eventId, accountId, followerId, event.occurredAt);
    const status = store.status(accountId, followerId);
    const confirmedMutual = verifiedRelationship ? verifiedRelationship === 'mutual' : status === 'following';
    const outcome = verifiedRelationship === 'inbound_only' && recorded !== '重复事件' ? '已核验为单向关注' : recorded;
    if (!status && accountId !== followerId) {
      const box = new FollowOutbox(path);
      let queued = false;
      try { queued = box.enqueue(accountId, [{ id: followerId, username: event.followerUsername || followerId, source: 'inbound-follow' }]) > 0; }
      finally { box.close(); }
      return { outcome, status, queued, confirmedMutual };
    }
    return { outcome, status, queued: false, confirmedMutual };
  } finally { store.close(); }
}

/** 只取出已确认完成的回关，欢迎的持久去重由客服模块负责。 */
export function completedInboundFollows(path = '.data/following.sqlite') {
  const store = new FollowStore(path);
  store.close();
  const box = new FollowOutbox(path);
  try { return box.completedInbound(); } finally { box.close(); }
}
