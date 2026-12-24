import { EmptyReplyScanError } from '../replies/reply-export.ts';
import { postId } from './processed-posts.ts';

export type FailedReplyPost = {
  post: { url: string; replies?: number | null; text?: string };
  postUrl: string;
  postId: string | null;
  postIndex: number;
  reason: string;
  code: string;
  status: 'pending_retry';
  retryCommand: string;
  failedAt: string;
};

export function resetPostTransientState(state: any): void {
  state.followConfirmation = undefined;
  state.followSkipped = false;
  state.pendingFollowPath = undefined;
  state.export = undefined;
  state.direct = [];
  state.candidates = [];
  state.evaluations = [];
  state.qualify = null;
  state.follow = undefined;
  state.followTargetIds = undefined;
}

/** 推进多帖回复任务到下一帖，或在全部帖子处理完后转入粉丝导出/完成。 */
export function advanceReplyPostState(state: any, options: { noFollowers?: boolean }): {
  nextStage: 'export' | 'followers-export' | 'done';
  nextStatus: 'running' | 'completed';
} {
  state.postIndex++;
  if (state.postIndex < state.posts.length) {
    state.post = state.posts[state.postIndex];
    return { nextStage: 'export', nextStatus: 'running' };
  }
  if (options.noFollowers) {
    return { nextStage: 'done', nextStatus: 'completed' };
  }
  state.phase = 'followers';
  state.post = null;
  return { nextStage: 'followers-export', nextStatus: 'running' };
}

/**
 * 多帖任务中遇到重试后仍为空的回复导出故障时，把故障留在单帖层级：
 * - 记录失败帖、原因和待补抓入口（不写入 processedPosts，不生成关注候选）
 * - 清空本帖临时状态并推进下一帖
 * 单帖任务或非空扫描错误则继续原样报错。
 */
export function handleEmptyReplyExportFailure(
  state: any,
  error: unknown,
  options: { noFollowers?: boolean; now?: () => string } = {},
): {
  entry: FailedReplyPost;
  nextStage: 'export' | 'followers-export' | 'done';
  nextStatus: 'running' | 'completed';
} {
  if (!(error instanceof EmptyReplyScanError) || state.singlePost || state.phase !== 'replies' || !state.post?.url) {
    throw error;
  }
  const accountArg = state.followAccountId || '<accountId>';
  const entry: FailedReplyPost = {
    post: state.post,
    postUrl: state.post.url,
    postId: postId(state.post.url),
    postIndex: state.postIndex,
    reason: error.message,
    code: error.code,
    status: 'pending_retry',
    retryCommand: `npm run loop -- ${accountArg} --post-url ${state.post.url}`,
    failedAt: (options.now ?? (() => new Date().toISOString()))(),
  };
  state.failedPosts ??= [];
  state.failedPosts.push(entry);
  state.results ??= [];
  state.results.push({
    phase: 'replies',
    post: state.post,
    export: null,
    qualify: null,
    evaluations: [],
    follow: null,
    followSkipped: false,
    status: 'pending_retry',
    error: error.message,
    retryCommand: entry.retryCommand,
  });
  resetPostTransientState(state);
  const { nextStage, nextStatus } = advanceReplyPostState(state, options);
  return { entry, nextStage, nextStatus };
}
