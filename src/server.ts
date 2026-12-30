import twitterText from 'twitter-text';
import { DatabaseSync } from 'node:sqlite';
import { processSnapshot, stopProcessTree } from './process-stop.ts';
import { configSchema, readRuntimeConfig, saveRuntimeConfig } from './runtime-config.ts';
/** 提供本机 OAuth 授权与 X API 代理服务。 */

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { accountIdFromCookie, parseCookieImportPayload, writeCookieFile } from "../scripts/browser/cookie-import.ts";
import { rankUsers } from "./user-ranking.ts";
import { followFirstArabFollower } from "./arab-follow.ts";
import { FollowStore, syncFollowing } from "./follow-store.ts";
import { shouldAutoStartAccountSession, startAccountSession } from "./account-session-manager.ts";
import { startAllConsoleLoops } from "./console-start.ts";
import { readConsole } from "./console-data.ts";
import { AccountStore } from "./account-store.ts";
import { XApiCircuit, rateLimitDelay } from './x-api-circuit.ts';
import { isUserSearchQuery } from './user-search-query.ts';
import { BitWindowInUseError, deleteBitAccountWindows } from '../scripts/browser/bitbrowser-binding.ts';

const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("Invalid PORT");

const origin = `http://127.0.0.1:${port}`;
const authorizationScope = "users.read follows.read follows.write tweet.read tweet.write media.write dm.read dm.write offline.access";
const redirectUri = process.env.X_REDIRECT_URI || `${origin}/oauth/callback`;
const clientId = process.env.X_CLIENT_ID?.trim();
const clientSecret = process.env.X_CLIENT_SECRET;
const oauthConfigError = !clientId || clientId === 'your_client_id'
  ? '使用 OAuth 前，请在 .env 配置 X_CLIENT_ID。'
  : redirectUri !== `${origin}/oauth/callback` ? `X_REDIRECT_URI 必须为 ${origin}/oauth/callback` : null;

// filtered stream 只接受 OAuth 2.0 Application-Only；用账号的 User Context token 会被 X 拒绝（403）。
// 未单独配置时复用 Activity 的 app-only token；两者都没有时由调用方回退 REST 轮询。
const streamBearerToken =
  process.env.X_STREAM_BEARER_TOKEN || process.env.X_ACTIVITY_APP_BEARER_TOKEN;

// The override is restricted to test processes; never point real credentials at a mock.
const apiBase =
  (process.env.NODE_ENV === "test" && process.env.X_TEST_API_BASE) ||
  "https://api.x.com";
const authBase =
  (process.env.NODE_ENV === "test" && process.env.X_TEST_AUTH_BASE) ||
  "https://x.com";
const dataDir =
  (process.env.NODE_ENV === "test" && process.env.X_TEST_DATA_DIR) || ".data";

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const apiCircuitDb = new DatabaseSync(join(dataDir, 'x-api-circuits.sqlite'));
apiCircuitDb.exec('PRAGMA busy_timeout=5000');
const apiCircuit = new XApiCircuit(apiCircuitDb);

type User = { id: string; name: string; username: string };

type Token = {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
};

type Account = {
  user: User;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope?: string;
};

const accountStore = new AccountStore(dataDir);

/** 将账号表记录转换为可用的授权账号；无令牌的记录不对外。 */
function accountFromRecord(record: {
  uuid: string | null;
  name: string | null;
  username: string;
  authenticated: boolean;
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: number | null;
  scope: string | null;
}): Account | undefined {
  if (!record.uuid || !record.authenticated || !record.accessToken) return undefined;
  return {
    user: { id: record.uuid, name: record.name ?? record.username, username: record.username },
    accessToken: record.accessToken,
    refreshToken: record.refreshToken ?? undefined,
    expiresAt: record.expiresAt ?? 0,
    scope: record.scope ?? undefined,
  };
}

/** 保存授权账号的身份与令牌，并标记为已认证。 */
function saveAccount(account: Account) {
  accountStore.upsert({
    uuid: account.user.id,
    name: account.user.name,
    username: account.user.username,
    authenticated: true,
    accessToken: account.accessToken,
    refreshToken: account.refreshToken ?? null,
    expiresAt: account.expiresAt,
    scope: account.scope ?? null,
  });
}

class HttpError extends Error {
  status: number;
  headers: Record<string, string>;
  code?: string;

  /** 携带响应状态和可安全转发的限流头。 */
  constructor(
    status: number,
    message: string,
    headers: Record<string, string> = {},
  ) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

class AccountSuspendedError extends HttpError {
  constructor() { super(409, 'X 账号已被封禁，状态为失效。'); this.code = 'account_suspended'; }
}

function checkAccountSuspension(id: string | undefined, payload: any, self: boolean) {
  if (!id) return;
  const errors = [payload, ...(Array.isArray(payload?.errors) ? payload.errors : [])];
  const suspended = errors.some(error => {
    const message = [error?.detail, error?.message, error?.title, error?.error_description].filter(value => typeof value === 'string').join(' ');
    if (Number(error?.code) === 64 || /\b(?:your|the authenticat(?:ed|ing)) (?:X )?account (?:is|has been) suspended\b/i.test(message)) return true;
    if (/\bthe user used for authentication is suspended\b/i.test(message)) return true;
    if (error?.resource_id && String(error.resource_id) !== id) return false;
    if (!self) return false;
    return Number(error?.code) === 63 || [error?.reason, error?.error, error?.type].some(value => typeof value === 'string' && /(?:^|\/)(?:account[-_]suspended|suspended)$/i.test(value)) ||
      /\b(?:account suspended|(?:account|user) (?:is|has been) suspended)\b/i.test(message);
  });
  if (suspended) {
    accountStore.markSuspended(id);
    throw new AccountSuspendedError();
  }
}

const pending = new Map<string, { verifier: string; expires: number }>();
const refreshing = new Map<string, Promise<Account>>();

/** 为本机页面设置缓存、内容安全策略和基础响应头。 */
function headers(res: ServerResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self' https://x.com; base-uri 'none'; frame-ancestors 'none'",
  );
}

/** 返回 JSON 格式的本地接口响应。 */
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

/** 读取并解析小体积 JSON 请求体。 */
async function readJsonBody(req: IncomingMessage, maxBytes = 4096): Promise<any> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxBytes) throw new HttpError(413, "请求体过大");
  }
  try { return JSON.parse(body || "{}"); }
  catch { throw new HttpError(400, "请求体不是有效的 JSON"); }
}

/** 确保过滤规则存在；规则按应用共享，重复添加由 X 返回错误，故先查询。 */
async function ensureFilterRule(token: string, value: string) {
  const list = await xRequest(`/2/tweets/search/stream/rules`, { headers: { Authorization: `Bearer ${token}` } });
  const exists = Array.isArray(list.data) && list.data.some((rule: { value?: string }) => rule.value === value);
  if (!exists) {
    await xRequest(`/2/tweets/search/stream/rules`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ add: [{ value }] }),
    });
  }
}

