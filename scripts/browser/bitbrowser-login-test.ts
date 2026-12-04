import { createHmac, randomBytes } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { Browser, BrowserContext, Page } from 'playwright';
import { readBrowserAccountPath } from '../account/account-readiness.ts';
import { BitBrowserClient, type BitWindowCredentials } from './bitbrowser-client.ts';
import { closeBitBrowserWindow } from './bitbrowser-pool-state.ts';
import { connectBitBrowserCDP } from './browser-connection.ts';

const base32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const xOrigin = 'https://x.com';
const stepTimeout = 15_000;
const messages = {
  logged_in: '登录成功，已核对 X 用户名。本次 X 未要求 2FA。',
  logged_in_with_totp: '登录成功，X 已接受 2FA 验证码，且用户名已核对。',
  wrong_account: 'X 登录后的用户名和输入不一致。',
  extra_verification: 'X 要求额外验证，请在 X 登录页面手动完成。',
  rejected: 'X 拒绝了本次登录，请核对账号、密码和 2FA 密钥。',
  login_page: '未能加载或识别 X 登录页。',
  username_step: '提交用户名后未进入密码步骤，请检查账号或 X 是否要求额外验证。',
  password_step: '提交密码后未进入可识别的验证步骤，请检查 X 登录提示。',
  totp_step: '提交 2FA 验证码后未能确认登录。',
  not_confirmed: '打开了账号页面，但未能确认有效的 X 登录会话。',
  browser_unavailable: '测试窗口启动失败。请确认比特浏览器已打开、本地 API 可用且有空余窗口。',
  cancelled: '登录测试已取消。',
} as const;
type LoginStatus = keyof typeof messages;
type Credentials = { username: string; password: string; secret: Buffer };

export function parseBitWindowCredentials(input: unknown): BitWindowCredentials {
  if (typeof input !== 'string' || input.length > 2048 || /[\r\n\0]/.test(input)) throw new Error('每次输入一行，格式为 用户名----密码----2FA密钥');
  const first = input.indexOf('----'), last = input.lastIndexOf('----');
  if (first < 0 || last < first + 4) throw new Error('格式为 用户名----密码----2FA密钥');
  const username = input.slice(0, first).trim().replace(/^@/, '');
  const password = input.slice(first + 4, last);
  if (!/^[A-Za-z0-9_]{1,15}$/.test(username) || !password) throw new Error('请填写有效的 X 用户名和密码');
  const secretKey = input.slice(last + 4).replace(/\s/g, '').toUpperCase().replace(/=+$/, '');
  if (!/^[A-Z2-7]{16,128}$/.test(secretKey) || ![0, 2, 4, 5, 7].includes(secretKey.length % 8)) {
    throw new Error('2FA 请填写 Base32 验证器密钥，例如从验证器设置中取得的密钥');
  }
  return { username, password, secretKey };
}

export function parseLoginTestInput(input: unknown): Credentials {
  const { username, password, secretKey } = parseBitWindowCredentials(input);
  const secret = Buffer.alloc(Math.floor(secretKey.length * 5 / 8));
  let bits = 0, value = 0, offset = 0;
  for (const char of secretKey) {
    value = (value << 5) | base32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      secret[offset++] = (value >> bits) & 255;
    }
  }
  return { username, password, secret };
}

export async function createBitBrowserAccountWindow(credentials: BitWindowCredentials, apiUrl: string) {
  const client = new BitBrowserClient(apiUrl);
  await client.health();
  const name = `x-bot-x-${credentials.username.toLowerCase()}-${randomBytes(4).toString('hex')}`;
  const id = await client.createAccountWindow(name, credentials);
  const verified = await client.verifyWindowCredentials(id, credentials).catch(() => false);
  return { id, name, verified };
}

