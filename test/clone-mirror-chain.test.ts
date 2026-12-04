/** 验证 clone → mirror 的完整数据链路：克隆结果能直接驱动镜像监控并复制帖子。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AccountStore } from "../src/account-store.ts";
import { MirrorStore } from "../src/mirror-store.ts";
import { X_API_CREDITS_EXIT } from "../src/x-api-circuit.ts";
import { mirrorNewPosts, mirrorTweet, type MirrorTweet } from "../scripts/mirror/mirror-core.ts";
import { createStreamParser } from "../scripts/mirror/mirror-stream.ts";

test("clone result feeds the mirror watch, backfills and then mirrors streamed posts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "x-chain-"));
  try {
    const accounts = new AccountStore(dir);
    const mirrors = new MirrorStore(join(dir, "mirror.sqlite"));

    // 1) clone 完成后的账号记录：cloned + 来源账号 + 关键词。
    accounts.upsert({
      username: "subaccount",
      cloned: true,
      copiedFromUuid: null,
      copiedFromUsername: "jjaibot",
      copiedFromName: "JJ AI Bot",
      copiedAt: new Date().toISOString(),
      keywords: ["AI", "typescript"],
    });
    const clone = accounts.getByUsername("subaccount")!;
    assert.equal(clone.cloned, true);
    assert.equal(clone.copiedFromUsername, "jjaibot");

    // 2) 镜像依据 clone 的来源用户名解析目标并注册监控。
    const targetUsername = clone.copiedFromUsername!;
    const targetId = "1111111111111111111"; // 模拟 users/by 解析结果
    const posterId = "9999999999999999999";
    mirrors.registerWatch({ targetUsername, targetId, posterId });
    const watch = mirrors.getWatch(posterId, targetId)!;
    assert.equal(watch.targetId, targetId);

    // 3) 回填最新 3 条（文本+图片；纯图帖也要复制），并去重。
    const allTweets = [
      { id: "30", text: "post three", images: [] },
      { id: "20", text: "post two", images: ["https://pbs.twimg.com/media/a.jpg"] },
      { id: "10", text: "", images: ["https://pbs.twimg.com/media/b.jpg"] },
      { id: "5", text: "older than 3", images: [] },
    ];
    const posted: { text: string; mediaIds: string[] }[] = [];
    const client = {
      fetchTimeline: async (_tid: string, sinceId?: string) => {
        const tweets = sinceId ? allTweets.filter((t) => BigInt(t.id) > BigInt(sinceId)) : allTweets;
        return { tweets, newestId: tweets[0]?.id ?? sinceId ?? null };
      },
      uploadImage: async (url: string) => ({ media_id: "m_" + url.split("/").pop() }),
      postTweet: async (text, mediaIds) => { posted.push({ text, mediaIds }); return { id: "p_" + text }; },
    };
    const backfill = await mirrorNewPosts({ store: mirrors, watch, client, limit: 3 });
    assert.equal(backfill.posted, 3);
    assert.deepEqual(posted.map((p) => p.text), ["", "post two", "post three"]);
    assert.deepEqual(posted[0].mediaIds, ["m_b.jpg"]);
    assert.deepEqual(posted[1].mediaIds, ["m_a.jpg"]);
    assert.deepEqual(posted[2].mediaIds, []);
    mirrors.setSinceId(posterId, targetId, backfill.newestId!);

    // 重复同步不重发（水位线之后没有新帖）。
    const again = await mirrorNewPosts({ store: mirrors, watch: mirrors.getWatch(posterId, targetId)!, client });
    assert.equal(again.posted, 0);
    assert.equal(again.skipped, 0);

    // 4) 后续监听新帖（stream）→ 复制文本+图片。
    const streamed: MirrorTweet[] = [];
    const parser = createStreamParser((t) => {
      streamed.push({ id: t.id, text: t.text, images: t.mediaKeys.length ? ["https://pbs.twimg.com/media/new.jpg"] : [] });
    });
    parser('{"id":"40","text":"live post","attachments":{"media_keys":["k1"]}}\n');
    assert.equal(streamed.length, 1);

    const outcome = await mirrorTweet({
      store: mirrors, watch: mirrors.getWatch(posterId, targetId)!, tweet: streamed[0],
      postTweet: async (text, mediaIds) => { posted.push({ text, mediaIds }); return { id: "p_live" }; },
      uploadImage: async () => ({ media_id: "m_new" }),
    });
    assert.equal(outcome, "posted");
    assert.equal(posted.at(-1)!.text, "live post");
    assert.deepEqual(posted.at(-1)!.mediaIds, ["m_new"]);

    accounts.close();
    mirrors.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mirror stops after the tweet stream rejects a request for insufficient credits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "x-chain-"));
  mkdirSync(join(dir, ".data"));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url!, "http://127.0.0.1").pathname;
    requests.push(path);
    res.setHeader("Content-Type", "application/json");
    switch (path) {
      case "/api/accounts": res.end(JSON.stringify({ accounts: [{ user: { id: "1" }, scope: "tweet.write media.write" }] })); break;
      case "/api/accounts/1/users/by": res.end(JSON.stringify({ data: [{ id: "111", username: "target" }] })); break;
      case "/api/accounts/1/users/111/tweets": res.end(JSON.stringify({ data: [] })); break;
      default: res.statusCode = 402; res.end(JSON.stringify({ error: "credits depleted" }));
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    await assert.rejects(promisify(execFile)(process.execPath, [resolve("scripts/mirror/mirror-loop.ts"), "target", "1", "--no-reply-scheduler"], {
      cwd: dir,
      env: { ...process.env, PORT: String(port), MIRROR_REQUEST_JITTER_MS: "0", X_API_ENABLED: "true" },
      timeout: 8000,
    }), { code: X_API_CREDITS_EXIT, stderr: /X 推文流 API 额度不足/ });
    assert.deepEqual(requests, ["/api/accounts", "/api/accounts/1/users/by", "/api/accounts/1/users/111/tweets", "/api/accounts/1/stream/tweets"]);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  }
});
