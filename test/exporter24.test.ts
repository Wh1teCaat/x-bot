/** 验证 exporter24 扩展页读取计数、5 星门槛登录及未安装时的回退。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  EXPORTER24_EXTENSION_ID,
  ensureExporter24Auth, exchangeExporter24Token, exporter24Gate, loginExporter24,
  openExporter24, readExporter24Counts, readExporter24User,
} from '../scripts/browser/exporter24.ts';

function queryInput(press: () => Promise<unknown>, fill = async () => {}) {
  return { first: () => ({ fill, press, isEditable: async () => true, focus: async () => {}, evaluate: async () => true }) };
}

test('reads the two counts from the exporter24 result card', async () => {
  const events: string[] = [];
  const page = {
    context: () => new EventEmitter(),
    waitForTimeout: async () => { events.push('wait'); },
    bringToFront: async () => { events.push('focus'); },
    locator: () => queryInput(async () => { events.push('press'); }, async () => { events.push('clear'); }),
    keyboard: { insertText: async (character: string) => { events.push(character); } },
    getByText: (pattern: RegExp) => ({ first: () => (
      pattern.source.includes('alice')
        ? { waitFor: async () => {} }
        : { innerText: async () => '' }
    ) }),
    getByRole: (_role: string, options: { name: RegExp }) => ({
      first: () => ({
        waitFor: async () => {},
        innerText: async () => options.name.source.includes('Followers') ? 'Followers: 80.5K' : 'Following: 90',
      }),
    }),
  };
  assert.deepEqual(await readExporter24Counts(page as any, 'alice'), { followers: 80500, following: 90 });
  assert.deepEqual(events, ['wait', 'clear', ...'alice', 'wait', 'press']);
});
test('returns null when the extension page cannot be opened', async () => {
  const context = {
    newPage: async () => ({
      waitForTimeout: async () => {},
      goto: async () => { throw new Error('extension not installed'); },
      close: async () => {},
    }),
  };
  assert.equal(await openExporter24(context as any), null);
});

test('preserves the status of an X profile request rejected in exporter24', async () => {
  const context = new EventEmitter();
  const press = async () => context.emit('response', {
    status: () => 429,
    url: () => 'https://x.com/i/api/graphql/id/UserByScreenName',
    request: () => ({ serviceWorker: () => ({ url: () => `chrome-extension://${EXPORTER24_EXTENSION_ID}/js/background.js` }) }),
  });
  const page = {
    context: () => context,
    waitForTimeout: async () => {},
    locator: () => queryInput(press),
    keyboard: { insertText: async () => {} },
    getByText: () => ({ first: () => ({ waitFor: async () => { throw new Error('result card unavailable'); } }) }),
  };
  await assert.rejects(readExporter24Counts(page as any, 'alice'), { status: 429, message: /UserByScreenName/ });
  assert.equal(context.listenerCount('response'), 0);
});

test('detects the 5-star review, sign-in and credits gates', () => {
  assert.equal(exporter24Gate('🎉 Special Offer! 🎉\nLeave us a 5-star review and get unlimited exports for free!'), 'review');
  assert.equal(exporter24Gate('Sign in / Sign up'), 'signin');
  assert.equal(exporter24Gate('Insufficient credits'), 'credits');
  assert.equal(exporter24Gate('Export Follower/Following Profiles\nHistory'), null);
});

test('logs in before use even when no gate is shown and reuses the verified session', async () => {
  let stored: any = null, exchanges = 0, reloads = 0;
  const context = {};
  const page = {
    context: () => context,
    locator: () => ({ innerText: async () => 'Export Follower/Following Profiles' }),
    waitForTimeout: async () => {},
    evaluate: async (_fn: any, arg: any) => typeof arg === 'string' ? stored : (stored = arg.value),
    reload: async () => { reloads++; },
  };
  const options = { token: 'login-code', exchange: async () => { exchanges++; return { name: 'Alice', email: 'a@example.com', avatar: '', token: 'session' }; } };
  assert.equal(await ensureExporter24Auth(page as any, undefined, options), 'logged-in');
  assert.equal(await ensureExporter24Auth({ ...page } as any, undefined, options), 'already');
  assert.equal(exchanges, 1);
  assert.equal(reloads, 1);
});

test('logs in with X_EXPORT_TOKEN when the 5-star gate is shown', async () => {
  let stored: any = { name: 'Old', email: 'old@example.com', avatar: '', token: 'old-token' };
  let reloads = 0;
  let exchanged = '';
  const context = {};
  const page = {
    context: () => context,
    locator: () => ({ innerText: async () => '🎉 Special Offer! 🎉 Leave us a 5-star review and get unlimited exports for free!' }),
    waitForTimeout: async () => {},
    evaluate: async (_fn: any, arg: any) => {
      if (typeof arg === 'string') return stored;
      stored = arg.value;
    },
    reload: async () => { reloads++; },
  };
  const account = { name: 'Alice', email: 'alice@example.com', avatar: '', token: 'session-token' };
  const result = await ensureExporter24Auth(page as any, undefined, {
    token: 'login-code',
    exchange: async code => { exchanged = code; return account; },
  });
  assert.equal(result, 'logged-in');
  assert.equal(exchanged, 'login-code');
  assert.equal(reloads, 1);
  assert.deepEqual(stored, account);
  assert.deepEqual(await readExporter24User(page as any), account);
});

test('reports the missing token instead of silently falling back', async () => {
  const page = { locator: () => ({ innerText: async () => 'Leave us a 5-star review' }) };
  await assert.rejects(
    ensureExporter24Auth(page as any, undefined, { token: '' }),
    /X_EXPORT_TOKEN/,
  );
});

test('writes the exchanged account into extension storage and reloads the page', async () => {
  let stored: any = null;
  let reloads = 0;
  const page = {
    waitForTimeout: async () => {},
    evaluate: async (_fn: any, arg: any) => {
      if (typeof arg === 'string') return stored;
      stored = arg.value;
    },
    reload: async () => { reloads++; },
  };
  const account = { name: 'Alice', email: 'alice@example.com', avatar: 'https://avatar', token: 'session-token' };
  await loginExporter24(page as any, account);
  assert.equal(reloads, 1);
  assert.deepEqual(stored, account);
  assert.deepEqual(await readExporter24User(page as any), account);
});

test('exchanges the login code through the official endpoint', async () => {
  const original = globalThis.fetch;
  let request: { url: string; body: unknown } | null = null;
  globalThis.fetch = (async (url: string, init: any) => {
    request = { url: String(url), body: JSON.parse(String(init.body)) };
    return new Response(JSON.stringify({ token: 'session', user: { email: 'alice@example.com', image: 'https://avatar' } }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }) as any;
  try {
    assert.deepEqual(await exchangeExporter24Token(' login-code '), {
      name: 'alice', email: 'alice@example.com', avatar: 'https://avatar', token: 'session',
    });
    assert.equal(request!.url, 'https://www.exporter24.net/api/user');
    assert.deepEqual(request!.body, { token: 'login-code' });
  } finally {
    globalThis.fetch = original;
  }
});

test('rejects an expired login code', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'invalid' }), {
    status: 401, headers: { 'Content-Type': 'application/json' },
  })) as any;
  try {
    await assert.rejects(exchangeExporter24Token('expired'), /登录失败/);
  } finally {
    globalThis.fetch = original;
  }
});

test('reads public counts without contacting the token endpoint when a token is configured', async () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.X_EXPORT_TOKEN;
  let exchanges = 0;
  const page = {
    context: () => new EventEmitter(),
    waitForTimeout: async () => {},
    locator: () => queryInput(async () => {}),
    keyboard: { insertText: async () => {} },
    getByText: () => ({ first: () => ({ waitFor: async () => {}, innerText: async () => '' }) }),
    getByRole: (_role: string, options: { name: RegExp }) => ({
      first: () => ({
        waitFor: async () => {},
        innerText: async () => options.name.source.includes('Followers') ? 'Followers: 1.5K' : '',
      }),
    }),
  };
  process.env.X_EXPORT_TOKEN = 'login-code';
  globalThis.fetch = async () => {
    exchanges++;
    throw new Error('exporter24 login endpoint unavailable');
  };
  try {
    const counts = await readExporter24Counts(page as any, 'alice');
    assert.equal(exchanges, 0);
    assert.deepEqual(counts, { followers: 1500, following: undefined });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.X_EXPORT_TOKEN;
    else process.env.X_EXPORT_TOKEN = originalToken;
  }
});