export function generateLoginCode(secret: Buffer, time = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / 30_000)));
  const digest = createHmac('sha1', secret).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export async function verifyXLogin(page: Page, credentials: Credentials, signal: AbortSignal): Promise<LoginStatus> {
  const username = page.locator('input[autocomplete="username"]:visible, input[name="text"]:visible').first();
  const password = page.locator('input[type="password"]:visible').first();
  const next = page.getByRole('button', { name: /^(?:Next|下一步|繼續|继续)$/i });
  const submitPassword = page.getByTestId('LoginForm_Login_Button').or(page.getByRole('button', { name: /^(?:Log in|Sign in|登录|登入)$/i })).filter({ visible: true });
  const submitCode = page.getByRole('button', { name: /^(?:Next|Verify|Submit|Log in|下一步|验证|驗證|提交|登录|登入)$/i });
  const codePrompt = page.getByText(/(?:enter|input).{0,40}(?:verification|authentication|confirmation|login) code|authenticator app|authentication app|输入.{0,14}(?:验证码|验证代码)|輸入.{0,14}(?:驗證碼|驗證代碼)|验证器|驗證器/i).filter({ visible: true });
  const code = page.locator('input[autocomplete="one-time-code"]:visible, input[data-testid="ocfEnterTextTextInput"]:visible, input[name="text"]:visible').first();
  const challenge = page.getByText(/verify your identity|confirm your identity|check your (?:email|phone)|we (?:just )?sent.{0,60}(?:email|phone|text message)|(?:code|验证码).{0,20}(?:sent to|已发送到|已傳送)|captcha|arkose|confirm your (?:username|phone number|email)|enter (?:your|the) (?:email address|phone number|backup code|recovery code)|security key|验证你的身份|驗證你的身分|检查你的电子邮件|查看你的电子邮件|输入你的电话号码|安全密钥|安全金鑰/i).filter({ visible: true });
  const denied = page.getByText(/wrong password|incorrect (?:password|code)|invalid (?:password|code)|could not find your account|too many (?:attempts|requests)|密码错误|密碼錯誤|验证码错误|驗證碼錯誤|找不到你的账号/i).filter({ visible: true });
  const account = page.locator('[data-testid="SideNav_AccountSwitcher_Button"]:visible, [data-testid="AppTabBar_Profile_Link"]:visible');

  function requireLoginPage() {
    signal.throwIfAborted();
    const url = new URL(page.url());
    if (url.origin !== xOrigin || !['/i/flow/login', '/login'].includes(url.pathname)) throw new Error('登录页面已变更');
  }

  const wait = (locator: typeof username) => locator.or(challenge).or(denied).first().waitFor({ state: 'visible', timeout: stepTimeout });
  let phase: LoginStatus = 'login_page', usedTotp = false;
  try {
    await page.goto(`${xOrigin}/i/flow/login`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await wait(username);
    requireLoginPage();
    if (await challenge.first().isVisible()) return 'extra_verification';
    phase = 'username_step';
    await username.fill(credentials.username, { timeout: stepTimeout });
    await next.click({ timeout: stepTimeout });

    await wait(password);
    if (await challenge.first().isVisible()) return 'extra_verification';
    if (await denied.first().isVisible()) return 'rejected';
    requireLoginPage();
    phase = 'password_step';
    await password.fill(credentials.password, { timeout: stepTimeout });
    await submitPassword.click({ timeout: stepTimeout });

    await wait(account.or(codePrompt));
    if (await challenge.first().isVisible()) return 'extra_verification';
    if (await denied.first().isVisible()) return 'rejected';
    if (!await account.first().isVisible()) {
      phase = 'totp_step';
      await code.waitFor({ state: 'visible', timeout: stepTimeout });
      // 避免输入即将过期的验证码。
      const remaining = 30_000 - Date.now() % 30_000;
      if (remaining < 3_000) await setTimeout(remaining + 100, undefined, { signal });
      requireLoginPage();
      if (await challenge.first().isVisible()) return 'extra_verification';
      await code.fill(generateLoginCode(credentials.secret), { timeout: stepTimeout });
      await submitCode.click({ timeout: stepTimeout });
      usedTotp = true;
      await wait(account);
      if (await challenge.first().isVisible()) return 'extra_verification';
      if (await denied.first().isVisible()) return 'rejected';
    }

    phase = 'not_confirmed';
    const path = await readBrowserAccountPath(page, 5_000);
    if (path && path.toLowerCase() !== `/${credentials.username.toLowerCase()}`) return 'wrong_account';
    const cookies = await page.context().cookies(xOrigin);
    if (!path || !cookies.some(cookie => cookie.name === 'auth_token' && cookie.value)) return 'not_confirmed';
    return usedTotp ? 'logged_in_with_totp' : 'logged_in';
  } catch {
    if (signal.aborted) return 'cancelled';
    const pathname = new URL(page.url()).pathname;
    if (/^\/(?:account\/access|i\/flow\/(?:verify|challenge))(?:\/|$)/.test(pathname) || await challenge.first().isVisible().catch(() => false)) return 'extra_verification';
    if (await denied.first().isVisible().catch(() => false)) return 'rejected';
    return phase;
  }
}

export async function testBitBrowserLogin(credentials: Credentials, apiUrl: string, signal: AbortSignal) {
  const windowName = `x-bot-login-test-${randomBytes(6).toString('hex')}`;
  let client: BitBrowserClient | undefined, browser: Browser | undefined, context: BrowserContext | undefined;
  let windowId: string | undefined, openRequested = false, cleanupWarning: string | undefined;
  let status: LoginStatus = 'browser_unavailable';
  try {
    client = new BitBrowserClient(apiUrl);
    await client.health();
    signal.throwIfAborted();
    windowId = await client.createLoginTestWindow(windowName);
    if (!await client.isolated(windowId)) throw new Error('测试窗口的数据同步未关闭');
    signal.throwIfAborted();
    openRequested = true;
    const { ws } = await client.open(windowId);
    signal.throwIfAborted();
    browser = await connectBitBrowserCDP(ws);
    context = browser.contexts()[0];
    if (!context) throw new Error('缺少测试窗口的浏览器上下文');
    const page = await context.newPage();
    const closePage = () => { void page.close().catch(() => {}); };
    signal.addEventListener('abort', closePage, { once: true });
    try {
      signal.throwIfAborted();
      status = await verifyXLogin(page, credentials, signal);
    } finally { signal.removeEventListener('abort', closePage); }
  } catch {
    if (signal.aborted) status = 'cancelled';
  } finally {
    credentials.secret.fill(0);
    if (client && windowId) {
      await context?.clearCookies().catch(() => {});
      try {
        if (openRequested) await closeBitBrowserWindow(client, windowId, browser);
        await client.deleteWindow(windowId);
      } catch {
        cleanupWarning = `测试窗口 ${windowName} 未能自动清理，请在比特浏览器中检查。`;
      }
    }
  }
  return { ok: status === 'logged_in' || status === 'logged_in_with_totp', status, message: messages[status], ...(cleanupWarning ? { cleanupWarning } : {}) };
}
