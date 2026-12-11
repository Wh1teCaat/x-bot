/** 验证单轮队列、限流冷却和安全重试的行为与边界。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ResilienceStore } from '../scripts/loop/resilience.ts';
import { createLoopOrchestrator } from '../scripts/loop/loop-orchestrator.ts';
import { nextExporter24LookupRetry, type Exporter24LookupRetry } from '../scripts/browser/exporter-retry.ts';

const pageScope = 'x:101';
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE runs(id TEXT PRIMARY KEY, status TEXT, stage TEXT, state TEXT)');
  const resilience = new ResilienceStore(db);
  let now = 0, id = 0; const timers = new Map();
  const clock = {
    now: () => now,
    setTimer: (fn, ms) => { const n = ++id; timers.set(n, { fn, due: now + ms }); return n; },
    clearTimer: n => timers.delete(n),
    async advance(ms) { now += ms; for (const [key, timer] of [...timers]) if (timer.due <= now) { timers.delete(key); timer.fn(); } await tick(); },
  };
  return { db, resilience, clock, timers };
}

test('search limit persists cooldown, retries probe after failure, then resumes the same run', async () => {
  const { db, resilience, clock } = setup(); let calls = 0, probes = 0;
  const loop = createLoopOrchestrator({ db, pageScope, runId: 'run', ...clock, execute: async ({ resume }) => {
    calls++;
    if (calls === 1) {
      assert.equal(resume, false);
      db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?)').run('run', 'failed', 'search', '{"blogger":"test"}');
      resilience.open(pageScope, '429'); resilience.failure('run', 'search', { kind: 'rate_limit', reason: '429', retryable: false }); return 1;
    }
    assert.equal(resume, true); assert.equal(resilience.circuit(pageScope).state, 'closed');
    db.prepare("UPDATE runs SET status='completed',stage='done' WHERE id='run'").run(); return 0;
  }, probe: async () => ++probes === 2 });
  const done = loop.start(); await tick();
  assert.equal(calls, 1); assert.equal(db.prepare('SELECT next_at FROM cooldowns').get().next_at, 900000);
  await clock.advance(900000); assert.equal(probes, 1); assert.equal(calls, 1); assert.equal(resilience.circuit(pageScope).state, 'open');
  await clock.advance(900000); assert.equal(await done, 'completed'); assert.equal(calls, 2); assert.equal(probes, 2);
  assert.equal(db.prepare('SELECT status FROM loop_jobs').get().status, 'done'); db.close();
});

test('never automatically repeats an interrupted export or follow', async () => {
  for (const stage of ['export', 'follow']) {
    const { db, resilience, clock } = setup(); let calls = 0;
    const loop = createLoopOrchestrator({ db, pageScope, runId: stage, ...clock, probe: async () => { throw new Error('must not probe'); }, execute: async () => {
      calls++; db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?)').run(stage, 'failed', stage, '{}');
      resilience.failure(stage, stage, { kind: 'manual', reason: '需核实', retryable: false }); return 1;
    } });
    assert.equal(await loop.start(), 'manual'); await clock.advance(3600000); assert.equal(calls, 1); db.close();
  }
});

test('exporter24 delays the saved lookup independently of X and keeps its deadline across a restart', async () => {
  const { db, resilience, clock } = setup();
  let calls = 0, retry: Exporter24LookupRetry | undefined;
  const options = { db, pageScope, runId: 'exporter-lookup', ...clock,
    probe: async () => assert.fail('exporter24 must not use the X page probe'),
    execute: async ({ resume }) => {
      assert.equal(resume, calls > 0);
      calls++;
      retry = nextExporter24LookupRetry('candidate', retry, clock.now());
      db.prepare("INSERT INTO runs VALUES (?, 'failed', 'qualify', ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state")
        .run('exporter-lookup', JSON.stringify({ exporterLookupRetry: retry }));
      resilience.failure('exporter-lookup', 'qualify', { kind: 'exporter', reason: '429', retryable: false });
      return 1;
    },
  };
  const first = createLoopOrchestrator(options);
  const interrupted = first.start(); await tick();
  assert.equal(calls, 1);
  await clock.advance(30_000);
  first.close();
  assert.equal(await interrupted, 'stopped');
  const restarted = createLoopOrchestrator(options);
  const done = restarted.start(); await tick();
  for (const [index, ms] of [30_000, 300_000, 600_000, 900_000].entries()) {
    assert.equal(resilience.circuit(pageScope), undefined);
    assert.equal(db.prepare('SELECT status FROM loop_jobs').get().status, 'exporter_wait');
    await clock.advance(ms - 1);
    assert.equal(calls, index + 1);
    await clock.advance(1);
    assert.equal(calls, index + 2);
  }
  assert.equal(await done, 'manual');
  assert.equal(calls, 5);
  db.close();
});

test('a logo-only X page during comment export can resume after the page probe', async () => {
  const { db, resilience, clock } = setup();
  let calls = 0;
  const loop = createLoopOrchestrator({ db, pageScope, runId: 'logo-export', ...clock,
    probe: async () => true,
    execute: async ({ resume }) => {
      calls++;
      if (!resume) {
        db.prepare("INSERT INTO runs VALUES ('logo-export','failed','export','{}')").run();
        resilience.open(pageScope, 'X 页面加载超时，只显示 X Logo');
        resilience.failure('logo-export', 'export', { kind: 'page_logo', reason: 'X Logo', retryable: false });
        return 1;
      }
      db.prepare("UPDATE runs SET status='completed',stage='done'").run();
      return 0;
    },
  });
  const done = loop.start(); await tick();
  assert.equal(calls, 1);
  assert.equal(db.prepare('SELECT status FROM loop_jobs').get().status, 'cooldown');
  await clock.advance(900_000);
  assert.equal(await done, 'completed');
  assert.equal(calls, 2);
  assert.equal(resilience.circuit(pageScope).state, 'closed');
  db.close();
});

test('an explicit comment export restart waits for X recovery and resumes the saved run', async () => {
  const { db, resilience, clock } = setup();
  db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?)').run('export', 'failed', 'export', '{}');
  resilience.open(pageScope, 'HTTP 429');
  const executions: unknown[] = [];
  const options = { db, pageScope, runId: 'export', ...clock, resumeCommentExport: true, probe: async () => false,
    execute: async request => { executions.push(request); db.prepare("UPDATE runs SET status='completed',stage='done' WHERE id='export'").run(); return 0; } };
  assert.equal(await createLoopOrchestrator(options).start(), 'manual');
  assert.deepEqual(executions, []);
  db.prepare("UPDATE circuits SET state='closed' WHERE scope=?").run(pageScope);
  assert.equal(await createLoopOrchestrator(options).start(), 'completed');
  assert.deepEqual(executions, [{ runId: 'export', resume: true }]);
  db.close();
});

test('a temporary model failure stops for manual review instead of auto-retrying', async () => {
  const { db, resilience, clock } = setup(); let calls = 0;
  const loop = createLoopOrchestrator({ db, pageScope, runId: 'retry', ...clock, probe: async () => false, execute: async () => {
    calls++; db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?)').run('retry', 'failed', 'evaluate', '{}');
    resilience.failure('retry', 'evaluate', { kind: 'transient', reason: 'timeout', retryable: true }); return 1;
  } });
  assert.equal(await loop.start(), 'manual'); await clock.advance(3600000);
  assert.equal(calls, 1); db.close();
});

test('restarts a persisted cooldown without launching the failed run early', async () => {
  const { db, resilience, clock } = setup(); let executions = 0;
  db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?)').run('resume', 'failed', 'search', '{"blogger":"test"}');
  resilience.open(pageScope, '429');
  const options = { db, pageScope, runId: 'resume', ...clock, execute: async () => { executions++; db.prepare("UPDATE runs SET status='completed',stage='done'").run(); return 0; } };
  const first = createLoopOrchestrator({ ...options, probe: async () => false });
  db.prepare("INSERT INTO loop_jobs(id,status) VALUES ('resume','cooldown')").run();
  const firstDone = first.start(); await tick(); first.close(); assert.equal(await firstDone, 'stopped');
  const second = createLoopOrchestrator({ ...options, probe: async () => true });
  const done = second.start(); await tick(); assert.equal(executions, 0);
  await clock.advance(900000); assert.equal(await done, 'completed'); assert.equal(executions, 1); db.close();
});

test('follow rate limit uses one half-open probe, cools again on failure and resumes after success', async () => {
  const { db, resilience, clock } = setup(); let calls = 0, probes = 0;
  const loop = createLoopOrchestrator({ db, pageScope, runId: 'follow', ...clock, probe: async () => { throw Error('must not use search probe'); }, execute: async ({ probe }) => {
    calls++;
    if (calls === 1) {
      db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?)').run('follow', 'failed', 'follow', '{}');
      resilience.open(pageScope, '429'); resilience.failure('follow', 'follow', { kind: 'rate_limit', reason: '429', retryable: false }); return 1;
    }
    if (probe) {
      assert.equal(resilience.circuit(pageScope).state, 'half_open');
      if (++probes === 1) { resilience.open(pageScope, '429'); return 1; }
      db.prepare("UPDATE runs SET status='probe_succeeded'").run(); return 0;
    }
    assert.equal(resilience.circuit(pageScope).state, 'closed');
    db.prepare("UPDATE runs SET status='completed',stage='done'").run(); return 0;
  } });
  const done = loop.start(); await tick(); assert.equal(calls, 1);
  await clock.advance(900000); assert.equal(probes, 1); assert.equal(resilience.circuit(pageScope).state, 'open'); assert.equal(calls, 2);
  await clock.advance(900000); assert.equal(await done, 'completed'); assert.equal(probes, 2); assert.equal(calls, 4); db.close();
});

test('an uncertain follow result stops instead of repeating the action', async () => {
  const { db, resilience, clock } = setup(); let calls = 0, uncertain = false;
  const loop = createLoopOrchestrator({ db, pageScope, runId: 'uncertain', ...clock, probe: async () => false, hasUncertain: async () => uncertain, execute: async ({ probe }) => {
    calls++;
    if (!probe) { db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?)').run('uncertain', 'failed', 'follow', '{}'); resilience.open(pageScope, '429'); return 1; }
    uncertain = true; return 1;
  } });
  const done = loop.start(); await tick(); await clock.advance(900000);
  assert.equal(await done, 'manual'); await clock.advance(3600000); assert.equal(calls, 2); assert.equal(resilience.circuit(pageScope).state, 'open'); db.close();
});

test('another account runs and recovers on its own deadline while the first account cools down', async () => {
  const { db, resilience, clock } = setup();
  const probes: string[] = [];
  function makeLoop(runId: string, scope: string) {
    return createLoopOrchestrator({ db, runId, pageScope: scope, ...clock, execute: async ({ resume }) => {
      if (!resume) {
        db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?)').run(runId, 'failed', 'search', '{}');
        resilience.open(scope, '429');
        return 1;
      }
      db.prepare("UPDATE runs SET status='completed' WHERE id=?").run(runId);
      return 0;
    }, probe: async () => { probes.push(runId); return true; } });
  }
  const first = makeLoop('a', 'x:101'), second = makeLoop('b', 'x:102');
  const firstDone = first.start(); await tick();
  await clock.advance(60_000);
  const secondDone = second.start(); await tick();
  assert.deepEqual(db.prepare('SELECT scope, next_at FROM cooldowns ORDER BY scope').all().map(row => Object.values(row)),
    [['x:101', 900_000], ['x:102', 960_000]]);
  await clock.advance(840_000);
  assert.equal(await firstDone, 'completed');
  assert.equal(resilience.circuit('x:102')?.state, 'open');
  assert.deepEqual(probes, ['a']);
  await clock.advance(60_000);
  assert.equal(await secondDone, 'completed');
  assert.deepEqual(probes, ['a', 'b']);
  db.close();
});
