import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AccountStore } from '../src/account-store.ts';
import { ProfilePersonaStore } from '../scripts/clone_user/profile-persona.ts';

const scenarios = [
  { name: 'explicitly enabled', flag: '--setup-profile', automatic: 'false', steps: ['setup'], continued: true, code: 42 },
  { name: 'explicitly disabled', flag: '--no-setup-profile', steps: [], continued: true, code: 42 },
  { name: 'already recorded', recorded: true, missingKeys: true, steps: [], continued: true, code: 42 },
  { name: 'missing credentials', missingKeys: true, steps: [], continued: true, code: 42,
    warning: /缺少环境变量 UNSPLASH_ACCESS_KEY、LLM_API_KEY、LLM_MODEL、LLM_BASE_URL，继续主流程/ },
  { name: 'explicit setup with missing credentials', flag: '--setup-profile', missingKeys: true, steps: [], code: 1,
    warning: /空白账号资料初始化失败：缺少环境变量/ },
  { name: 'automatic setup failure', setupCode: '17', steps: ['setup'], continued: true, code: 42,
    warning: /子进程退出码 17，继续主流程/ },
  { name: 'explicit setup failure', flag: '--setup-profile', setupCode: '17', steps: ['setup'], code: 17,
    warning: /空白账号资料初始化失败：子进程退出码 17/ },
  { name: 'suspension during setup', suspended: true, setupCode: '17', steps: ['setup'], code: 1,
    warning: /X 账号已被封禁，停止启动/ },
];

for (const scenario of scenarios) {
  test(`flow profile setup: ${scenario.name}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'x-flow-profile-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dataDir = join(dir, '.data');
    const accounts = new AccountStore(dataDir);
    try { accounts.upsert({ uuid: '1', username: 'owner', cloned: true, copiedFromUsername: 'target' }); }
    finally { accounts.close(); }
    if (scenario.recorded) {
      const personas = new ProfilePersonaStore(join(dataDir, 'profile-setup.sqlite'));
      try { personas.recordSkipped('1'); }
      finally { personas.close(); }
    }

    for (const name of ['clone_user', 'follow', 'loop']) mkdirSync(join(dir, 'scripts', name), { recursive: true });
    writeFileSync(join(dir, 'steps.log'), '');
    writeFileSync(join(dir, 'scripts/clone_user/setup-profile.ts'), `
      import assert from 'node:assert/strict';
      import { appendFileSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      import { AccountStore } from ${JSON.stringify(new URL('../src/account-store.ts', import.meta.url).href)};
      assert.deepEqual(process.argv.slice(2), ['1']);
      assert.equal(process.env.X_RUNTIME_ACCOUNT_ID, '1');
      assert.equal(process.env.XBOT_SHARED_BROWSER_ACCOUNT, '1');
      assert.equal(process.env.XBOT_PLAYWRIGHT_CDP_PORT, '9333');
      await delay(50);
      appendFileSync('steps.log', 'setup\\n');
      if (process.env.PROFILE_SUSPENDED === 'true') {
        const accounts = new AccountStore('.data');
        accounts.markSuspended('1');
        accounts.close();
      }
      process.exit(Number(process.env.PROFILE_EXIT_CODE));
    `);
    writeFileSync(join(dir, 'scripts/follow/follow-reply.ts'), `
      import { appendFileSync } from 'node:fs';
      appendFileSync('steps.log', 'activity\\n');
    `);
    writeFileSync(join(dir, 'scripts/follow/outbox-worker.ts'), `
      import { appendFileSync } from 'node:fs';
      appendFileSync('steps.log', 'outbox\\n');
    `);
    writeFileSync(join(dir, 'scripts/loop/login-and-run.ts'), `
      import { appendFileSync, readFileSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      while (!['activity\\n', 'outbox\\n'].every(step => readFileSync('steps.log', 'utf8').includes(step))) await delay(25);
      appendFileSync('steps.log', 'collection\\n');
      process.exit(42);
    `);

    const flow = fileURLToPath(new URL('../scripts/loop/flow.ts', import.meta.url));
    const credential = scenario.missingKeys ? '' : 'fixture';
    await assert.rejects(promisify(execFile)(process.execPath, [flow, '1', ...(scenario.flag ? [scenario.flag] : [])], {
      cwd: dir,
      env: {
        ...process.env, X_API_ENABLED: 'false', XBOT_SHARED_BROWSER_ACCOUNT: '1', XBOT_PLAYWRIGHT_CDP_PORT: '9333',
        AUTO_SETUP_BLANK_PROFILE: scenario.automatic ?? 'true', UNSPLASH_ACCESS_KEY: credential,
        LLM_API_KEY: credential, LLM_MODEL: credential, LLM_BASE_URL: credential,
        PROFILE_EXIT_CODE: scenario.setupCode ?? '0', PROFILE_SUSPENDED: String(scenario.suspended ?? false),
      },
      timeout: 8000,
    }), { code: scenario.code, ...(scenario.warning ? { stderr: scenario.warning } : {}) });

    const steps = readFileSync(join(dir, 'steps.log'), 'utf8').trim().split('\n').filter(Boolean);
    if (scenario.continued) {
      assert.deepEqual(steps.slice(scenario.steps.length, -1).sort(), ['activity', 'outbox']);
      assert.equal(steps.at(-1), 'collection');
    }
    assert.deepEqual(scenario.continued ? steps.slice(0, scenario.steps.length) : steps, scenario.steps);
  });
}
