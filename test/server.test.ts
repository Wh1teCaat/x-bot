/** 验证OAuth 授权和本地 API 集成的行为与边界。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { AccountStore } from '../src/account-store.ts';

test("multi-account PKCE, persistence, refresh and follower pagination", async () => {
  let tokenCalls = 0;
  let challenge = "";
  let suspended = false;
  let bitOpen = true;
  let rejectBitDelete = true;
  const bitActions: string[] = [];
  const calls: string[] = [];
  const mock = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    calls.push(url.pathname + url.search);
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/2/oauth2/token") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body);
      assert.equal(
        req.headers.authorization,
        `Basic ${Buffer.from("client:secret").toString("base64")}`,
      );
      if (params.get("grant_type") === "authorization_code") {
        assert.equal(
          createHash("sha256")
            .update(params.get("code_verifier")!)
            .digest("base64url"),
          challenge,
        );
        const id = params.get("code");
        tokenCalls++;
        res.end(
          JSON.stringify({
            access_token: `access${id}`,
            refresh_token: `refresh${id}`,
            expires_in: id === "1" ? 1 : 3600,
            ...(id === "2" ? { scope: "users.read follows.read" } : {}),
          }),
        );
      } else {
        assert.equal(params.get("refresh_token"), "refresh1");
        tokenCalls++;
        res.end(
          JSON.stringify({
            access_token: "new1",
            refresh_token: "rotated1",
            expires_in: 3600,
          }),
        );
      }
    } else if (url.pathname === "/2/users/me") {
      const id = req.headers.authorization === "Bearer access2" ? "2" : "1";
      if (id === '2' && suspended) {
        res.statusCode = 403;
        res.end(JSON.stringify({ errors: [{ code: 64, message: 'Your account is suspended.' }] }));
        return;
      }
      res.end(
        JSON.stringify({
          data: { id, username: `user${id}`, name: `User ${id}` },
        }),
      );
    } else if (url.pathname === "/2/users/search") {
      if (url.searchParams.get('query') === 'أزياء عربية') {
        assert.equal(req.headers.authorization, 'Bearer new1');
        res.end(JSON.stringify({ data: [{ id: '55', username: 'arabFashion' }] }));
        return;
      }
      if (url.searchParams.get("query") === "arab") {
        assert.equal(url.searchParams.get("max_results"), "10");
        assert.match(url.searchParams.get("user.fields")!, /public_metrics/);
        res.end(JSON.stringify({ data: [
          { id: "88", public_metrics: { followers_count: 10000 } },
          { id: "99", description: "مرحبا", location: "Saudi Arabia", public_metrics: { followers_count: 1 } },
        ] }));
        return;
      }
      assert.equal(url.searchParams.get("query"), "python developer");
      assert.equal(url.searchParams.get("max_results"), "10");
      assert.equal(url.searchParams.get("next_token"), "search page 2");
      assert.equal(req.headers.authorization, "Bearer new1");
      assert.match(url.searchParams.get("user.fields")!, /location/);
      res.end(
        JSON.stringify({
          data: [
            { id: "56", username: "example", location: "London, UK" },
            { id: "57", username: "other", location: "Paris" },
            { id: "58", username: "no_location", description: "مرحبا" },
            { id: "59", username: "empty", location: "London" },
            { id: "60", username: "unavailable", location: "London" },
            { id: "61", username: "english", location: "London" },
          ],
          meta: { result_count: 6, next_token: "search page 3" },
        }),
      );
    } else if (/^\/2\/users\/(56|59|60|61)\/tweets$/.test(url.pathname)) {
      assert.equal(url.searchParams.get("max_results"), "10");
      assert.equal(url.searchParams.get("exclude"), "retweets");
      assert.equal(
        url.searchParams.get("tweet.fields"),
        "lang,referenced_tweets",
      );
      if (url.pathname.includes("/56/")) {
        res.end(
          JSON.stringify({
            data: [
              { lang: "ar" },
              { lang: "ar", referenced_tweets: [{ type: "replied_to" }] },
              { lang: "en" },
              { lang: "und" },
            ],
          }),
        );
      } else if (url.pathname.includes("/59/")) {
        res.end(JSON.stringify({ meta: { result_count: 0 } }));
      } else if (url.pathname.includes("/60/")) {
        res.statusCode = 403;
        res.end(JSON.stringify({ title: "Forbidden" }));
      } else {
        res.end(JSON.stringify({ data: [{ lang: "en" }] }));
      }
    } else if (url.pathname === "/2/users/by") {
      if (suspended && req.headers.authorization === 'Bearer access2') {
        res.statusCode = 403;
        res.end(JSON.stringify({ detail: 'The user used for authentication is suspended' }));
        return;
      }
      assert.equal(url.searchParams.get("usernames"), "alice,bob");
      const metrics = url.searchParams.get("user.fields") === "public_metrics"
        ? { public_metrics: { followers_count: 28, following_count: 0 } } : {};
      res.end(JSON.stringify({ data: [{ id: "123", username: "alice", ...metrics }, { id: "124", username: "bob" }] }));
    } else if (url.pathname === "/2/users/1/following" && req.method === "GET") {
      assert.equal(url.searchParams.get("max_results"), "1000");
      res.end(JSON.stringify({ data: [{ id: "111" }], meta: { result_count: 1 } }));
    } else if (url.pathname === "/2/users/1/following") {
      assert.equal(req.method, "POST");
      assert.equal(req.headers.authorization, "Bearer new1");
      let body = "";
      for await (const chunk of req) body += chunk;
      const { target_user_id } = JSON.parse(body);
      if (target_user_id === "402") {
        res.statusCode = 402;
        res.end(JSON.stringify({ detail: "credits depleted" }));
      } else if (target_user_id === "429") {
        res.statusCode = 429;
        res.setHeader("retry-after", "20");
        res.end(JSON.stringify({ title: "Too Many Requests" }));
      } else {
        assert.ok(["123", "124"].includes(target_user_id));
        res.end(JSON.stringify({ data: { following: false, pending_follow: true } }));
      }
    } else if (url.pathname === "/2/users/99/followers") {
      assert.equal(url.searchParams.get("max_results"), "1");
      assert.equal(url.searchParams.get("user.fields"), "connection_status");
      assert.equal(req.headers.authorization, "Bearer new1");
      if (!url.searchParams.has("pagination_token")) {
        res.end(JSON.stringify({ data: [{ id: "111" }], meta: { next_token: "next" } }));
      } else {
        assert.equal(url.searchParams.get("pagination_token"), "next");
        res.end(JSON.stringify({ data: [{ id: "124" }] }));
      }
    } else if (url.pathname === "/2/users/123/followers") {
      assert.equal(url.searchParams.get("max_results"), "500");
      assert.equal(url.searchParams.get("pagination_token"), "next page");
      assert.equal(req.headers.authorization, "Bearer new1");
      const relationship = url.searchParams.get("user.fields");
      assert.ok(relationship === null || relationship === "connection_status");
      res.end(
        JSON.stringify({
          data: [{ id: "42", ...(relationship ? { connection_status: ["followed_by"] } : {}) }],
          meta: { result_count: 1, next_token: "next2" },
        }),
      );
    } else if (url.pathname === "/2/tweets" && req.method === "POST") {
      assert.equal(req.headers.authorization, "Bearer new1");
      let body = "";
      for await (const chunk of req) body += chunk;
      const { text, media } = JSON.parse(body);
      assert.ok(text);
      if (media) assert.deepEqual(media.media_ids, ["1234567890123456789"]);
      res.end(JSON.stringify({ data: { id: "5000", text } }));
    } else if (/^\/2\/dm_conversations\/with\/\d+\/messages$/.test(url.pathname) && req.method === "POST") {
      assert.equal(req.headers.authorization, "Bearer new1");
      let body = "";
      for await (const chunk of req) body += chunk;
      const { text } = JSON.parse(body);
      assert.ok(text);
      const recipient = url.pathname.split("/")[4];
      res.end(JSON.stringify({ data: { dm_conversation_id: `dm-${recipient}`, dm_event_id: `ev-${recipient}`, text } }));
    } else if (url.pathname === "/2/tweets/777") {
      assert.equal(req.headers.authorization, "Bearer new1");
      res.end(JSON.stringify({ data: { id: "777" }, includes: { media: [{ media_key: "k1", type: "photo", url: "https://pbs.twimg.com/media/foo.jpg" }, { media_key: "k2", type: "video" }] } }));
    } else if (url.pathname === '/2/users/666/tweets') {
      res.statusCode = 403;
      res.end(JSON.stringify({ errors: [{ code: 63, message: 'User has been suspended.', resource_id: '666' }] }));
    } else if (url.pathname === '/health') {
      res.end('{}');
    } else if (url.pathname.startsWith('/browser/')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      const params = JSON.parse(body);
      if (url.pathname === '/browser/pids/alive') {
        res.end(JSON.stringify({ success: true, data: bitOpen && params.ids.includes('window2') ? { window2: 1234 } : {} }));
        return;
      }
      bitActions.push(`${url.pathname}/${params.id}`);
      if (url.pathname === '/browser/close') bitOpen = false;
      if (url.pathname === '/browser/delete' && params.id === 'already-gone') {
        res.end(JSON.stringify({ success: false, msg: '服务调用成功，但没有找到相应数据！' }));
        return;
      }
      res.end(JSON.stringify({ success: url.pathname !== '/browser/delete' || !rejectBitDelete }));
    } else if (url.pathname === "/2/users/77/tweets") {
      assert.equal(req.headers.authorization, "Bearer new1");
      assert.equal(url.searchParams.get("max_results"), "100");
      assert.equal(url.searchParams.get("since_id"), "900");
      assert.equal(url.searchParams.get("exclude"), "retweets");
      res.end(JSON.stringify({ data: [{ id: "777", text: "mirror me" }], meta: { newest_id: "777" } }));
    } else if (url.pathname === "/2/tweets/search/stream/rules" && req.method === "GET") {
      assert.equal(req.headers.authorization, "Bearer app-stream-token");
      res.end(JSON.stringify({ data: [] }));
    } else if (url.pathname === "/2/tweets/search/stream/rules" && req.method === "POST") {
      assert.equal(req.headers.authorization, "Bearer app-stream-token");
      res.end(JSON.stringify({ data: [{ id: "r1", value: "from:Alice -is:retweet" }] }));
    } else if (url.pathname === "/2/tweets/search/stream") {
      assert.equal(req.headers.authorization, "Bearer app-stream-token");
      res.write('{"id":"77-9","text":"streamed"}\n');
      res.write("\n");
      res.end('{"id":"77-10","text":"streamed2"}\n');
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const mockPort = (mock.address() as any).port;
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = (probe.address() as any).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const base = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), "x-oauth-test-"));
  const child = spawn(process.execPath, ["src/server.ts"], {
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      X_CLIENT_ID: "client",
      X_CLIENT_SECRET: "secret",
      X_REDIRECT_URI: `${base}/oauth/callback`,
      X_TEST_API_BASE: `http://127.0.0.1:${mockPort}`,
      X_TEST_AUTH_BASE: `http://127.0.0.1:${mockPort}`,
      X_TEST_DATA_DIR: dir,
      X_STREAM_BEARER_TOKEN: "app-stream-token",
      BITBROWSER_API_URL: `http://127.0.0.1:${mockPort}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await Promise.race([
      once(child.stdout!, "data"),
      once(child, "exit").then(() => {
        throw new Error("server exited early");
      }),
    ]);
    const settingsUrl = `${base}/api/settings`;
    assert.equal((await fetch(settingsUrl)).status, 403);
    const settingsHeaders = { 'X-Local-Request': '1', 'Content-Type': 'application/json' };
    const settings = await (await fetch(settingsUrl, { headers: settingsHeaders })).json() as any;
    assert.equal(settings.values.MIRROR_INTERVAL_MS, 60000);
    assert.ok(!JSON.stringify(settings).includes('X_CLIENT_SECRET'));
    const settingsBody = JSON.stringify({ values: { ...settings.values, MIRROR_INTERVAL_MS: 90000 }, revision: settings.revision });
    assert.equal((await fetch(settingsUrl, { method: 'PUT', headers: { ...settingsHeaders, Origin: 'https://untrusted.test' }, body: settingsBody })).status, 403);
    assert.equal((await fetch(settingsUrl, { method: 'PUT', headers: settingsHeaders, body: settingsBody })).status, 200);
    assert.equal((await fetch(settingsUrl, { method: 'PUT', headers: settingsHeaders, body: settingsBody })).status, 400);
    assert.match(readFileSync(join(dir, 'config.toml'), 'utf8'), /90000/);
    const home = await fetch(base);
    assert.equal(home.headers.get("referrer-policy"), "same-origin");
    const csp = home.headers.get("content-security-policy") || "";
    assert.match(csp, /form-action 'self' https:\/\/x\.com(?:;|$)/);

    async function authorize(id: string) {
      const start = await fetch(`${base}/oauth/start`, {
        method: "POST",
        headers: { Origin: base },
        redirect: "manual",
      });
      assert.equal(start.status, 303);
      const location = new URL(start.headers.get("location")!);
      assert.equal(location.searchParams.get("code_challenge_method"), "S256");
      assert.match(location.searchParams.get("scope")!, /offline.access/);
      assert.match(location.searchParams.get("scope")!, /follows.write/);
      assert.match(location.searchParams.get("scope")!, /\bdm\.write\b/);
      challenge = location.searchParams.get("code_challenge")!;
      const state = location.searchParams.get("state")!;
      const callback = await fetch(
        `${base}/oauth/callback?state=${state}&code=${id}`,
        {
          headers: { Cookie: start.headers.get("set-cookie")!.split(";")[0] },
          redirect: "manual",
        },
      );
      assert.equal(callback.status, 303);
      const replay = await fetch(
        `${base}/oauth/callback?state=${state}&code=${id}`,
        { headers: { Cookie: start.headers.get("set-cookie")!.split(";")[0] } },
      );
      assert.equal(replay.status, 400);
    }
    await authorize("1");
    await authorize("2");
    const header = { "X-Local-Request": "1" };
    const accounts = (await (
      await fetch(`${base}/api/accounts`, { headers: header })
    ).json()) as any;
    assert.deepEqual(
      accounts.accounts.map((a: any) => a.user.id),
      ["1", "2"],
    );
    assert.equal(JSON.stringify(accounts).includes("access1"), false);
    assert.equal(JSON.stringify(accounts).includes("access2"), false);

    assert.equal((await fetch(`${base}/console`)).status, 200);
    assert.equal((await fetch(`${base}/api/console`)).status, 403);
    const consoleData = await (await fetch(`${base}/api/console`, { headers: header })).json() as any;
    assert.deepEqual(consoleData.accounts.map(a => a.id), ['1', '2']);
    assert.equal(JSON.stringify(consoleData).includes('access1'), false);
    assert.equal((await fetch(`${base}/api/console/999`, { headers: header })).status, 404);
    assert.equal((await fetch(`${base}/api/console/1?before=bad`, { headers: header })).status, 400);
    const consoleAccount = await (await fetch(`${base}/api/console/1`, { headers: header })).json() as any;
    assert.equal(consoleAccount.accounts.length, 1);
    assert.equal(consoleAccount.accounts[0].id, '1');
    assert.equal((await fetch(base + '/api/console/start-all', { method: 'POST' })).status, 403);
    assert.equal((await fetch(base + '/api/console/start-all', {
      method: 'POST', headers: { ...header, Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: false }),
    })).status, 400);
    const startHeaders = { ...header, Origin: base, "Content-Type": "application/json" };
    assert.equal((await fetch(base + '/api/console/1/stop', { method: 'POST' })).status, 403);
    const stopHeaders = { Origin: base, 'X-Local-Request': '1' };
    assert.equal((await fetch(base + '/api/console/999/stop', { method: 'POST', headers: stopHeaders })).status, 404);
    for (let i = 0; i < 2; i++) {
      const stopped = await fetch(base + '/api/console/1/stop', { method: 'POST', headers: stopHeaders });
      assert.equal(stopped.status, 200);
      assert.equal(((await stopped.json()) as any).stopped, 0);
    }
    assert.equal((await fetch(base + '/api/console/1/start', { method: 'POST' })).status, 403);
    for (const [id, body, expected] of [
      ['999', { confirm: true }, 404],
      ['1', { confirm: false }, 400],
      ['1', { confirm: true, target: 'bad/name' }, 400],
    ] as const) {
      const response = await fetch(base + '/api/console/' + id + '/start', {
        method: 'POST', headers: startHeaders, body: JSON.stringify(body),
      });
      assert.equal(response.status, expected);
    }


    // Cookie 导入页与本地导入接口。
    assert.equal((await fetch(`${base}/cookies`)).status, 200);
    for (const endpoint of ['login-test', 'create-window']) {
      assert.equal((await fetch(`${base}/api/browser/${endpoint}`, { method: 'POST', headers: settingsHeaders, body: '{}' })).status, 404);
    }
    const cookieStatus = await fetch(`${base}/api/cookies`, { headers: header });
    assert.equal(cookieStatus.status, 200);
    assert.equal(((await cookieStatus.json()) as any).accounts.every((item: any) => item.hasCookie === false), true);
    assert.equal((await fetch(`${base}/api/cookies/import`, {
      method: "POST",
      headers: { ...header, Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify([{ accountId: "1", cookie: { auth_token: "a", ct0: "b" } }]),
    })).status, 200);
    const importedCookies = JSON.parse(readFileSync(join(dir, "cookies", "1.json"), "utf8"));
    assert.deepEqual(importedCookies.cookies.map((cookie: any) => cookie.name), ["auth_token", "ct0"]);
    const cookieStatusAgain = await fetch(`${base}/api/cookies`, { headers: header });
    assert.equal(((await cookieStatusAgain.json()) as any).accounts.find((item: any) => item.user.id === "1").hasCookie, true);
    assert.equal((await fetch(`${base}/api/cookies/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([{ accountId: "1", cookie: { auth_token: "a", ct0: "b" } }]),
    })).status, 403);
    const sqlite = readFileSync(join(dir, "accounts.sqlite"));
    for (const secret of ["access1", "refresh1", "refresh2"]) {
      assert.equal(sqlite.includes(Buffer.from(secret)), false);
    }
    const [a, b] = await Promise.all([
      fetch(`${base}/api/accounts/1/me`, { headers: header }),
      fetch(`${base}/api/accounts/1/me`, { headers: header }),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(tokenCalls, 3);
    const followHeaders = { ...header, Origin: base };
    const followPath = `${base}/api/accounts/1/users/123/follow`;
    assert.equal((await fetch(followPath, { method: "POST", headers: header })).status, 403);
    assert.equal((await fetch(followPath, { method: "POST", headers: { Origin: base } })).status, 403);
    assert.equal((await fetch(`${base}/api/accounts/1/users/1/follow`, { method: "POST", headers: followHeaders })).status, 400);
    const noScope = await fetch(`${base}/api/accounts/2/users/123/follow`, { method: "POST", headers: followHeaders });
    assert.equal(noScope.status, 403);
    const scopeError = await noScope.json() as { error: string; code: string };
    assert.match(scopeError.error, /重新授权/);
    assert.equal(scopeError.code, 'follow_api_unavailable');
    const followResponse = await fetch(followPath, { method: "POST", headers: followHeaders });
    assert.equal(followResponse.status, 200);
    assert.equal((await followResponse.json() as any).data.pending_follow, true);
    const beforeCached = calls.length;
    const cached = await fetch(followPath, { method: "POST", headers: followHeaders });
    assert.equal((await cached.json() as any).cached, true);
    assert.equal(calls.length, beforeCached);
    const lookup = await fetch(`${base}/api/accounts/1/users/by?usernames=alice%2Cbob`, { headers: header });
    assert.equal(lookup.status, 200);
    assert.equal(((await lookup.json()) as any).data.length, 2);
    const metrics = await fetch(`${base}/api/accounts/1/users/by?usernames=alice%2Cbob&user.fields=public_metrics`, { headers: header });
    assert.equal(metrics.status, 200);
    assert.deepEqual(((await metrics.json()) as any).data[0].public_metrics, { followers_count: 28, following_count: 0 });
    assert.equal((await fetch(`${base}/api/accounts/1/users/by?usernames=bad%2Fname`, { headers: header })).status, 400);
    const creditsPath = `${base}/api/accounts/1/users/402/follow`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const rejected = await fetch(creditsPath, { method: "POST", headers: followHeaders });
      assert.equal(rejected.status, 402);
      assert.match((await rejected.json() as any).error, /credits depleted/);
    }
    const rateLimited = await fetch(`${base}/api/accounts/1/users/429/follow`, { method: "POST", headers: followHeaders });
    assert.equal(rateLimited.status, 429);
    assert.equal(rateLimited.headers.get("retry-after"), "20");
    const afterLimit = calls.length;
    const againLimited = await fetch(`${base}/api/accounts/1/users/429/follow`, { method: "POST", headers: followHeaders });
    assert.equal(againLimited.status, 429);
    assert.equal(calls.length, afterLimit);
    // 下一次相同接口的请求受熔断保护；模拟冷却期到达再继续后续集成流程。
    const circuitDb = new DatabaseSync(join(dir, 'x-api-circuits.sqlite'));
    circuitDb.prepare("UPDATE x_api_circuits SET next_at=0 WHERE state='open'").run();
    circuitDb.close();
    const autoUrl = `${base}/api/accounts/1/follow-arab-follower`;
    assert.equal((await fetch(autoUrl, { method: "POST", headers: header })).status, 403);
    const callCount = calls.length;
    const autoResponse = await fetch(autoUrl, { method: "POST", headers: followHeaders });
    assert.equal(autoResponse.status, 200);
    const autoResult = await autoResponse.json() as any;
    assert.equal(autoResult.blogger.id, "99");
    assert.equal(autoResult.follower.id, "124");
    assert.equal(autoResult.follow.data.pending_follow, true);
    assert.equal(autoResult.skipped, 1);
    assert.deepEqual(calls.slice(callCount).map((path) => path.split("?")[0]), ["/2/users/1/following", "/2/users/search", "/2/users/99/followers", "/2/users/99/followers", "/2/users/1/following"]);
    const search = await fetch(
      `${base}/api/accounts/1/search?query=python%20developer&next_token=search%20page%202`,
      { headers: header },
    );
    assert.equal(search.status, 200);
    const unfiltered = (await search.json()) as any;
    assert.equal(unfiltered.meta.next_token, "search page 3");
    assert.equal(unfiltered.data.length, 6);
    assert.equal(unfiltered.data[0].id, "58");

    const filtered = await fetch(
      `${base}/api/accounts/1/search?query=python%20developer&next_token=search%20page%202&location=lOnDoN`,
      { headers: header },
    );
    const filteredResult = (await filtered.json()) as any;
    assert.equal(filtered.status, 200);
    assert.deepEqual(
      filteredResult.data.map((user: any) => user.id),
      ["56", "59", "60", "61"],
    );
    assert.deepEqual(filteredResult.local_filter, {
      location: "lOnDoN",
      scanned_count: 6,
      matched_count: 4,
    });
    assert.equal(filteredResult.meta.result_count, 6);
    assert.equal(filteredResult.meta.next_token, "search page 3");
    const languageResponse = await fetch(
      `${base}/api/accounts/1/search?query=python%20developer&next_token=search%20page%202&location=London&language=ar`,
      { headers: header },
    );
    const languageResult = (await languageResponse.json()) as any;
    assert.equal(languageResponse.status, 200);
    assert.deepEqual(
      languageResult.data.map((user: any) => user.id),
      ["56"],
    );
    assert.deepEqual(languageResult.data[0].language_stats, {
      total: 4,
      arabic_posts: 1,
      arabic_replies: 1,
      other_language: 1,
      unknown_language: 1,
    });
    assert.deepEqual(
      languageResult.undetermined.map((item: any) => item.user.id),
      ["59", "60"],
    );
    assert.equal(languageResult.meta.next_token, "search page 3");
    assert.equal(languageResult.local_filter.location_matched_count, 4);
    assert.equal(languageResult.local_filter.language_matched_count, 1);
    assert.equal(
      calls.some((path) => path.startsWith("/2/users/57/tweets")),
      false,
    );

    const languageOnly = await fetch(
      `${base}/api/accounts/1/search?query=python%20developer&next_token=search%20page%202&language=ar`,
      { headers: header },
    );
    const languageOnlyResult = (await languageOnly.json()) as any;
    assert.equal(languageOnly.status, 200);
    assert.equal(languageOnlyResult.local_filter.location_matched_count, 6);
    assert.equal(languageOnlyResult.local_filter.language_matched_count, 1);

    const arabicSearch = await fetch(`${base}/api/accounts/1/search?${new URLSearchParams({ query: 'أزياء عربية' })}`, { headers: header });
    assert.equal(arabicSearch.status, 200);
    assert.equal(((await arabicSearch.json()) as any).data[0].username, 'arabFashion');

    const invalidSearch = await fetch(
      `${base}/api/accounts/1/search?query=%E4%B8%AD%E6%96%87`,
      { headers: header },
    );
    assert.equal(invalidSearch.status, 400);

    const followers = await fetch(
      `${base}/api/accounts/1/users/123/followers?max_results=500&pagination_token=next%20page`,
      { headers: header },
    );
    assert.equal(((await followers.json()) as any).meta.next_token, "next2");
    const followerRelationships = await fetch(
      `${base}/api/accounts/1/users/123/followers?max_results=500&pagination_token=next%20page&user.fields=connection_status`,
      { headers: header },
    );
    assert.deepEqual(((await followerRelationships.json()) as any).data[0].connection_status, ["followed_by"]);
    assert.equal(
      (await fetch(`${base}/api/accounts/1/users/123/followers?max_results=1001`, { headers: header })).status,
      400,
    );
    assert.equal(
      (await fetch(`${base}/api/recommendations`, { headers: header })).status,
      501,
    );
    assert.equal((await fetch(`${base}/api/accounts`)).status, 403);
    assert.equal(
      (
        await fetch(`${base}/oauth/start`, {
          method: "POST",
          headers: { Origin: "https://evil.example" },
        })
      ).status,
      403,
    );
    assert(
      calls.includes(
        "/2/users/123/followers?max_results=500&pagination_token=next+page",
      ),
    );

    // 发帖与目标时间线端点：账号 2 无 tweet.write，账号 1 具备。
    assert.equal((await fetch(`${base}/api/accounts/2/tweets`, { method: "POST", headers: followHeaders, body: JSON.stringify({ text: "mirror me" }) })).status, 403);
    assert.equal((await fetch(`${base}/api/accounts/1/tweets`, { method: "POST", headers: followHeaders, body: JSON.stringify({ text: "" }) })).status, 400);
    assert.equal((await fetch(`${base}/api/accounts/1/tweets`, { method: "POST", headers: followHeaders, body: JSON.stringify({ text: "x".repeat(281) }) })).status, 400);
    assert.equal((await fetch(`${base}/api/accounts/1/tweets`, { method: "POST", headers: followHeaders, body: JSON.stringify({ text: "한".repeat(141) }) })).status, 400);
    const posted = await fetch(`${base}/api/accounts/1/tweets`, { method: "POST", headers: { ...followHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ text: "mirror me" }) });
    assert.equal(posted.status, 200);
    assert.equal(((await posted.json()) as any).data.id, "5000");

    // 私信端点：账号 2 无 dm.write，账号 1 具备。
    const pinUrl = `${base}/api/accounts/1/xchat-pin`;
    assert.equal((await fetch(pinUrl, { method: 'POST', headers: header, body: JSON.stringify({ pin: '4826' }) })).status, 403);
    assert.equal((await fetch(pinUrl, { method: 'POST', headers: followHeaders, body: JSON.stringify({ pin: '123' }) })).status, 400);
    assert.equal((await fetch(pinUrl, { method: 'POST', headers: followHeaders, body: JSON.stringify({ pin: '4826' }) })).status, 200);
    const cookieAccounts = await (await fetch(`${base}/api/cookies`, { headers: header })).json() as any;
    assert.equal(cookieAccounts.accounts.find((a: any) => a.user.id === '1').hasXChatPin, true);
    assert.equal(JSON.stringify(cookieAccounts).includes('4826'), false);
    assert.equal((await fetch(`${base}/api/accounts/2/messages`, { method: "POST", headers: followHeaders, body: JSON.stringify({ recipient_id: "123", text: "hello" }) })).status, 403);
    assert.equal((await fetch(`${base}/api/accounts/1/messages`, { method: "POST", headers: followHeaders, body: JSON.stringify({ recipient_id: "bad", text: "hello" }) })).status, 400);
    assert.equal((await fetch(`${base}/api/accounts/1/messages`, { method: "POST", headers: followHeaders, body: JSON.stringify({ recipient_id: "123", text: "  " }) })).status, 400);
    assert.equal((await fetch(`${base}/api/accounts/1/messages`, { method: "POST", headers: header, body: JSON.stringify({ recipient_id: "123", text: "hello" }) })).status, 403);
    const dm = await fetch(`${base}/api/accounts/1/messages`, { method: "POST", headers: { ...followHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ recipient_id: "123", text: "hello there" }) });
    assert.equal(dm.status, 200);
    assert.equal(((await dm.json()) as any).data.dm_event_id, "ev-123");
    const timeline = await fetch(`${base}/api/accounts/1/users/77/tweets?since_id=900&exclude=retweets`, { headers: header });
    assert.equal(timeline.status, 200);
    assert.equal(((await timeline.json()) as any).data[0].text, "mirror me");
    const streamRes = await fetch(`${base}/api/accounts/1/stream/tweets?username=Alice`, { headers: header });
    assert.equal(streamRes.status, 200);
    const streamBody = await streamRes.text();
    assert.match(streamBody, /streamed/);
    assert.match(streamBody, /streamed2/);
    assert.equal((await fetch(`${base}/api/accounts/2/stream/tweets?username=Alice`, { headers: header })).status, 403);

    // 发帖带媒体、媒体上传校验、单帖媒体查询。
    const postedWithMedia = await fetch(`${base}/api/accounts/1/tweets`, { method: "POST", headers: { ...followHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ text: "with image", media_ids: ["1234567890123456789"] }) });
    assert.equal(postedWithMedia.status, 200);
    assert.equal((await fetch(`${base}/api/accounts/1/tweets`, { method: "POST", headers: followHeaders, body: JSON.stringify({ text: "x", media_ids: ["bad"] }) })).status, 400);
    assert.equal((await fetch(`${base}/api/accounts/2/media`, { method: "POST", headers: followHeaders, body: JSON.stringify({ url: "https://pbs.twimg.com/x.jpg" }) })).status, 403);
    assert.equal((await fetch(`${base}/api/accounts/1/media`, { method: "POST", headers: followHeaders, body: JSON.stringify({ url: "https://evil.example/x.jpg" }) })).status, 400);
    const tweetMedia = await fetch(`${base}/api/accounts/1/tweets/777/media`, { headers: header });
    assert.equal(tweetMedia.status, 200);
    assert.deepEqual(((await tweetMedia.json()) as any).data.images, ["https://pbs.twimg.com/media/foo.jpg"]);

    const browserOrigin = `http://127.0.0.1:${mockPort}`;
    const bindings = { '1': { windowId: 'window2', apiUrl: browserOrigin }, '2': { windowId: 'window1', apiUrl: browserOrigin } };
    writeFileSync(join(dir, 'bitbrowser-bindings.json'), JSON.stringify({ version: 1, accounts: bindings }));
    writeFileSync(join(dir, 'bitbrowser-window-owners.json'), JSON.stringify({ version: 1, windows: { window1: { owner: '1' }, window2: { owner: '2' }, 'already-gone': { owner: '2' } } }));
    writeFileSync(join(dir, 'bitbrowser-pool.json'), JSON.stringify({ version: 1, origin: browserOrigin, slots: [{ id: 'window1' }, { id: 'window2' }] }));
    const usernameUrl = `${base}/api/accounts/by-username/USER2`;
    const lookupBrowser = async () => await (await fetch(`${usernameUrl}/browser-status`, { headers: header })).json() as any;
    assert.equal((await fetch(`${usernameUrl}/browser-status`)).status, 403);
    assert.equal((await fetch(`${base}/api/accounts/by-username/unknown/browser-status`, { headers: header })).status, 404);
    assert.equal((await lookupBrowser()).browserReady, false);
    const savePin = (pin: string | null) => fetch(`${usernameUrl}/xchat-pin`, { method: 'POST', headers: header, body: JSON.stringify({ pin }) });
    assert.equal((await savePin('0042')).status, 200);
    const storedPin = new AccountStore(dir);
    assert.equal(storedPin.getXChatPin('2'), '0042');
    assert.equal(storedPin.getXChatPin('1'), '4826');
    storedPin.close();
    assert.equal((await lookupBrowser()).hasXChatPin, true);
    assert.equal(JSON.stringify(await lookupBrowser()).includes('0042'), false);
    assert.equal((await savePin(null)).status, 200);
    assert.equal((await lookupBrowser()).hasXChatPin, false);

    assert.equal((await fetch(`${base}/api/accounts/1/users/666/tweets`, { headers: header })).status, 403);
    const remove = (id: string, headers = header) => fetch(`${base}/api/console/${id}`, { method: 'DELETE', headers });
    assert.equal((await remove('1')).status, 409);
    suspended = true;
    const rejected = await fetch(`${base}/api/accounts/2/users/by?usernames=alice`, { headers: header });
    assert.equal(rejected.status, 409);
    assert.equal(((await rejected.json()) as any).code, 'account_suspended');
    const callsAfterSuspension = calls.length;
    assert.equal((await fetch(`${base}/api/accounts/2/me`, { headers: header })).status, 409);
    assert.equal(calls.length, callsAfterSuspension);
    assert.equal((await lookupBrowser()).invalid, true);
    assert.equal((await fetch(`${base}/api/console/2/start`, { method: 'POST', headers: startHeaders, body: JSON.stringify({ confirm: true }) })).status, 409);
    assert.equal((await remove('2', {} as typeof header)).status, 403);
    assert.equal((await remove('2')).status, 502);
    assert.equal((await lookupBrowser()).invalid, true);
    rejectBitDelete = false;
    const removed = await remove('2');
    assert.equal(removed.status, 200);
    assert.equal(((await removed.json()) as any).deletedWindows, 1);
    assert.deepEqual(bitActions, ['/browser/close/window2', '/browser/delete/window2', '/browser/delete/window2', '/browser/delete/already-gone']);
    assert.equal((await fetch(`${base}/api/console/2`, { headers: header })).status, 404);
    assert.equal((await fetch(`${base}/api/console/1`, { headers: header })).status, 200);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'bitbrowser-pool.json'), 'utf8')).slots, [{ id: 'window1' }]);
  } finally {
    child.kill();
    mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("cookie-only accounts can start from the console without an OAuth app", async () => {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(done => probe.close(() => done()));
  const base = `http://127.0.0.1:${port}`;
  const cwd = mkdtempSync(join(tmpdir(), "x-cookie-only-test-"));
  const dir = join(cwd, ".data");
  symlinkSync(resolve("scripts"), join(cwd, "scripts"), "dir");
  const child = spawn(process.execPath, [resolve("src/server.ts")], {
    cwd,
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      X_CLIENT_ID: "",
      X_CLIENT_SECRET: "",
      X_REDIRECT_URI: "",
      X_COOKIE_FILE: "",
      X_API_ENABLED: "true",
      X_BROWSER_EXECUTABLE: join(cwd, "missing-chromium"),
      X_TEST_DATA_DIR: dir,
      X_TEST_API_BASE: "http://127.0.0.1:1",
      BITBROWSER_API_URL: "http://127.0.0.1:1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  try {
    await Promise.race([once(child.stdout!, "data"), exited.then(() => { throw new Error("server exited early"); })]);
    const header = { "X-Local-Request": "1" };
    const headers = { ...header, Origin: base, "Content-Type": "application/json" };
    const request = (path: string, body: unknown) => fetch(base + path, {
      method: "POST", headers, body: JSON.stringify(body), redirect: "manual",
    });
    const accountsPage = await (await fetch(base + "/cookies")).text();
    assert.match(accountsPage, /OAuth 授权（可选）/);
    assert.doesNotMatch(accountsPage, /比特浏览器窗口与登录/);
    assert.equal((await request("/oauth/start", {})).status, 503);

    const imported = await request("/api/cookies/import", [
      { name: "auth_token", value: "test-auth-token" }, { name: "ct0", value: "test-ct0" }, { name: "twid", value: "u%3D42" },
    ]);
    assert.equal(imported.status, 200);
    assert.deepEqual(await imported.json(), {
      imported: 1, failed: 0, results: [{ accountId: "42", username: "", ok: true, cookies: 3 }],
    });
    const rejected = await request("/api/cookies/import", { accountId: "42", cookie: { auth_token: "different", ct0: "different", twid: "u=43" } });
    assert.equal((await rejected.json() as any).failed, 1);
    assert.match(readFileSync(join(dir, "cookies", "42.json"), "utf8"), /test-auth-token/);

    const consoleData = await (await fetch(base + "/api/console", { headers: header })).json() as any;
    assert.deepEqual(consoleData.accounts.map(account => [account.id, account.authorized, account.canStart]), [["42", false, true]]);
    const apiAccounts = await (await fetch(base + "/api/accounts", { headers: header })).json() as any;
    assert.deepEqual(apiAccounts.accounts, []);
    assert.equal((await fetch(base + "/api/accounts/42/me", { headers: header })).status, 404);
    const uidStatus = `${base}/api/accounts/42/browser-status`;
    assert.equal((await fetch(uidStatus)).status, 403);
    assert.equal((await fetch(`${base}/api/accounts/43/browser-status`, { headers: header })).status, 404);
    const status = await (await fetch(uidStatus, { headers: header })).json() as any;
    assert.deepEqual(status.user, { id: '42', name: '42', username: '' });
    assert.equal(status.hasCookie, true);
    assert.equal(status.hasXChatPin, false);
    assert.equal((await request("/api/accounts/42/xchat-pin", { pin: "0042" })).status, 200);
    const updatedStatus = await (await fetch(uidStatus, { headers: header })).json() as any;
    assert.equal(updatedStatus.hasXChatPin, true);
    assert.equal(JSON.stringify(updatedStatus).includes('0042'), false);
    assert.equal((await request("/api/console/42/start", { confirm: true })).status, 202);

    const logPath = join(dir, "console-loops", "42.log");
    const deadline = Date.now() + 5000;
    let log = "";
    while (Date.now() < deadline) {
      log = readFileSync(logPath, "utf8");
      if (log.includes("无法连接比特浏览器本地 API")) break;
      await delay(50);
    }
    assert.match(log, /无法连接比特浏览器本地 API/);
    assert.doesNotMatch(log, /未安装 Playwright Chromium|未找到已授权账号/);
    await request("/api/console/42/stop", {});
  } finally {
    child.kill();
    await exited;
    rmSync(cwd, { recursive: true, force: true });
  }
});
