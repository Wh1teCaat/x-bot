import { getTaskPage } from '../browser/task-pages.ts';
import '../../src/runtime-config.ts';
import { xApiEnabled } from '../../src/runtime-config.ts';
import { readBrowserProfile } from '../browser/browser-profile.ts';
import { monitorProcess } from '../../src/runtime-monitor.ts';
/** 独立运行：复制用户资料到当前手动登录的 X 账号。 */
import { chromium, type Page, type Locator } from 'playwright';
import { mkdir, open, unlink, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { assertBioLinksIntact, originalAvatarUrl, originalBannerUrl, parseHandle } from './core.ts';
import { actionDelay, pageAction } from '../browser/action-delay.ts';
import { loadCookieJar, findCookieFile } from '../browser/cookies.ts';
import { fingerprintFor } from '../browser/fingerprint.ts';
import { AccountStore } from '../../src/account-store.ts';
import { XPageCircuit } from '../browser/x-page-circuit.ts';
import { xPageScope } from '../browser/x-page-scope.ts';
import { acquireBrowserSlot } from '../browser/browser-slots.ts';
import { getBitBinding, setBitPreferredWindow } from '../browser/bitbrowser-binding.ts';
import { BitBrowserClient } from '../browser/bitbrowser-client.ts';
import { connectBitBrowserCDP } from '../browser/browser-connection.ts';
import { closeBitBrowserWindow } from '../browser/bitbrowser-pool-state.ts';
import { downloadExtension } from '../browser/download-extension.ts';
import { COMMENTCRATE_EXTENSION_ID } from '../browser/extension-packages.ts';
import { EXPORTER24_EXTENSION_ID } from '../browser/exporter24.ts';
import { prepareInstrumentedExporter } from '../browser/exporter-instrumentation.ts';
import { acquireBitWindow } from '../browser/bitbrowser-window-lease.ts';
import { prepareBitWindowAccount, saveBitWindowAccount } from '../browser/bitbrowser-window-state.ts';
import { checkBrowserAccount, requireActiveAccount } from '../account/account-status.ts';
import { readBrowserAccountPath } from '../account/account-readiness.ts';
import { LocalFollowClient } from '../follow/api-follow.ts';

const telemetry = monitorProcess(process.env.X_RUNTIME_ACCOUNT_ID, 'clone');
telemetry.stage('复制目标账号资料');
const rawArgs = process.argv.slice(2);
let cookiePath: string | undefined;
let dryRun = false;
let updateOnly = false;
const positional: string[] = [];
for (let index = 0; index < rawArgs.length; index++) {
  const arg = rawArgs[index];
  if (arg === '--dry-run') { dryRun = true; continue; }
  if (arg === '--update') { updateOnly = true; continue; }
  if (arg === '--cookie') {
    cookiePath = rawArgs[++index];
    if (!cookiePath) { console.error('--cookie 缺少文件路径'); process.exit(1); }
    continue;
  }
  positional.push(arg);
}
const [targetArg, profileArg, ...extra] = positional;
if (!targetArg || !profileArg || extra.length) {
  console.error('用法：npm run clone_user -- <目标用户名> <子账号资料名> [--cookie <文件>] [--dry-run] [--update]');
  process.exit(1);
}
let target: string, profileName: string;
try { target = parseHandle(targetArg); profileName = parseHandle(profileArg); }
catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); }
if (process.platform !== 'darwin') { console.error('此脚本目前支持 macOS Google Chrome'); process.exit(1); }
const profile = resolve('.profile-copy', profileName.toLowerCase());
const executable = process.env.PROFILE_COPY_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const input = createInterface({ input: stdin, output: stdout });
let context;
let accountStore;
let xCircuit: XPageCircuit | undefined;
let releaseBrowserSlot: (() => void) | undefined;
let bitClient: BitBrowserClient | undefined, bitWindow: string | undefined, bitBrowser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | undefined;
let bitLease: Awaited<ReturnType<typeof acquireBitWindow>> | undefined;
let bitStateReady = false;
const accountLocks: string[] = [];
async function cleanBrowser() {
  if (bitStateReady && context && bitWindow && process.env.X_RUNTIME_ACCOUNT_ID) {
    bitStateReady = false;
    try { await saveBitWindowAccount(context, bitWindow, process.env.X_RUNTIME_ACCOUNT_ID); } catch (error) { console.error(`保存 exporter 历史失败：${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
  }
  if (bitClient && bitWindow) await closeBitBrowserWindow(bitClient, bitWindow, bitBrowser).catch(error => { console.error(error.message); process.exitCode = 1; });
  if (!bitClient) await context?.close().catch(() => {});
  await bitLease?.release(); bitLease = undefined;
  for (const path of accountLocks.splice(0).reverse()) await unlink(path).catch(() => {});
}
async function acquireAccountLock(path: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { const handle = await open(path, 'wx', 0o600); accountLocks.push(path); try { await handle.writeFile(String(process.pid)); } finally { await handle.close(); } return; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt) throw error;
      const pid = (await readFile(path, 'utf8')).trim();
      if (!/^\d+$/.test(pid)) throw new Error('账号浏览器锁无效');
      try { process.kill(Number(pid), 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') { await unlink(path); continue; } throw e; }
      throw new Error('账号浏览器正在使用，请先停止该账号');
    }
  }
}
async function pause(prompt: string) {
  if (!stdin.isTTY) throw new Error('未检测到 X 登录态。后台运行无法等待终端输入，请更新 .data/cookies/<账号ID>.json（或 .txt）中的 Cookie 后重试。');
  await input.question(prompt);
}
async function currentHandle(page: Page): Promise<string> {
  const href = await readBrowserAccountPath(page);
  if (!href) throw new Error('未检测到已登录的 X 账号');
  return href.slice(1);
}
/** 读取真实简介：取 UserDescription 的第一个 span，剔除职业账号的 Creator 链接与分类，并限制在 160 字内。 */
/** 读取完整简介；X 显示翻译时先切回原文，避免只复制到翻译后的第一段。 */
async function readBio(page: Page): Promise<string> {
  const showOriginal = page.getByText(/Show original/i).first();
  if (await showOriginal.isVisible().catch(() => false)) {
    await pageAction(() => showOriginal.click(), page).catch(() => {});
    await page.waitForTimeout(500);
  }
  return page.evaluate(() => {
    const container = document.querySelector('[data-testid="UserDescription"]');
    if (!container) return '';
    let bio = (container as HTMLElement).innerText || container.textContent || '';
    bio = bio.replace(/^\s*Translated from .*$/gim, '').replace(/Show original/gi, '');
    // 职业账号会把 “Creator @xxx” 链接追加在简介后，这里去掉末尾的 Creator 标签。
    if (container.querySelector('a[href^="/"]')) bio = bio.replace(/\s*Creator\s*$/i, '');
    return bio.replace(/\s+/g, ' ').trim().slice(0, 160);
  });
}
/** 空白归一化，用于保存后的核对（换行可能被 X 转成空格）。 */
const normalizeText = (s: string) => s.replace(/\s+/g, ' ').trim();
/** 拟人化输入：先聚焦清空，再按词语逐字输入，词间随机停顿。 */
async function typeHuman(page: Page, locator: Locator, text: string) {
  await pageAction(() => locator.click(), page);
  await pageAction(() => locator.fill(''), page);
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  for (let i = 0; i < words.length; i++) {
    await pageAction(() => locator.pressSequentially(words[i], { delay: 40 + Math.floor(Math.random() * 120) }), page);
    if (i < words.length - 1) {
      await pageAction(() => locator.pressSequentially(' ', { delay: 60 }), page);
      await page.waitForTimeout(150 + Math.floor(Math.random() * 650));
    }
  }
}
/** 点击图片裁剪确认按钮；横幅可能不弹裁剪框，因此允许非必需。 */
async function applyCrop(page: Page, label: string, required = true): Promise<boolean> {
  const buttons = page.getByRole('button', { name: /^(apply|应用|套用)$/i });
  for (let attempt = 0; attempt < 20; attempt++) {
    for (let index = await buttons.count() - 1; index >= 0; index--) {
      if (await buttons.nth(index).isVisible().catch(() => false)) {
        await pageAction(() => buttons.nth(index).click(), page);
        return true;
      }
    }
    await page.waitForTimeout(500);
  }
  if (required) throw new Error(`未找到${label}裁剪确认按钮`);
  return false;
}


try {
  const accountId = process.env.X_RUNTIME_ACCOUNT_ID;
  if (accountId) await checkBrowserAccount(accountId);
  const binding = accountId ? await getBitBinding(accountId) : null;
  if (binding) {
    const root = resolve('.data/browser-profiles'); await mkdir(root, { recursive: true, mode: 0o700 });
    await acquireAccountLock(resolve(root, `${accountId}.lock`));
    await acquireAccountLock(resolve(root, `${accountId}-follow.lock`));
  }
  releaseBrowserSlot = await acquireBrowserSlot(process.env.X_RUNTIME_ACCOUNT_ID || profileName, { onWait: () => console.log('五个浏览器槽位均忙，等待空闲槽位。') });
  xCircuit = new XPageCircuit(xPageScope(accountId, `profile:${profileName}`));
  xCircuit.guard();
  cookiePath = await findCookieFile(process.env.X_RUNTIME_ACCOUNT_ID, cookiePath);
  if (binding) {
    bitClient = new BitBrowserClient(binding.apiUrl);
    await bitClient.health();
    bitLease = await acquireBitWindow(accountId!, binding.windowId, binding.apiUrl, { onWait: () => console.log('比特窗口均在使用，等待空闲。') });
    const selected = bitLease.windowId;
    if (await bitClient.isOpen(selected)) throw new Error('比特窗口正在使用，请先关闭');
    const crate = await downloadExtension(COMMENTCRATE_EXTENSION_ID);
    const exporter = await prepareInstrumentedExporter(await downloadExtension(EXPORTER24_EXTENSION_ID));
    requireActiveAccount(accountId!);
    let opened: Awaited<ReturnType<BitBrowserClient['open']>>;
    try { opened = await bitClient.open(selected, [crate, exporter]); bitWindow = selected; }
    catch (error) {
      try { if (await bitClient.isOpen(selected)) await bitClient.close(selected); }
      catch { console.warn('未能确认或关闭启动失败的比特窗口，下次分配时会避开仍在运行的窗口。'); }
      throw error;
    }
    bitBrowser = await connectBitBrowserCDP(opened.ws);
    context = bitBrowser.contexts()[0];
    if (!context) throw new Error('比特窗口没有浏览器上下文');
    if (!cookiePath) throw new Error('账号尚未导入 X Cookie');
    const jar = await loadCookieJar(cookiePath);
    await prepareBitWindowAccount(context, selected, accountId!, jar.cookies.find(cookie => cookie.name === 'auth_token')?.value);
    bitStateReady = true;
  } else {
    if (accountId) throw new Error('账号未绑定比特窗口');
    await mkdir(profile, { recursive: true, mode: 0o700 });
    const fp = fingerprintFor(profileName);
    context = await chromium.launchPersistentContext(profile, { executablePath: executable, headless: false,
    // 正式版 Chrome 在 --no-sandbox 下会清除已安装的商店扩展，clone 要用 CommentCrate。
    chromiumSandbox: true,
    ignoreDefaultArgs: ['--disable-extensions', '--use-mock-keychain', '--password-store=basic'],
    locale: fp.locale, timezoneId: fp.timezoneId, viewport: fp.viewport, screen: fp.screen, colorScheme: fp.colorScheme,
    extraHTTPHeaders: { 'Accept-Language': fp.acceptLanguage } });
  }
  if (cookiePath) {
    const jar = await loadCookieJar(resolve(cookiePath));
    for (const warning of jar.warnings) console.warn(warning);
    await context.addCookies(jar.cookies);
    console.log(`已注入 ${jar.cookies.length} 个 cookie。`);
  }
  const page = await getTaskPage(context, 'main');
  xCircuit.attach(page, 'clone');
  await pageAction(() => page.goto('https://x.com/home', { waitUntil: 'domcontentloaded' }), page);
  let owner = await currentHandle(page).catch(() => null);
  if (!owner) {
    await pause('请在浏览器登录要修改的子账号，完成后回到终端按 Enter：');
    owner = await currentHandle(page);
  }
  if (owner.toLowerCase() === target.toLowerCase()) throw new Error('当前登录账号就是目标账号，已停止');
  accountStore = new AccountStore(resolve('.data'));
  const expectedAccount = process.env.X_RUNTIME_ACCOUNT_ID ? accountStore.getByUuid(process.env.X_RUNTIME_ACCOUNT_ID) : undefined;
  if (process.env.X_RUNTIME_ACCOUNT_ID && (!expectedAccount || expectedAccount.username.toLowerCase() !== owner.toLowerCase())) {
    throw new Error('Cookie 或浏览器登录账号与本次运行账号不一致，已停止复制资料');
  }
  if (binding && bitWindow && bitWindow !== binding.windowId) await setBitPreferredWindow(accountId!, binding, bitWindow, false);
  const ownerRecord = expectedAccount ?? accountStore.getByUsername(owner);
  if (ownerRecord?.cloned && !dryRun && !updateOnly) {
    console.log(`账号 @${owner} 已克隆，跳过。`);
    input.close();
    await cleanBrowser();
    accountStore.close();
    process.exit(0);
  }
  let childId: number | undefined;
  if (!dryRun) {
    childId = (ownerRecord ?? accountStore.upsert({ username: owner })).id;
    const reserved = accountStore.getCloneTarget(childId);
    const targetHandle = target.toLowerCase();
    const reservedId = reserved?.username.toLowerCase() === targetHandle ? reserved.id : null;
    const completedId = ownerRecord?.copiedFromUsername?.toLowerCase() === targetHandle ? ownerRecord.copiedFromUuid : null;
    let targetId = reservedId ?? completedId;
    if (!targetId && expectedAccount?.uuid) {
      targetId = xApiEnabled()
        ? (await new LocalFollowClient().lookup(expectedAccount.uuid, [{ username: target }]))[targetHandle]
        : (await readBrowserProfile(page, owner, target)).id;
      if (!targetId) throw new Error(`无法核对博主 @${target} 的数字 ID`);
    }
    if (!accountStore.reserveCloneTarget(childId, { id: targetId, username: target }))
      throw new Error(`目标 @${target} 已有子账号，或当前子账号已分配其他目标`);
  }
  await actionDelay(page);
  xCircuit.guard(); await page.goto(`https://x.com/${target}`, { waitUntil: 'domcontentloaded' });
  const heading = page.getByTestId('UserName').first();
  await heading.waitFor({ state: 'visible', timeout: 20000 });
  const lines = (await heading.innerText()).split('\n').map(x => x.trim()).filter(Boolean);
  if (!lines.some(line => line.toLowerCase() === `@${target.toLowerCase()}`)) throw new Error('无法确认读取的是目标账号资料');
  const name = lines[0];
  if (!name || name.startsWith('@')) throw new Error('无法准确读取目标显示名称');
  const description = await readBio(page);
  if (!dryRun) assertBioLinksIntact(description);
  const avatar = page.locator('main img[src*="pbs.twimg.com/profile_images/"]').first();
  await avatar.waitFor({ state: 'visible', timeout: 15000 });
  const avatarSrc = await avatar.getAttribute('src');
  if (!avatarSrc) throw new Error('无法读取目标头像');
  const avatarUrl = originalAvatarUrl(avatarSrc);
  const response = await context.request.get(avatarUrl, { maxRedirects: 0, timeout: 20000 });
  if (!response.ok()) throw new Error(`读取头像失败，HTTP ${response.status()}`);
  const type = (response.headers()['content-type'] || '').split(';')[0].toLowerCase();
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(type)) throw new Error(`不支持的头像格式 ${type}`);
  const image = await response.body();
  if (!image.length || image.length > 10 * 1024 * 1024) throw new Error('头像为空或超过 10 MB');
  const banner = page.locator('main img[src*="pbs.twimg.com/profile_banners/"]').first();
  const bannerSrc = await banner.getAttribute('src').catch(() => null);
  let bannerType = '';
  let bannerImage: Buffer | null = null;
  if (bannerSrc) {
    const bannerUrl = originalBannerUrl(bannerSrc);
    const bannerResponse = await context.request.get(bannerUrl, { maxRedirects: 0, timeout: 20000 });
    if (!bannerResponse.ok()) throw new Error(`读取横幅失败，HTTP ${bannerResponse.status()}`);
    bannerType = (bannerResponse.headers()['content-type'] || '').split(';')[0].toLowerCase();
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(bannerType)) throw new Error(`不支持的横幅格式 ${bannerType}`);
    bannerImage = await bannerResponse.body();
    if (!bannerImage.length || bannerImage.length > 10 * 1024 * 1024) throw new Error('横幅为空或超过 10 MB');
  }
  console.log(`\n目标：@${target}\n当前登录的子账号：@${owner}\n显示名称：${name}\n简介：${description || '（空）'}\n横幅：${bannerImage ? '有' : '无'}`);
  if (dryRun) {
    console.log('dry-run：已读取目标资料、头像和横幅，不修改账号。');
    input.close();
    accountStore.close();
    await cleanBrowser();
    process.exit(0);
  }
  telemetry.stage('复制头像、显示名称和简介');
  console.log('正在自动复制头像、显示名称和简介。');
  // 资料页上的“Edit profile”按钮会把未完成引导的账号带进 /i/flow/setup_profile，
  // 该引导流程依赖 api.x.com 的跨域请求；设置页提供同一套字段并提交到站内接口。
  await actionDelay(page);
  xCircuit.guard(); await page.goto('https://x.com/settings/profile', { waitUntil: 'domcontentloaded' });
  const nameField = page.locator('input[name="displayName"]');
  await nameField.waitFor({ state: 'visible', timeout: 20000 });
  await typeHuman(page, nameField, name);
  await typeHuman(page, page.locator('textarea[name="description"]'), description);
  const beforeAvatar = await page.locator('img[src*="pbs.twimg.com/profile_images/"]').first().getAttribute('src').catch(() => null);
  const beforeBanner = await page.locator('img[src*="pbs.twimg.com/profile_banners/"]').first().getAttribute('src').catch(() => null);
  // 头像上传挂在“Add avatar photo”按钮上；直接给隐藏 input 赋值不会触发 X 的裁剪和上传。
  await actionDelay(page);
  xCircuit.guard();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 15000 }),
    page.getByRole('button', { name: /avatar photo|头像照片/i }).first().click({ timeout: 15000 }),
  ]);
  await actionDelay(page);
  xCircuit.guard();
  await chooser.setFiles({ name: `avatar.${type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg'}`, mimeType: type, buffer: image });
  // 头像由 X 异步上传；保存后等 update_profile_image 返回，避免离开页面时中断上传。
  const avatarUpdate = page.waitForResponse(response => response.url().includes('/account/update_profile_image.json'), { timeout: 40000 }).catch(() => null);
  xCircuit.guard(); await applyCrop(page, '头像');
  await page.waitForTimeout(1000);
  let bannerUpdate = null;
  if (bannerImage) {
    await actionDelay(page);
    xCircuit.guard();
    const [bannerChooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 15000 }),
      page.getByRole('button', { name: /banner photo|banner|横幅/i }).first().click({ timeout: 15000 }),
    ]);
    await actionDelay(page);
    xCircuit.guard();
    await bannerChooser.setFiles({
      name: `banner.${bannerType === 'image/png' ? 'png' : bannerType === 'image/webp' ? 'webp' : 'jpg'}`,
      mimeType: bannerType,
      buffer: bannerImage,
    });
    bannerUpdate = page.waitForResponse(response => /update_profile_banner/.test(response.url()), { timeout: 40000 }).catch(() => null);
    xCircuit.guard(); await applyCrop(page, '横幅', false);
    await page.waitForTimeout(1000);
  }
  const save = page.getByTestId('Profile_Save_Button');
  for (let attempt = 0; attempt < 20 && !await save.isEnabled(); attempt++) await page.waitForTimeout(500);
  if (!await save.isEnabled()) throw new Error('资料保存按钮不可用，未提交修改');
  await actionDelay(page);
  xCircuit.guard(); await save.click({ timeout: 15000 });
  const avatarResult = await avatarUpdate;
  if (!avatarResult?.ok()) throw new Error('头像上传未完成，请在浏览器检查；名称和简介可能已保存');
  if (bannerUpdate) {
    const bannerResult = await bannerUpdate;
    if (bannerResult && !bannerResult.ok()) throw new Error('横幅上传未完成，请在浏览器检查；名称、简介和头像可能已保存');
  }
  await page.waitForTimeout(2000);
  telemetry.stage('核对资料保存结果');
  console.log('资料保存请求已提交，正在检查结果……');
  await actionDelay(page);
  xCircuit.guard(); await page.goto(`https://x.com/${owner}`, { waitUntil: 'domcontentloaded' });
  const ownLines = (await page.getByTestId('UserName').first().innerText({ timeout: 15000 })).split('\n').map(x => x.trim()).filter(Boolean);
  if (!ownLines.some(line => line.toLowerCase() === `@${owner.toLowerCase()}`)) {
    throw new Error('保存后未能核对资料页用户名，无法确认修改结果');
  }
  const ownBio = await readBio(page);
  const mismatches: string[] = [];
  if (normalizeText(ownLines[0]) !== normalizeText(name)) mismatches.push('显示名称');
  if (normalizeText(ownBio) !== normalizeText(description)) mismatches.push('简介');
  if (mismatches.length) throw new Error(`保存后主页回读不一致：${mismatches.join('、')}。尚未核对图片，未标记 clone 完成。`);
  const ownAvatar = await page.locator('main img[src*="pbs.twimg.com/profile_images/"]').first().getAttribute('src', { timeout: 15000 }).catch(() => null);
  if (!ownAvatar || ownAvatar === beforeAvatar) throw new Error('头像未通过保存后核对，请在浏览器检查');
  const ownBanner = await page.locator('main img[src*="pbs.twimg.com/profile_banners/"]').first().getAttribute('src', { timeout: 15000 }).catch(() => null);
  if (bannerImage && (!ownBanner || ownBanner === beforeBanner)) throw new Error('横幅未通过保存后核对，请在浏览器检查');
  console.log('名称、简介、头像和横幅已核对。');
  if (!updateOnly) accountStore.completeClone(childId!, { name });
  console.log('资料复制完成。');

} catch (error) {
  console.error(`停止：${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1;
} finally {
  input.close();
  accountStore?.close();
  await cleanBrowser();
  xCircuit?.close();
  releaseBrowserSlot?.();
}
