import '../../src/runtime-config.ts';

import { monitorProcess } from '../../src/runtime-monitor.ts';
import { checkBrowserAccountSuspension, requireActiveAccount } from '../account/account-status.ts';
import { actionDelay } from '../browser/action-delay.ts';
import { assertBrowserOwner, openBrowserAccountTask } from '../browser/browser-account-task.ts';
import { gotoXPage } from '../browser/x-page-logo.ts';
import { XPageCircuit } from '../browser/x-page-circuit.ts';
import { xPageScope } from '../browser/x-page-scope.ts';
import { waitForAccountAction } from '../follow/account-outbox-lock.ts';
import { readOwnProfileState, saveProfileIdentity, verifySavedProfileIdentity } from './profile-identity.ts';
import { generateEnglishLifestylePersona, ProfilePersonaStore } from './profile-persona.ts';
import { pickUniqueLifestyleAvatar } from './unsplash-avatar.ts';

function parseStringFlag(prefix: string): string | undefined {
  const arg = process.argv.find(item => item.startsWith(prefix));
  return arg ? arg.slice(prefix.length).trim() : undefined;
}

const accountId = process.argv[2];
if (!/^\d{1,19}$/.test(accountId || '')) {
  console.error('用法：npm run setup:profile -- <accountId> [--dry-run] [--force] [--query="english photo query"]');
  process.exit(1);
}

const dryRun = process.argv.includes('--dry-run');
const force = process.argv.includes('--force');
const customQuery = parseStringFlag('--query=');

const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());

const telemetry = monitorProcess(accountId, 'clone');
telemetry.stage('准备初始化空白账号资料');

const personaStore = new ProfilePersonaStore();
const circuit = new XPageCircuit(xPageScope(accountId));
let task: Awaited<ReturnType<typeof openBrowserAccountTask>> | undefined;

async function generateProfile() {
  const recent = personaStore.recentPersonas(30);

  telemetry.stage('生成英文个人生活向人设');
  const persona = await generateEnglishLifestylePersona({
    excludeNames: recent.map(item => item.displayName),
    excludeBios: recent.map(item => item.bio),
  });
  const queries = customQuery ? [customQuery, ...persona.avatarQueries] : persona.avatarQueries;
  telemetry.stage('搜索并下载 Unsplash 头像');
  const picked = await pickUniqueLifestyleAvatar({
    queries,
    isUsed: id => personaStore.isAvatarUsed(id),
  });
  return { persona, picked };
}

async function runSetup() {
  const account = requireActiveAccount(accountId);

  if (dryRun) {
    const { persona, picked } = await generateProfile();
    console.log([
      `[dry-run] 账号：@${account.username} (${accountId})`,
      `显示名称：${persona.displayName}`,
      `英文简介：${persona.bio}`,
      `Unsplash 头像 ID：${picked.unsplashId}（关键词「${picked.query}」，体积 ${picked.avatar.buffer.length} 字节）`,
    ].join('\n'));
    telemetry.finish('completed');
    return;
  }

  circuit.guard();
  telemetry.stage('打开浏览器检查当前资料状态');
  task = await openBrowserAccountTask(accountId, 'main', controller.signal);
  circuit.attach(task.page, 'clone');

  const guard = async () => {
    controller.signal.throwIfAborted();
    circuit.guard();
    requireActiveAccount(accountId);
    await checkBrowserAccountSuspension(task!.page, accountId, task!.username);
    await assertBrowserOwner(task!.page, task!.username);
  };

  await guard();
  const currentState = await readOwnProfileState(task.page, task.username);
  await guard();

  if (!force && !currentState.isDefaultAvatar && currentState.bio) {
    personaStore.recordSkipped(accountId);
    console.log(`账号 @${task.username} 已有头像与简介，跳过初始化（如需覆盖请加 --force）。`);
    telemetry.finish('completed');
    return;
  }

  const { persona, picked } = await generateProfile();
  telemetry.stage('设置英文昵称、简介与生活向头像');
  await waitForAccountAction(accountId, { signal: controller.signal });
  await actionDelay(task.page);
  await guard();
  await gotoXPage(task.page, 'https://x.com/settings/profile', { waitUntil: 'domcontentloaded', timeout: 25_000 });
  await guard();

  const { previousAvatar, uploadedAvatar } = await saveProfileIdentity(
    task.page,
    persona.displayName,
    picked.avatar,
    () => {
      controller.signal.throwIfAborted();
      circuit.guard();
    },
    { bio: persona.bio },
  );

  telemetry.stage('核对资料保存结果');
  await verifySavedProfileIdentity(task.page, task.username, {
    displayName: persona.displayName,
    bio: persona.bio,
    previousAvatar,
    uploadedAvatar,
  }, guard);

  personaStore.record(accountId, {
    unsplashId: picked.unsplashId,
    query: picked.query,
    displayName: persona.displayName,
    bio: persona.bio,
  });

  console.log(`资料初始化完成 @${task.username}：昵称「${persona.displayName}」，简介「${persona.bio}」，头像 ${picked.unsplashId}`);
  telemetry.finish('completed');
}

try {
  await runSetup();
} catch (error) {
  if (!controller.signal.aborted) {
    console.error(`资料初始化失败：${error instanceof Error ? error.message : String(error)}`);
    telemetry.finish('failed');
    process.exitCode = 1;
  } else {
    telemetry.finish('stopped');
  }
} finally {
  personaStore.close();
  circuit.close();
  await task?.close().catch(() => {});
}
