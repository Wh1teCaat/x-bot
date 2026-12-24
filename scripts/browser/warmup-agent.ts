import '../../src/runtime-config.ts';

import { assertBrowserOwner, openBrowserAccountTask } from './browser-account-task.ts';
import { checkBrowserAccountSuspension, requireActiveAccount } from '../account/account-status.ts';
import { XPageCircuit } from './x-page-circuit.ts';
import { xPageScope } from './x-page-scope.ts';
import { runHumanWarmup } from './llm/browser-agent.ts';

function parseIntFlag(prefix: string): number | undefined {
  const arg = process.argv.find(item => item.startsWith(prefix));
  if (!arg) return undefined;
  const value = Number(arg.slice(prefix.length));
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`参数 ${prefix} 必须是正整数`);
  return value;
}

function parseStringFlag(prefix: string): string | undefined {
  const arg = process.argv.find(item => item.startsWith(prefix));
  return arg ? arg.slice(prefix.length).trim() : undefined;
}

const accountId = process.argv[2];
if (!/^\d{1,19}$/.test(accountId || '')) {
  console.error('用法：npm run warmup -- <accountId> [--readonly|--browse] [--steps=8] [--max-ms=90000] [--objective="..."]');
  process.exit(1);
}

const mode = process.argv.includes('--browse') ? 'browse' : 'readonly';
const maxSteps = parseIntFlag('--steps=');
const maxDurationMs = parseIntFlag('--max-ms=');
const objective = parseStringFlag('--objective=');

const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());

const circuit = new XPageCircuit(xPageScope(accountId));
let task: Awaited<ReturnType<typeof openBrowserAccountTask>> | undefined;

try {
  requireActiveAccount(accountId);
  circuit.guard();
  task = await openBrowserAccountTask(accountId, 'main', controller.signal);
  circuit.attach(task.page, 'warmup');

  const result = await runHumanWarmup({
    page: task.page,
    accountId,
    username: task.username,
    mode,
    objective,
    maxSteps,
    maxDurationMs,
    signal: controller.signal,
    guard: async () => {
      controller.signal.throwIfAborted();
      circuit.guard();
      requireActiveAccount(accountId);
      await checkBrowserAccountSuspension(task!.page, accountId, task!.username);
      await assertBrowserOwner(task!.page, task!.username);
    },
  });

  console.log(`拟人浏览结束：status=${result.status}, steps=${result.steps}, reason=${result.reason}`);
  if (result.tracePath) console.log(`轨迹日志：${result.tracePath}`);
  if (result.status === 'failed') process.exitCode = 1;
} catch (error) {
  if (!controller.signal.aborted) {
    console.error(`拟人浏览失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
} finally {
  circuit.close();
  await task?.close().catch(() => {});
}