/** 打开 X filtered stream 并把推文流透传给客户端；断线或出错时结束响应。 */
async function proxyFilteredStream(res: ServerResponse, username: string) {
  if (!streamBearerToken)
    throw new HttpError(503, "未配置 filtered stream 的 App-Only token（X_STREAM_BEARER_TOKEN 或 X_ACTIVITY_APP_BEARER_TOKEN），已回退 REST 轮询。");
  await ensureFilterRule(streamBearerToken, `from:${username} -is:retweet`);
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once("close", onClose);
  const streamScope = apiCircuit.key('/2/tweets/search/stream', 'GET', `Bearer ${streamBearerToken}`);
  try {
    if (!apiCircuit.allow(streamScope)) throw new HttpError(429, 'X API 熔断冷却中，暂不连接推文流。');
    const streamParams = new URLSearchParams({
      "tweet.fields": "attachments,text,author_id",
      expansions: "attachments.media_keys,author_id",
      "user.fields": "username",
      "media.fields": "type,url,preview_image_url",
    });
    let upstream: Response;
    try { upstream = await fetch(`${apiBase}/2/tweets/search/stream?${streamParams}`, {
      headers: { Authorization: `Bearer ${streamBearerToken}` },
      signal: controller.signal,
    }); } catch (error) { if (!controller.signal.aborted) apiCircuit.failure(streamScope, 503); throw error; }
    if (!upstream.ok || !upstream.body) {
      if (upstream.status === 429 || upstream.status >= 500) apiCircuit.failure(streamScope, upstream.status, rateLimitDelay(upstream.headers));
      else apiCircuit.reject(streamScope);
      const text = await upstream.text().catch(() => "");
      let detail = "";
      try { const payload = JSON.parse(text); detail = String(payload.detail || payload.title || ""); }
      catch { detail = text; }
      throw new HttpError(upstream.status, `无法连接 X 推文流（HTTP ${upstream.status}）${detail ? `：${detail.slice(0, 300)}` : "，请确认 App-Only token 与 API 套餐支持 filtered stream。"}`);
    }
    apiCircuit.success(streamScope);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  } catch (error) {
    if (controller.signal.aborted) return;
    if (!res.headersSent) {
      const e = error instanceof HttpError ? error : new HttpError(502, "无法连接 X 推文流。");
      json(res, e.status, { error: e.message });
    } else {
      res.end();
    }
  } finally {
    res.off("close", onClose);
  }
}

