/** 关注数与粉丝数均须超过最低门槛，且关注数大于粉丝数、最多为粉丝数的两倍。 */
export const MIN_FOLLOW_COUNT = 50;
export const MAX_FOLLOW_RATIO = 2;

type Metrics = {
  followers_count?: unknown;
  following_count?: unknown;
};

export type FollowerBalance = {
  eligible: boolean;
  followers?: number;
  following?: number;
  reason?: string;
};

export type CandidateWithCounts = {
  username: string;
  followers?: unknown;
  following?: unknown;
  [key: string]: unknown;
};

export type QualifiedCandidate = CandidateWithCounts & {
  followers: number;
  following: number;
};

export type RejectedCandidate = {
  username: string;
  followers?: number;
  following?: number;
  reason: string;
};

/** 读取非负整数计数；缺失或格式异常时返回 undefined。 */
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** 按固定规则判断一组关注数据是否合格。 */
export function followerBalance(value: unknown): FollowerBalance {
  const metrics =
    value !== null && typeof value === "object" ? (value as Metrics) : {};
  const followers = count(metrics.followers_count);
  const following = count(metrics.following_count);
  if (followers === undefined || following === undefined)
    return { eligible: false, followers, following, reason: "缺少关注数或粉丝数" };
  if (followers <= MIN_FOLLOW_COUNT || following <= MIN_FOLLOW_COUNT)
    return {
      eligible: false,
      followers,
      following,
      reason: `关注数和粉丝数都必须大于 ${MIN_FOLLOW_COUNT}`,
    };
  if (following <= followers)
    return {
      eligible: false,
      followers,
      following,
      reason: "关注数必须大于粉丝数",
    };
  if (following > followers * MAX_FOLLOW_RATIO)
    return {
      eligible: false,
      followers,
      following,
      reason: `关注数超过粉丝数的 ${MAX_FOLLOW_RATIO} 倍`,
    };
  return { eligible: true, followers, following };
}

/** 将 CSV 候选分为入选和排除两组，保留候选原有顺序和其余字段。 */
export function qualifyByFollowerBalance(
  candidates: CandidateWithCounts[],
): {
  qualified: QualifiedCandidate[];
  rejected: RejectedCandidate[];
} {
  const qualified: QualifiedCandidate[] = [];
  const rejected: RejectedCandidate[] = [];
  for (const candidate of candidates) {
    const balance = followerBalance({
      followers_count: candidate.followers,
      following_count: candidate.following,
    });
    if (balance.eligible)
      qualified.push({
        ...candidate,
        followers: balance.followers!,
        following: balance.following!,
      });
    else
      rejected.push({
        username: candidate.username,
        followers: balance.followers,
        following: balance.following,
        reason: balance.reason!,
      });
  }
  return { qualified, rejected };
}

/** 选出最终关注集合：语言直通用户始终保留；未启用模型时保留全部规则入选者。 */
export function selectFollowCandidates({
  qualifiedDirect = [],
  qualifiedCandidates = [],
  evaluations = [],
  evaluate = false,
}: {
  qualifiedDirect?: CandidateWithCounts[];
  qualifiedCandidates?: CandidateWithCounts[];
  evaluations?: Array<CandidateWithCounts & { decision?: string }>;
  evaluate?: boolean;
}): CandidateWithCounts[] {
  if (!evaluate) return [...qualifiedDirect, ...qualifiedCandidates];
  return [...qualifiedDirect, ...evaluations.filter((item) => item.decision === "relevant")];
}
