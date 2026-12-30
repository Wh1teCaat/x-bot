/** 验证固定关注/粉丝平衡规则及其分组边界。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  followerBalance,
  qualifyByFollowerBalance,
  selectFollowCandidates,
} from "../scripts/replies/follower-filter.ts";

test("requires both counts above 50 and following strictly greater than followers up to 2x", () => {
  assert.equal(followerBalance({ followers_count: 51, following_count: 52 }).eligible, true);
  assert.equal(followerBalance({ followers_count: 100, following_count: 200 }).eligible, true);
  assert.equal(followerBalance({ followers_count: 51, following_count: 51 }).eligible, false);
  assert.equal(followerBalance({ followers_count: 200, following_count: 100 }).eligible, false);
  assert.equal(followerBalance({ followers_count: 50, following_count: 100 }).eligible, false);
  assert.equal(followerBalance({ followers_count: 51, following_count: 50 }).eligible, false);
  assert.equal(followerBalance({ followers_count: 100, following_count: 201 }).eligible, false);
  assert.equal(followerBalance({ followers_count: 201, following_count: 100 }).eligible, false);
  assert.equal(followerBalance({}).eligible, false);
  assert.equal(followerBalance({ followers_count: "100", following_count: 100 }).eligible, false);
  assert.equal(followerBalance(null).reason, "缺少关注数或粉丝数");
});

test("separates qualified and rejected CSV candidates in order", () => {
  const result = qualifyByFollowerBalance([
    { username: "a", replies: ["hello"], followers: 51, following: 102 },
    { username: "b", followers: 50, following: 50 },
    { username: "c", followers: 200, following: 100 },
    { username: "e", followers: 100, following: 201 },
    { username: "d" },
  ]);
  assert.deepEqual(result.qualified, [
    { username: "a", replies: ["hello"], followers: 51, following: 102 },
  ]);
  assert.deepEqual(result.rejected.map((item) => item.username), ["b", "c", "e", "d"]);
  assert.match(result.rejected[0].reason!, /大于 50/);
  assert.match(result.rejected[1].reason!, /关注数必须大于粉丝数/);
  assert.match(result.rejected[2].reason!, /超过粉丝数的 2 倍/);
  assert.match(result.rejected[3].reason!, /缺少关注数或粉丝数/);
});

test("selects all rule-qualified users when evaluation is off", () => {
  const direct = [{ username: "direct", followers: 80, following: 90 }];
  const candidates = [{ username: "candidate", followers: 100, following: 120 }];
  assert.deepEqual(selectFollowCandidates({ qualifiedDirect: direct, qualifiedCandidates: candidates, evaluate: false }).map((item) => item.username), ["direct", "candidate"]);
});

test("selects only relevant evaluated users when evaluation is on", () => {
  const direct = [{ username: "direct", followers: 80, following: 90 }];
  const evaluations = [
    { username: "yes", followers: 100, following: 120, decision: "relevant" },
    { username: "no", followers: 100, following: 120, decision: "irrelevant" },
  ];
  assert.deepEqual(selectFollowCandidates({ qualifiedDirect: direct, evaluations, evaluate: true }).map((item) => item.username), ["direct", "yes"]);
});
