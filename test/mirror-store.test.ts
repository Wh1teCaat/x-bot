/** 验证镜像监控配置与每帖处理结果的持久化去重。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MirrorStore } from "../src/mirror-store.ts";

test("registers, lists and removes watches with a persisted watermark", () => {
  const dir = mkdtempSync(join(tmpdir(), "x-mirror-store-"));
  try {
    const store = new MirrorStore(join(dir, "mirror.sqlite"));
    store.registerWatch({ targetUsername: "Target", targetId: "111", posterId: "1" });
    assert.equal(store.getWatch("1", "111")!.posterId, "1");
    assert.equal(store.getWatch("1", "111")!.sinceId, null);

    store.setSinceId("1", "111", "900");
    store.registerWatch({ targetUsername: "TARGET", targetId: "111", posterId: "1" });
    store.registerWatch({ targetUsername: "Target", targetId: "111", posterId: "2" });
    store.setSinceId("1", "111", "89");
    assert.equal(store.getWatch("1", "111")!.sinceId, "900");
    assert.equal(store.getWatch("2", "111")!.sinceId, null);
    assert.equal(store.listWatches().length, 2);

    store.removeWatch("target");
    assert.equal(store.listWatches().length, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migrates an existing username-keyed watch without losing its watermark", () => {
  const dir = mkdtempSync(join(tmpdir(), "x-mirror-store-"));
  const path = join(dir, "mirror.sqlite");
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE mirror_watches (
      target_username TEXT PRIMARY KEY COLLATE NOCASE, target_id TEXT, poster_id TEXT NOT NULL,
      since_id TEXT, enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
    );
    INSERT INTO mirror_watches VALUES ('Target', NULL, '1', '900', 0, '2026-11-27T02:00:00.000Z');`);
    legacy.close();
    const store = new MirrorStore(path);
    try {
      store.registerWatch({ targetUsername: "target", targetId: "111", posterId: "1" });
      assert.deepEqual(store.listWatches(), [{ targetUsername: "target", targetId: "111", posterId: "1", sinceId: "900", enabled: false }]);
    } finally { store.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("records post results and counts failed attempts", () => {
  const dir = mkdtempSync(join(tmpdir(), "x-mirror-store-"));
  try {
    const store = new MirrorStore(join(dir, "mirror.sqlite"));
    assert.equal(store.postStatus("111", "1", "p1"), undefined);
    store.recordPost("111", "1", "p1", "failed");
    assert.deepEqual(store.postStatus("111", "1", "p1"), { status: "failed", attempts: 1 });
    store.recordPost("111", "1", "p1", "failed");
    assert.equal(store.postStatus("111", "1", "p1")!.attempts, 2);
    store.recordPost("111", "1", "p1", "posted");
    assert.deepEqual(store.postStatus("111", "1", "p1"), { status: "posted", attempts: 0 });
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enqueues, claims and finishes delayed reply jobs", () => {
  const dir = mkdtempSync(join(tmpdir(), "x-mirror-store-"));
  try {
    const store = new MirrorStore(join(dir, "mirror.sqlite"));
    store.enqueueReplyJob({ targetId: "111", tweetId: "10", posterId: "p1", targetUsername: "target", postUrl: "https://x.com/target/status/10", dueAt: 1000 });
    assert.equal(store.dueReplyJobs(999).length, 0);
    assert.equal(store.dueReplyJobs(1000).length, 1);
    const job = store.dueReplyJobs(1000)[0];
    assert.equal(store.claimReplyJob(job), true);
    assert.equal(store.dueReplyJobs(1000).length, 0);
    store.finishReplyJob(job, "failed", "boom", 2000);
    assert.equal(store.dueReplyJobs(1999).length, 0);
    assert.equal(store.dueReplyJobs(2000).length, 1);
    assert.equal(store.listReplyJobs()[0].attempts, 1);
    store.finishReplyJob(job, "done", null);
    assert.equal(store.dueReplyJobs(99999).length, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