/** 下载 pbs.twimg.com 图片并上传到 X，返回 media_id。 */
async function uploadMedia(account: Account, url: string): Promise<string> {
  let image: Response;
  try { image = await fetch(url, { signal: AbortSignal.timeout(30000) }); }
  catch { throw new HttpError(502, "无法下载图片。"); }
  if (!image.ok) throw new HttpError(502, `图片下载失败（HTTP ${image.status}）。`);
  const type = (image.headers.get("content-type") || "").split(";")[0].toLowerCase();
  if (!["image/jpeg", "image/png", "image/webp"].includes(type)) throw new HttpError(400, "仅支持 jpg/png/webp 图片。");
  const bytes = Buffer.from(await image.arrayBuffer());
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) throw new HttpError(400, "图片为空或超过 5 MB。");
  if (accountStore.isInvalid(account.user.id)) throw new AccountSuspendedError();

  let result: Response;
  const scope = apiCircuit.key('/2/media/upload', 'POST', `Bearer ${account.accessToken}`);
  if (!apiCircuit.allow(scope)) throw new HttpError(429, 'X API 熔断冷却中，暂不上传图片。');
  try {
    result = await fetch(`${apiBase}/2/media/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${account.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ media: bytes.toString("base64"), media_category: "tweet_image", media_type: type }),
      signal: AbortSignal.timeout(60000),
    });
  } catch { apiCircuit.failure(scope, 503); throw new HttpError(502, "无法上传图片到 X。"); }
  const payload: any = await result.json().catch(() => ({}));
  if (!result.ok) {
    if (result.status === 429 || result.status >= 500) apiCircuit.failure(scope, result.status, rateLimitDelay(result.headers));
    else apiCircuit.reject(scope);
    checkAccountSuspension(account.user.id, payload, false);
    const status = [402, 429].includes(result.status) ? result.status : 502;
    throw new HttpError(status, `X 图片上传失败（HTTP ${result.status}）。`);
  }
  apiCircuit.success(scope);
  checkAccountSuspension(account.user.id, payload, false);
  const mediaId = payload.data?.media_id_string ?? payload.data?.id;
  if (!mediaId) throw new HttpError(502, "X 未返回 media_id。");
  return String(mediaId);
}

/** 从请求头中提取指定的 OAuth 状态 Cookie。 */
function cookie(req: IncomingMessage, name: string) {
  return (req.headers.cookie || "")
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

/** 调用 X API，限制超时并转换可安全暴露的错误。 */
async function xRequest(path: string, init: RequestInit = {}, accountId?: string) {
  if (accountId && accountStore.isInvalid(accountId)) throw new AccountSuspendedError();
  let response: Response;
  const scope = apiCircuit.key(path, init.method || 'GET', new Headers(init.headers).get('authorization') || '');
  if (!apiCircuit.allow(scope)) throw new HttpError(429, 'X API 熔断冷却中，暂不发送请求。', { 'retry-after': '900' });

  try {
    response = await fetch(`${apiBase}${path}`, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    apiCircuit.failure(scope, 503);
    const failure = new HttpError(502, "无法连接 X API，请检查网络后重试。");
    if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code)) failure.code = 'follow_api_unavailable';
    throw failure;
  }
  const payload: any = await response.json().catch(() => ({}));

  if (!response.ok) {
    if (response.status === 429 || response.status >= 500) apiCircuit.failure(scope, response.status, rateLimitDelay(response.headers));
    else apiCircuit.reject(scope);
    checkAccountSuspension(accountId, payload, path === '/2/users/me');
    const forwarded: Record<string, string> = {};

    for (const name of [
      "retry-after",
      "x-rate-limit-limit",
      "x-rate-limit-remaining",
      "x-rate-limit-reset",
    ]) {
      const value = response.headers.get(name);
      if (value) forwarded[name] = value;
    }

    // Do not return token endpoint response bodies: they can contain sensitive values.
    const message = path.startsWith("/2/oauth2/")
      ? `X OAuth 请求失败（${response.status}），请检查应用配置或重新授权。`
      : `X API 请求失败（${response.status}）：${String(payload.detail || payload.title || "请检查权限、额度和请求参数").slice(0, 500)}`;
    const error = new HttpError(
      response.status === 429
        ? 429
        : response.status >= 500
          ? 502
          : response.status,
      message,
      forwarded,
    );
    if (response.status === 401 || (response.status === 403 && /\/(?:client-forbidden|unsupported-authentication)$/.test(String(payload.type)))) {
      error.code = 'follow_api_unavailable';
    }
    throw error;
  }

  apiCircuit.success(scope);
  checkAccountSuspension(accountId, payload, path === '/2/users/me');
  return payload;
}

/** 根据应用类型请求 OAuth 令牌并校验结果。 */
async function tokenRequest(params: URLSearchParams, accountId?: string): Promise<Token> {
  if (!clientId || clientId === "your_client_id") throw new HttpError(503, "请在 .env 配置 X_CLIENT_ID。");
  const requestHeaders: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };

  if (clientSecret)
    requestHeaders.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId!)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
  else params.set("client_id", clientId!);

  const result = await xRequest("/2/oauth2/token", {
    method: "POST",
    headers: requestHeaders,
    body: params,
  }, accountId);

  if (
    typeof result.access_token !== "string" ||
    !Number.isFinite(result.expires_in) ||
    result.expires_in <= 0
  )
    throw new HttpError(502, "X 返回了无效的令牌响应。");

  return result;
}

/** 使用用户令牌读取并校验当前授权账号。 */
async function getMe(token: string, accountId?: string): Promise<User> {
  const result = await xRequest("/2/users/me", {
    headers: { Authorization: `Bearer ${token}` },
  }, accountId);

  if (
    !result.data ||
    !/^\d+$/.test(result.data.id) ||
    typeof result.data.username !== "string"
  )
    throw new HttpError(502, "X 返回了无效的用户信息。");

  return result.data;
}

/** 将用户资料与令牌响应整理为可保存的账号记录。 */
function fromToken(user: User, token: Token, previous?: Account): Account {
  return {
    user,
    accessToken: token.access_token,
    refreshToken: token.refresh_token || previous?.refreshToken,
    expiresAt: Date.now() + token.expires_in * 1000,
    scope: token.scope || previous?.scope,
  };
}

/** 获取有效令牌，必要时合并并发刷新请求。 */
async function usableAccount(id: string): Promise<Account> {
  const record = accountStore.getByUuid(id);
  if (record?.invalid) throw new AccountSuspendedError();
  const current = record ? accountFromRecord(record) : undefined;

  if (!current) throw new HttpError(404, "未找到授权账号。");
  if (current.expiresAt > Date.now() + 60_000) return current;
  if (!current.refreshToken)
    throw new HttpError(401, "令牌已过期，请重新授权该账号。");

  let ongoing = refreshing.get(id);
  if (!ongoing) {
    ongoing = (async () => {
      const token = await tokenRequest(
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: current.refreshToken!,
        }),
        id,
      );
      const updated = fromToken(current.user, token, current);
      if (!accountStore.updateTokens(id, updated)) throw new AccountSuspendedError();
      return updated;
    })();

    refreshing.set(id, ongoing);
    ongoing.finally(() => refreshing.delete(id)).catch(() => {});
  }

  return ongoing;
}

const page = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const consolePage = readFileSync(new URL("./console.html", import.meta.url), "utf8");
const consoleLoops = new Map<string, ReturnType<typeof spawn> | null>();
const verifyingAccounts = new Map<string, { child: ReturnType<typeof spawn> | null; cancelled: boolean }>();
const deletingAccounts = new Set<string>();
async function launchConsoleLoop(id: string, target = "") {
  const account = accountStore.getByUuid(id);
  if (account?.invalid) throw new AccountSuspendedError();
  if (!account) throw new HttpError(404, "未找到账号");
  if (verifyingAccounts.has(id))
    throw new HttpError(409, "该账号正在进行安全验证，关闭验证窗口后将自动恢复运行");
  if (consoleLoops.has(id) || readConsole(dataDir, [account]).accounts.some(a => a.status === "running"))
    throw new HttpError(409, "该账号已有任务运行，请勿重复启动");
  if (!hasAccountCookie(id)) throw new HttpError(409, "请先在账号设置导入 Cookie");
  consoleLoops.set(id, null);
  let fd: number | undefined;
  try {
    const dir = join(dataDir, "console-loops");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    fd = openSync(join(dir, id + ".log"), "a", 0o600);
    const child = spawn(process.execPath, ["scripts/loop/flow.ts", id, "--yes",
      ...(target ? ["--target", target] : [])],
      { cwd: process.cwd(), detached: true, stdio: ["ignore", fd, fd] });
    consoleLoops.set(id, child);
    child.once("exit", () => { if (consoleLoops.get(id) === child) consoleLoops.delete(id); });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    return { pid: child.pid, message: "长 loop 已启动，请在账号详情查看进度" };
  } catch (error) {
    consoleLoops.delete(id);
    throw new HttpError(502, "无法启动长 loop：" + (error instanceof Error ? error.message : String(error)));
  } finally { if (fd !== undefined) closeSync(fd); }
}

async function stopConsoleLoop(id: string, includeVerify = true): Promise<number> {
  const pids = new Set<number>();
  const child = consoleLoops.get(id);
  if (child?.pid) pids.add(child.pid);
  if (includeVerify) {
    const verify = verifyingAccounts.get(id);
    if (verify) {
      verify.cancelled = true;
      if (verify.child?.pid) pids.add(verify.child.pid);
    }
  }
  // 服务重启后仍可停止此前启动的 flow；只信任本地记录并复核实际命令。
  const runtimePath = join(dataDir, 'runtime.sqlite');
  if (existsSync(runtimePath)) {
    const db = new DatabaseSync(runtimePath, { readOnly: true });
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_sessions'").get()) {
        const sql = includeVerify
          ? "SELECT pid FROM runtime_sessions WHERE account=? AND worker IN ('flow','verify') AND ended_at IS NULL"
          : "SELECT pid FROM runtime_sessions WHERE account=? AND worker='flow' AND ended_at IS NULL";
        for (const row of db.prepare(sql).all(id)) pids.add(Number(row.pid));
      }
    } finally { db.close(); }
  }
  if (!pids.size) return 0;
  const matcher = includeVerify
    ? new RegExp('(?:^|[/\\s])scripts/loop/(?:flow\\.ts\\s+' + id + '|bitbrowser-login-and-run\\.ts\\s+' + id + '\\s+--verify-only)(?:\\s|$)')
    : new RegExp('(?:^|[/\\s])scripts/loop/flow\\.ts\\s+' + id + '(?:\\s|$)');
  const roots = processSnapshot().filter(row => pids.has(row.pid) && matcher.test(row.command));
  await Promise.all(roots.map(row => stopProcessTree(row.pid, true, { rootGraceMs: 50_000 })));
  return roots.length;
}

async function openVerificationWindow(id: string) {
  const account = accountStore.getByUuid(id);
  if (account?.invalid) throw new AccountSuspendedError();
  if (!account) throw new HttpError(404, "未找到账号");
  if (!hasAccountCookie(id)) throw new HttpError(409, "请先在账号设置导入 Cookie");
  if (verifyingAccounts.has(id)) throw new HttpError(409, "该账号的安全验证窗口已打开，请完成验证后关闭窗口");
  const entry = { child: null as ReturnType<typeof spawn> | null, cancelled: false };
  verifyingAccounts.set(id, entry);
  let fd: number | undefined;
  try {
    await stopConsoleLoop(id, false);
    if (entry.cancelled) throw new HttpError(409, "安全验证已取消");
    const dir = join(dataDir, "console-loops");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    fd = openSync(join(dir, id + ".log"), "a", 0o600);
    const child = spawn(process.execPath, ["scripts/loop/bitbrowser-login-and-run.ts", id, "--verify-only"], {
      cwd: process.cwd(), detached: true, stdio: ["ignore", fd, fd, "ipc"],
    });
    entry.child = child;
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error("打开安全验证窗口超时，请检查比特浏览器状态")), 60_000);
      const cleanup = () => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("error", onError);
        child.off("exit", onExit);
      };
      const onMessage = (message: unknown) => {
        if (message && typeof message === "object" && (message as { verifyReady?: unknown }).verifyReady === true) {
          cleanup();
          resolveReady();
        }
      };
      const onError = (error: Error) => { cleanup(); rejectReady(error); };
      const onExit = (code: number | null) => {
        cleanup();
        rejectReady(new Error(`安全验证窗口启动失败（退出码 ${code ?? 1}），请查看执行日志`));
      };
      child.on("message", onMessage);
      child.once("error", onError);
      child.once("exit", onExit);
    });
    child.unref();
    child.once("exit", code => {
      const current = verifyingAccounts.get(id);
      if (current === entry) verifyingAccounts.delete(id);
      if (entry.cancelled || code !== 0) return;
      setTimeout(() => {
        const latest = accountStore.getByUuid(id);
        if (!latest || latest.invalid || verifyingAccounts.has(id) || deletingAccounts.has(id)) return;
        void launchConsoleLoop(id).catch(error => {
          console.error(`安全验证完成后自动恢复 @${latest.username} 失败：${error instanceof Error ? error.message : String(error)}`);
        });
      }, 1500).unref();
    });
    return { pid: child.pid, message: "已打开安全验证窗口，请在比特浏览器完成验证后手动关闭窗口，关闭后将自动恢复运行" };
  } catch (error) {
    if (verifyingAccounts.get(id) === entry) verifyingAccounts.delete(id);
    if (entry.child?.pid && entry.child.exitCode === null) {
      void stopProcessTree(entry.child.pid, true, { rootGraceMs: 10_000 }).catch(() => {});
    }
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "无法打开安全验证窗口：" + (error instanceof Error ? error.message : String(error)));
  } finally { if (fd !== undefined) closeSync(fd); }
}

function registeredByUsername(username: string) {
  const account = accountStore.getRegisteredByUsername(username);
  if (!account?.uuid) throw new HttpError(404, '未找到账号');
  return { ...account, uuid: account.uuid };
}

function hasAccountCookie(id: string) {
  if (process.env.X_COOKIE_FILE) return existsSync(process.env.X_COOKIE_FILE);
  return ['json', 'txt'].some(ext => existsSync(join(dataDir, 'cookies', `${id}.${ext}`)));
}

function cookieAccountStatus(record: { uuid: string; name: string | null; username: string; scope: string | null; expiresAt: number | null; chromeReady: boolean; invalid: boolean; authenticated: boolean }) {
  return {
    user: { id: record.uuid, name: record.name || record.username || record.uuid, username: record.username },
    authorized: record.authenticated,
    scope: record.scope,
    expiresAt: record.expiresAt,
    chromeReady: record.chromeReady && !record.invalid,
    invalid: record.invalid,
    hasXChatPin: accountStore.hasXChatPin(record.uuid),
    xchatPinBlocked: accountStore.isXChatPinBlocked(record.uuid),
    hasCookie: hasAccountCookie(record.uuid),
  };
}
let autoRunProcess: ReturnType<typeof spawn> | null = null;
const followStore = new FollowStore(join(dataDir, "following.sqlite"));
const runningFollow = new Set<string>();

/** 预留目标状态并发起 API 关注，保留不确定结果以防重复。 */
async function sendFollow(accountId: string, targetId: string, accessToken: string) {
  const previous = followStore.status(accountId, targetId);
  if (previous === "following" || previous === "pending") return { data: { following: previous === "following", pending_follow: previous === "pending" }, cached: true };
  const reservation = followStore.reserveWithDailyLimit(accountId, targetId);
  if (reservation === 'limit') throw new HttpError(409, '该账号最近 24 小时已达到本程序的 400 次关注尝试上限，请稍后再试。');
  if (reservation !== 'reserved') throw new HttpError(409, "关注结果不明确或正在处理中，请先核实。");
  let result;
  try { result = await xRequest(`/2/users/${accountId}/following`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target_user_id: targetId }),
  }, accountId); } catch (error) {
    // Explicit rejections release the target; ambiguous transport and
    // server errors keep the reservation to prevent a duplicate follow.
    if (error instanceof HttpError && ([402, 429].includes(error.status) || ['account_suspended', 'follow_api_unavailable'].includes(error.code))) followStore.clearUncertain(accountId, targetId);
    throw error;
  }
  if (!result.errors?.length && result.data?.pending_follow === true)
    followStore.record(accountId, targetId, "pending");
  else if (!result.errors?.length && result.data?.following === true)
    followStore.record(accountId, targetId, "following");
  return result;
}

const server = createServer(async (req, res) => {
  headers(res);

  try {
    if (req.headers.host !== `127.0.0.1:${port}`)
      throw new HttpError(403, "Invalid host");

    const url = new URL(req.url || "/", origin);

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/cookies")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(page);
      return;
    }

    if (req.method === "GET" && url.pathname === "/console") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(consolePage);
      return;
    }

    if (url.pathname === "/api/settings" && ["GET", "PUT"].includes(req.method || "")) {
      if (req.headers["x-local-request"] !== "1" || (req.headers.origin && req.headers.origin !== origin))
        throw new HttpError(403, "Invalid local request");
      try {
        if (req.method === "GET") json(res, 200, { ...readRuntimeConfig(), schema: configSchema });
        else {
          const body = await readJsonBody(req, 32768);
          json(res, 200, saveRuntimeConfig(body.values, body.revision));
        }
      } catch (error) { throw new HttpError(400, error.message); }
      return;
    }

    if (req.method === "POST" && url.pathname === "/oauth/start") {
      if (req.headers.origin !== origin)
        throw new HttpError(403, "Invalid origin");

      if (oauthConfigError) throw new HttpError(503, oauthConfigError);
      for (const [state, item] of pending)
        if (item.expires < Date.now()) pending.delete(state);
      if (pending.size >= 100)
        throw new HttpError(429, "待完成的授权过多，请稍后重试。");

      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      pending.set(state, { verifier, expires: Date.now() + 10 * 60_000 });
      const challenge = createHash("sha256")
        .update(verifier)
        .digest("base64url");
      const query = new URLSearchParams({
        response_type: "code",
        client_id: clientId!,
        redirect_uri: redirectUri,
        scope: authorizationScope,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
      });

      res.setHeader(
        "Set-Cookie",
        `oauth_${state}=${state}; HttpOnly; SameSite=Lax; Path=/oauth/callback; Max-Age=600`,
      );
      res.writeHead(303, {
        Location: `${authBase}/i/oauth2/authorize?${query}`,
      });
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/oauth/callback") {
      const state = url.searchParams.get("state") || "";
      if (!/^[A-Za-z0-9_-]{43}$/.test(state))
        throw new HttpError(400, "无效的授权状态。");

      const attempt = pending.get(state);
      pending.delete(state);

      res.setHeader(
        "Set-Cookie",
        `oauth_${state}=; HttpOnly; SameSite=Lax; Path=/oauth/callback; Max-Age=0`,
      );
      if (
        !attempt ||
        attempt.expires < Date.now() ||
        cookie(req, `oauth_${state}`) !== state
      )
        throw new HttpError(400, "授权已过期或状态不匹配，请重新开始。");

      if (url.searchParams.has("error"))
        throw new HttpError(400, "X 授权未完成，请重新尝试。");
      const code = url.searchParams.get("code");
      if (!code) throw new HttpError(400, "缺少授权码。");

      const token = await tokenRequest(
        new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          code_verifier: attempt.verifier,
        }),
      );
      // OAuth permits omitting scope when it is identical to the requested scope.
      token.scope ??= authorizationScope;
      const user = await getMe(token.access_token);
      saveAccount(fromToken(user, token));

      // 测试环境只验证授权，不启动真实浏览器或关注任务。
      if (!accountStore.isInvalid(user.id) && shouldAutoStartAccountSession(token.scope || "", { nodeEnv: process.env.NODE_ENV, setting: process.env.X_AUTO_START_LOOP })) {
        try { await startAccountSession(user); }
        catch (error) { console.error(`已授权但无法启动账号会话：${error instanceof Error ? error.message : String(error)}`); }
      }

      res.writeHead(303, { Location: "/" });
      res.end();
      return;
    }

    const autoFollowMatch = url.pathname.match(/^\/api\/accounts\/(\d{1,19})\/follow-arab-follower$/);
    if (req.method === "POST" && autoFollowMatch) {
      if (req.headers.origin !== origin || req.headers["x-local-request"] !== "1")
        throw new HttpError(403, "Invalid local request");
      const accountId = autoFollowMatch[1];
      if (runningFollow.has(accountId)) throw new HttpError(409, "该账号的关注任务正在运行。");
      runningFollow.add(accountId);
      try {
        const account = await usableAccount(accountId);
        if (!account.scope?.split(/\s+/).includes("follows.write"))
          throw new HttpError(403, "账号缺少关注权限，请重新授权并授予关注权限。");
        const authHeaders = { Authorization: `Bearer ${account.accessToken}` };
        let sync;
        try {
          sync = await syncFollowing(followStore, accountId, (token) => {
            const params = new URLSearchParams({ max_results: "1000" });
            if (token) params.set("pagination_token", token);
            return xRequest(`/2/users/${accountId}/following?${params}`, { headers: authHeaders }, accountId);
          });
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(502, error instanceof Error ? error.message : "同步已关注列表失败。");
        }
        const params = new URLSearchParams({ query: "arab", max_results: "10", "user.fields": "description,location,public_metrics,verified" });
        const result = await followFirstArabFollower(accountId, {
          search: () => xRequest(`/2/users/search?${params}`, { headers: authHeaders }, accountId),
          followers: (id, nextToken) => {
            const followerParams = new URLSearchParams({ max_results: "1", "user.fields": "connection_status" });
            if (nextToken) followerParams.set("pagination_token", nextToken);
            return xRequest(`/2/users/${id}/followers?${followerParams}`, { headers: authHeaders }, accountId);
          },
          knownStatus: (id) => followStore.status(accountId, id),
          follow: async (id) => {
            try {
              return await sendFollow(accountId, id, account.accessToken);
            } catch (error) {
              if (error instanceof AccountSuspendedError) throw error;
              if (error instanceof HttpError)
                throw new HttpError(error.status, `关注粉丝 ${id} 时出错：${error.message}；重试前请先检查关注状态。`, error.headers);
              throw error;
            }
          },
        });
        json(res, 200, { ...result, following_sync: sync });
      } finally {
        runningFollow.delete(accountId);
      }
      return;
    }

    const followMatch = url.pathname.match(
      /^\/api\/accounts\/(\d{1,19})\/users\/(\d{1,19})\/follow$/,
    );
    if (req.method === "POST" && followMatch) {
      if (req.headers.origin !== origin || req.headers["x-local-request"] !== "1")
        throw new HttpError(403, "Invalid local request");
      const [, accountId, targetId] = followMatch;
      if (accountId === targetId) throw new HttpError(400, "不能关注自己的账号。");
      if (runningFollow.has(accountId)) throw new HttpError(409, "该账号的关注任务正在运行。");
      runningFollow.add(accountId);
      try {
        const account = await usableAccount(accountId).catch(error => {
          // Refresh and permission checks happen before the follow is sent.
          if (error instanceof HttpError && [400, 401, 403, 502].includes(error.status)) error.code = 'follow_api_unavailable';
          throw error;
        });
        if (!account.scope?.split(/\s+/).includes("follows.write"))
          throw Object.assign(new HttpError(403, "账号缺少关注权限，请重新授权并授予关注权限。"), { code: 'follow_api_unavailable' });
        const result = await sendFollow(accountId, targetId, account.accessToken);
        json(res, 200, result);
      } finally {
        runningFollow.delete(accountId);
      }
      return;
    }

    const usernameMatch = url.pathname.match(/^\/api\/accounts\/by-username\/([A-Za-z0-9_]{1,15})\/(browser-status|xchat-pin)$/);
    const pinMatch = url.pathname.match(/^\/api\/accounts\/(\d{1,19})\/xchat-pin$/);
    if (req.method === 'POST' && (pinMatch || usernameMatch?.[2] === 'xchat-pin')) {
      if (req.headers['x-local-request'] !== '1' || (req.headers.origin && req.headers.origin !== origin) || (!usernameMatch && req.headers.origin !== origin)) throw new HttpError(403, 'Invalid local request');
      const { pin } = await readJsonBody(req);
      if (pin !== null && (typeof pin !== 'string' || !/^\d{4}$/.test(pin))) throw new HttpError(400, 'PIN 必须是四位数字');
      const id = pinMatch ? pinMatch[1] : registeredByUsername(usernameMatch![1]).uuid;
      if (!accountStore.setXChatPin(id, pin)) throw new HttpError(404, '未找到账号');
      json(res, 200, { hasXChatPin: pin !== null });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/cookies/import") {
      if (req.headers["x-local-request"] !== "1" || (req.headers.origin && req.headers.origin !== origin))
        throw new HttpError(403, "Invalid local request");
      const body = await readJsonBody(req, 1_000_000);
      let entries;
      try { entries = parseCookieImportPayload(body); }
      catch (error) { throw new HttpError(400, error instanceof Error ? error.message : "cookie 导入格式无效"); }
      const results = [];
      for (const entry of entries) {
        try {
          const cookieId = accountIdFromCookie(entry.cookie);
          const named = entry.username ? accountStore.getRegisteredByUsername(entry.username) : undefined;
          const id = entry.accountId || cookieId || named?.uuid;
          if (!id) throw new Error("请提供账号 ID，或导入含 twid 的 Cookie");
          if (named && named.uuid !== id && !entry.accountId) throw new Error("用户名与 Cookie 中的账号 ID 不一致");
          const account = accountStore.getByUuid(id);
          if (account?.invalid) throw new AccountSuspendedError();
          const username = account?.username || entry.username || "";
          if (!username && !cookieId) throw new Error("请提供 X 用户名，或导入含 twid 的 Cookie");
          const written = writeCookieFile(dataDir, id, entry.cookie);
          if (!account) accountStore.upsert({ uuid: id, username });
          else if (username) accountStore.setBrowserUsername(id, username);
          accountStore.setBrowserReady(id, false);
          results.push({ accountId: id, username, ok: true, cookies: written.count });
        } catch (error) {
          results.push({ accountId: entry.accountId, username: entry.username, ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      json(res, 200, { imported: results.filter((item) => item.ok).length, failed: results.filter((item) => !item.ok).length, results });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/console/start-all") {
      if (req.headers.origin !== origin || req.headers["x-local-request"] !== "1")
        throw new HttpError(403, "Invalid local request");
      const body = await readJsonBody(req);
      if (body.confirm !== true) throw new HttpError(400, "请确认启动所有账号");
      const results = await startAllConsoleLoops(accountStore.list(), id => launchConsoleLoop(id));
      const count = (status: string) => results.filter(item => item.status === status).length;
      json(res, 202, { results, message: `已启动 ${count("started")} 个，跳过 ${count("skipped")} 个，失败 ${count("failed")} 个` });
      return;
    }

    const deleteAccountMatch = url.pathname.match(/^\/api\/console\/(\d{1,19})$/);
    if (req.method === 'DELETE' && deleteAccountMatch) {
      if (req.headers['x-local-request'] !== '1' || (req.headers.origin && req.headers.origin !== origin)) throw new HttpError(403, 'Invalid local request');
      const id = deleteAccountMatch[1];
      const account = accountStore.getByUuid(id);
      if (!account) throw new HttpError(404, '未找到账号');
      if (!account.invalid) throw new HttpError(409, '只能删除失效账号');
      if (deletingAccounts.has(id)) throw new HttpError(409, '该账号正在删除');
      deletingAccounts.add(id);
      try {
        await stopConsoleLoop(id);
        const deletedWindows = await deleteBitAccountWindows(id, dataDir).catch(error => {
          throw new HttpError(error instanceof BitWindowInUseError ? 409 : 502, `窗口清理失败：${error.message}`);
        });
        accountStore.deleteInvalid(id);
        json(res, 200, { deletedWindows, message: `已删除 @${account.username}，清理 ${deletedWindows} 个窗口` });
      } finally { deletingAccounts.delete(id); }
      return;
    }

    const stopLoopMatch = url.pathname.match(/^\/api\/console\/(\d{1,19})\/stop$/);
    if (req.method === "POST" && stopLoopMatch) {
      if (req.headers.origin !== origin || req.headers["x-local-request"] !== "1")
        throw new HttpError(403, "Invalid local request");
      const id = stopLoopMatch[1];
      if (!accountStore.getByUuid(id)) throw new HttpError(404, "未找到账号");
      const stopped = await stopConsoleLoop(id);
      json(res, 200, { message: stopped ? "账号任务已停止，队列和断点已保留" : "账号没有可停止的长 loop", stopped });
      return;
    }

    const verifyLoopMatch = url.pathname.match(/^\/api\/console\/(\d{1,19})\/verify$/);
    if (req.method === "POST" && verifyLoopMatch) {
      if (req.headers.origin !== origin || req.headers["x-local-request"] !== "1")
        throw new HttpError(403, "Invalid local request");
      const id = verifyLoopMatch[1];
      json(res, 200, await openVerificationWindow(id));
      return;
    }

    const startLoopMatch = url.pathname.match(/^\/api\/console\/(\d{1,19})\/start$/);
    if (req.method === "POST" && startLoopMatch) {
      if (req.headers.origin !== origin || req.headers["x-local-request"] !== "1")
        throw new HttpError(403, "Invalid local request");
      const id = startLoopMatch[1];
      const account = accountStore.getByUuid(id);
      if (account?.invalid) throw new AccountSuspendedError();
      if (!account) throw new HttpError(404, "未找到账号");
      const body = await readJsonBody(req);
      const target = typeof body.target === "string" ? body.target.trim().replace(/^@/, "") : "";
      if (target && !/^[A-Za-z0-9_]{1,15}$/.test(target)) throw new HttpError(400, "目标用户名无效");
      if (body.confirm !== true) throw new HttpError(400, "请确认启动长 loop");
      json(res, 202, await launchConsoleLoop(id, target));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/loop/auto") {
      if (req.headers["x-local-request"] !== "1" || (req.headers.origin && req.headers.origin !== origin))
        throw new HttpError(403, "Invalid local request");
      if (autoRunProcess && autoRunProcess.exitCode === null)
        throw new HttpError(409, "自动任务正在运行");
      const body = await readJsonBody(req);
      const blogger = typeof body.blogger === "string" ? body.blogger.trim().replace(/^@/, "") : "";
      if (blogger && !/^[A-Za-z0-9_]{1,15}$/.test(blogger)) throw new HttpError(400, "博主用户名无效");
      if (body.language && body.language !== "ar") throw new HttpError(400, "目前仅支持 language=ar");
      const language = body.language === "ar" ? "ar" : null;
      const evaluate = body.evaluate === true;
      const yes = body.yes === true;
      const args = [
        "scripts/loop/auto-run.ts",
        ...(blogger ? ["--blogger", blogger] : []),
        ...(language ? ["--language", language] : []),
        ...(evaluate ? ["--evaluate"] : []),
        ...(yes ? ["--yes"] : []),
      ];
      const logPath = join(dataDir, "auto-run.log");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const fd = openSync(logPath, "a", 0o600);
      try {
        const child = spawn(process.execPath, args, { cwd: process.cwd(), detached: true, stdio: ["ignore", fd, fd] });
        child.unref();
        autoRunProcess = child;
        child.once("exit", () => { if (autoRunProcess === child) autoRunProcess = null; });
        json(res, 202, { pid: child.pid, log: logPath });
      } catch (error) {
        throw new HttpError(502, `无法启动自动任务：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        closeSync(fd);
      }
      return;
    }

    const postTweetMatch = url.pathname.match(/^\/api\/accounts\/(\d{1,19})\/tweets$/);
    if (req.method === "POST" && postTweetMatch) {
      if (req.headers.origin !== origin || req.headers["x-local-request"] !== "1")
        throw new HttpError(403, "Invalid local request");
      const account = await usableAccount(postTweetMatch[1]);
      if (!account.scope?.split(/\s+/).includes("tweet.write"))
        throw new HttpError(403, "账号缺少发帖权限，请重新授权并授予 tweet.write 权限。");
      const { text, media_ids } = await readJsonBody(req);
      if (typeof text !== "string")
        throw new HttpError(400, "text 必须是字符串。");
      let mediaIds: string[] = [];
      if (media_ids !== undefined) {
        if (!Array.isArray(media_ids) || media_ids.length > 4 || media_ids.some((id: unknown) => typeof id !== "string" || !/^\d{1,19}$/.test(id)))
          throw new HttpError(400, "media_ids 必须是不超过 4 个的数字 ID。");
        mediaIds = media_ids;
      }
      const trimmed = text.trim();
      if ((!trimmed && !mediaIds.length) || twitterText.parseTweet(trimmed).weightedLength > 280)
        throw new HttpError(400, "text 必须为 1–280 字符，或提供图片。");
      const body: Record<string, unknown> = { text: trimmed };
      if (mediaIds.length) body.media = { media_ids: mediaIds };
      const result = await xRequest("/2/tweets", {
        method: "POST",
        headers: { Authorization: `Bearer ${account.accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }, account.user.id);
      json(res, 200, result);
      return;
    }

    const dmMatch = url.pathname.match(/^\/api\/accounts\/(\d{1,19})\/messages$/);
    if (req.method === "POST" && dmMatch) {
      if (req.headers.origin !== origin || req.headers["x-local-request"] !== "1")
        throw new HttpError(403, "Invalid local request");
      const account = await usableAccount(dmMatch[1]);
      if (!account.scope?.split(/\s+/).includes("dm.write")) {
        throw Object.assign(new HttpError(403, "账号缺少私信权限，请重新授权并授予 dm.write 权限。"), { code: 'dm_api_unavailable' });
      }
      const { recipient_id, text } = await readJsonBody(req);
      if (typeof recipient_id !== "string" || !/^\d{1,19}$/.test(recipient_id))
        throw new HttpError(400, "recipient_id 必须是数字 ID。");
      if (typeof text !== "string" || !text.trim() || text.length > 10000)
        throw new HttpError(400, "text 必须为 1–10000 字符。");
      const result = await xRequest(`/2/dm_conversations/with/${recipient_id}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${account.accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: text.trim() }),
      }, account.user.id);
      json(res, 200, result);
      return;
    }

    const uploadMediaMatch = url.pathname.match(/^\/api\/accounts\/(\d{1,19})\/media$/);
    if (req.method === "POST" && uploadMediaMatch) {
      if (req.headers.origin !== origin || req.headers["x-local-request"] !== "1")
        throw new HttpError(403, "Invalid local request");
      const account = await usableAccount(uploadMediaMatch[1]);
      if (!account.scope?.split(/\s+/).includes("media.write"))
        throw new HttpError(403, "账号缺少媒体上传权限，请重新授权并授予 media.write 权限。");
      const { url: imageUrl } = await readJsonBody(req);
      if (typeof imageUrl !== "string" || !/^https:\/\/pbs\.twimg\.com\//.test(imageUrl))
        throw new HttpError(400, "url 必须是 pbs.twimg.com 的图片地址。");
      const mediaId = await uploadMedia(account, imageUrl);
      json(res, 200, { data: { media_id: mediaId } });
      return;
    }

    if (req.method !== "GET" || !url.pathname.startsWith("/api/"))
      throw new HttpError(404, "Not found");
    if (req.headers["x-local-request"] !== "1")
      throw new HttpError(403, "Missing local request header");

    const uidMatch = url.pathname.match(/^\/api\/accounts\/(\d{1,19})\/browser-status$/);
    if (uidMatch || usernameMatch?.[2] === 'browser-status') {
      const account = uidMatch ? accountStore.getByUuid(uidMatch[1]) : registeredByUsername(usernameMatch![1]);
      if (!account?.uuid) throw new HttpError(404, '未找到账号');
      const status = cookieAccountStatus({ ...account, uuid: account.uuid });
      json(res, 200, { ...status, browserReady: status.chromeReady });
      return;
    }

    if (url.pathname === "/api/console" || url.pathname.startsWith("/api/console/")) {
      const id = url.pathname === '/api/console' ? undefined : url.pathname.slice('/api/console/'.length);
      const accounts = accountStore.list();
      if (id && (!/^\d{1,19}$/.test(id) || !accounts.some(a => a.uuid === id))) throw new HttpError(404, '未找到账号');
      const before = url.searchParams.get('before');
      if (before !== null && (!/^\d{1,15}$/.test(before) || Number(before) < 1)) throw new HttpError(400, '日志分页参数无效');
      json(res, 200, readConsole(dataDir, accounts, { hasCookie: hasAccountCookie, accountId: id, before: before ? Number(before) : undefined }));
      return;
    }

    if (url.pathname === "/api/accounts") {
      json(res, 200, {
        accounts: accountStore.list().flatMap((record) => {
          const account = record.invalid ? undefined : accountFromRecord(record);
          return account ? [{
            user: account.user,
            expiresAt: account.expiresAt,
            scope: account.scope,
            refreshable: Boolean(account.refreshToken),
          }] : [];
        }),
      });
      return;
    }

    if (url.pathname === "/api/cookies") {
      const accounts = accountStore.list().flatMap(record => record.uuid ? [cookieAccountStatus({ ...record, uuid: record.uuid })] : []);
      json(res, 200, { accounts });
      return;
    }

    if (url.pathname === "/api/recommendations")
      throw new HttpError(501, "X 公开 API 未提供与页面“推荐关注”等价的接口。");

    const lookup = url.pathname.match(/^\/api\/accounts\/(\d{1,19})\/users\/by$/);
    if (lookup) {
      const names = (url.searchParams.get("usernames") || "").split(",");
      if (!names.length || names.length > 100 || names.some(name => !/^[A-Za-z0-9_]{1,15}$/.test(name)))
        throw new HttpError(400, "用户名必须为 1–100 个有效的 X 用户名。");
      const account = await usableAccount(lookup[1]);
      if (!account.scope?.split(/\s+/).includes("users.read")) throw new HttpError(403, "账号缺少用户读取权限，请重新授权。");
      const params = new URLSearchParams({ usernames: names.join(",") });
      if (url.searchParams.get("user.fields") === "public_metrics") params.set("user.fields", "public_metrics");
      const result = await xRequest(`/2/users/by?${params}`, { headers: { Authorization: `Bearer ${account.accessToken}` } }, account.user.id);
      json(res, 200, result); return;
    }

    const timeline = url.pathname.match(/^\/api\/accounts\/(\d{1,19})\/users\/(\d{1,19})\/tweets$/);
    if (timeline) {
      const account = await usableAccount(timeline[1]);
      if (!account.scope?.split(/\s+/).includes("users.read")) throw new HttpError(403, "账号缺少用户读取权限，请重新授权。");
      const maxResults = url.searchParams.get("max_results") ?? "100";
      if (!/^\d+$/.test(maxResults) || Number(maxResults) < 1 || Number(maxResults) > 100) throw new HttpError(400, "max_results 必须是 1 到 100 的整数。");
      const params = new URLSearchParams({ max_results: maxResults });
      const sinceId = url.searchParams.get("since_id");
      if (sinceId) {
        if (!/^\d{1,19}$/.test(sinceId)) throw new HttpError(400, "since_id 无效");
        params.set("since_id", sinceId);
      }
      const exclude = url.searchParams.get("exclude");
      if (exclude) params.set("exclude", exclude);
      const fields = url.searchParams.get("tweet.fields");
      if (fields) params.set("tweet.fields", fields);
      const expansions = url.searchParams.get("expansions");
      if (expansions) params.set("expansions", expansions);
      const mediaFields = url.searchParams.get("media.fields");
      if (mediaFields) params.set("media.fields", mediaFields);
      const result = await xRequest(`/2/users/${timeline[2]}/tweets?${params}`, { headers: { Authorization: `Bearer ${account.accessToken}` } }, account.user.id);
      json(res, 200, result); return;
    }

    const tweetMedia = url.pathname.match(/^\/api\/accounts\/(\d{1,19})\/tweets\/(\d{1,19})\/media$/);
    if (tweetMedia) {
      const account = await usableAccount(tweetMedia[1]);
      if (!account.scope?.split(/\s+/).includes("tweet.read")) throw new HttpError(403, "账号缺少读取推文权限，请重新授权。");
      const params = new URLSearchParams({ "tweet.fields": "attachments", expansions: "attachments.media_keys", "media.fields": "type,url,preview_image_url" });
      const result = await xRequest(`/2/tweets/${tweetMedia[2]}?${params}`, { headers: { Authorization: `Bearer ${account.accessToken}` } }, account.user.id);
      const images = (result.includes?.media || [])
        .filter((m: { type?: string; url?: string }) => m.type === "photo" && typeof m.url === "string")
        .map((m: { url: string }) => m.url);
      json(res, 200, { data: { images } });
      return;
    }

    const stream = url.pathname.match(/^\/api\/accounts\/(\d{1,19})\/stream\/tweets$/);
    if (stream) {
      const account = await usableAccount(stream[1]);
      if (!account.scope?.split(/\s+/).includes("tweet.read")) throw new HttpError(403, "账号缺少读取推文权限，请重新授权。");
      const username = url.searchParams.get("username");
      if (!username || !/^[A-Za-z0-9_]{1,15}$/.test(username)) throw new HttpError(400, "username 无效");
      await proxyFilteredStream(res, username);
      return;
    }

    const match = url.pathname.match(
      /^\/api\/accounts\/(\d+)\/(me|search|users\/(\d+)\/followers)$/,
    );
    if (!match) throw new HttpError(404, "Not found");

    if (match[2] === "search") {
      const query = (url.searchParams.get("query") || "").trim();
      if (!isUserSearchQuery(query)) {
        throw new HttpError(
          400,
          "搜索词需为 1–50 个字符，可使用英文字母、阿拉伯字母及附标、数字、空格、下划线或单引号。",
        );
      }

      const location = (url.searchParams.get("location") || "").trim();
      if (location.length > 100) {
        throw new HttpError(400, "地区筛选文字不能超过 100 个字符。");
      }

      const language = url.searchParams.get("language") || "";
      if (language && language !== "ar") {
        throw new HttpError(400, "目前仅支持阿拉伯语筛选（ar）。");
      }
      const account = await usableAccount(match[1]);
      const params = new URLSearchParams({
        query,
        max_results: "10",
        "user.fields": "description,location,public_metrics,verified",
      });
      const nextToken = url.searchParams.get("next_token");
      if (nextToken) params.set("next_token", nextToken);

      const result = await xRequest(`/2/users/search?${params}`, {
        headers: { Authorization: `Bearer ${account.accessToken}` },
      }, account.user.id);
      if (location || language) {
        const users = Array.isArray(result.data) ? result.data : [];
        const matchingUsers = location
          ? users.filter(
              (user: { location?: unknown }) =>
                typeof user.location === "string" &&
                user.location.toLowerCase().includes(location.toLowerCase()),
            )
          : users;

        if (language) {
          const matched: any[] = [];
          const unknown: any[] = [];
          let examined = 0;
          let stopReason = "";

          for (const user of matchingUsers) {
            if (stopReason) {
              unknown.push({ user, reason: stopReason });
              continue;
            }
            if (typeof user.id !== "string" || !/^\d{1,19}$/.test(user.id)) {
              unknown.push({ user, reason: "用户 ID 无效" });
              continue;
            }

            const postParams = new URLSearchParams({
              max_results: "10",
              exclude: "retweets",
              "tweet.fields": "lang,referenced_tweets",
            });
            try {
              const timeline = await xRequest(
                `/2/users/${user.id}/tweets?${postParams}`,
                {
                  headers: { Authorization: `Bearer ${account.accessToken}` },
                },
                account.user.id,
              );
              examined++;
              const posts = Array.isArray(timeline.data) ? timeline.data : [];
              const stats = {
                total: posts.length,
                arabic_posts: 0,
                arabic_replies: 0,
                other_language: 0,
                unknown_language: 0,
              };
              for (const post of posts) {
                if (post.lang === "ar") {
                  const references =
                    post.referenced_tweets || post.referenced_posts || [];
                  if (
                    Array.isArray(references) &&
                    references.some(
                      (ref: { type?: string }) => ref.type === "replied_to",
                    )
                  ) {
                    stats.arabic_replies++;
                  } else {
                    stats.arabic_posts++;
                  }
                } else if (
                  typeof post.lang === "string" &&
                  post.lang &&
                  post.lang !== "und"
                ) {
                  stats.other_language++;
                } else {
                  stats.unknown_language++;
                }
              }
              const candidate = {
                ...user,
                language_stats: stats,
                timeline_has_more: Boolean(timeline.meta?.next_token),
              };
              if (stats.arabic_posts + stats.arabic_replies > 0) {
                matched.push(candidate);
              } else if (
                !posts.length ||
                stats.unknown_language > 0 ||
                timeline.errors?.length
              ) {
                unknown.push({
                  user: candidate,
                  reason: "内容不足或部分读取失败，无法判断",
                });
              }
            } catch (error) {
              if (error instanceof AccountSuspendedError) throw error;
              const reason =
                error instanceof HttpError ? error.message : "读取帖子失败";
              unknown.push({ user, reason });
              if (error instanceof HttpError && error.status === 429) {
                stopReason = "达到请求限制，未继续读取";
              }
            }
          }

          json(res, 200, {
            ...result,
            data: rankUsers(matched, (user) => user),
            undetermined: rankUsers(unknown, (item) => item.user),
            local_filter: {
              location,
              language,
              rule: "最近最多 10 条非转发内容中至少有 1 条被 X 标记为阿拉伯语",
              scanned_count: users.length,
              location_matched_count: matchingUsers.length,
              timeline_examined_count: examined,
              language_matched_count: matched.length,
              undetermined_count: unknown.length,
            },
          });
          return;
        }

        json(res, 200, {
          ...result,
          data: rankUsers(matchingUsers, (user) => user),
          local_filter: {
            location,
            scanned_count: users.length,
            matched_count: matchingUsers.length,
          },
        });
        return;
      }

      json(res, 200, {
        ...result,
        ...(Array.isArray(result.data) ? { data: rankUsers(result.data, (user) => user) } : {}),
      });
      return;
    }

    const maxResults = url.searchParams.get("max_results") ?? "10";
    if (match[2] !== "me" && (!/^\d+$/.test(maxResults) || Number(maxResults) < 1 || Number(maxResults) > 1000)) {
      throw new HttpError(400, "max_results 必须是 1 到 1000 的整数。");
    }
    const account = await usableAccount(match[1]);

    if (match[2] === "me") {
      json(res, 200, { data: await getMe(account.accessToken, account.user.id) });
      return;
    }

    const params = new URLSearchParams({ max_results: maxResults });
    const pagination = url.searchParams.get("pagination_token");
    if (pagination) params.set("pagination_token", pagination);
    if (url.searchParams.get("user.fields") === "connection_status") params.set("user.fields", "connection_status");

    const result = await xRequest(`/2/users/${match[3]}/followers?${params}`, {
      headers: { Authorization: `Bearer ${account.accessToken}` },
    }, account.user.id);
    json(res, 200, result);
  } catch (error) {
    const e =
      error instanceof HttpError
        ? error
        : new HttpError(500, "服务内部错误，请检查本地配置和数据文件。");

    for (const [name, value] of Object.entries(e.headers))
      res.setHeader(name, value);
    json(res, e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) });
  }
});

server.listen(port, "127.0.0.1", () =>
  console.log(`X 多账号服务：${origin}`),
);
