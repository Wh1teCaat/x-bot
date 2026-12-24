import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { generateEnglishLifestylePersona, ProfilePersonaStore } from '../scripts/clone_user/profile-persona.ts';
import { pickUniqueLifestyleAvatar, searchUnsplashPhotos } from '../scripts/clone_user/unsplash-avatar.ts';
import { readOwnProfileState, saveProfileIdentity, verifySavedProfileIdentity } from '../scripts/clone_user/profile-identity.ts';
import { shouldSetupBlankProfile } from '../scripts/loop/flow-profile-setup.ts';
import type { LlmClientLike } from '../scripts/browser/llm/llm-driver.ts';

function mockLlm(content: string): LlmClientLike {
  return {
    chat: {
      completions: {
        create: async () => ({ choices: [{ finish_reason: 'stop', message: { content } }] }),
      },
    },
  };
}

test('ProfilePersonaStore tracks used avatars and recent personas', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xbot-persona-'));
  const store = new ProfilePersonaStore(join(dir, 'setup.sqlite'));
  try {
    assert.equal(store.isAvatarUsed('photo_1'), false);
    assert.equal(store.hasPersona('1001'), false);

    store.record('1001', {
      unsplashId: 'photo_1',
      query: 'morning coffee',
      displayName: 'Maya Lin',
      bio: 'iced matcha, weekend walks and disposable film cameras.',
    }, 1000);

    assert.equal(store.isAvatarUsed('photo_1'), true);
    assert.equal(store.hasPersona('1001'), true);
    assert.deepEqual(store.recentPersonas(10), [
      { displayName: 'Maya Lin', bio: 'iced matcha, weekend walks and disposable film cameras.' },
    ]);

    store.recordSkipped('1002', 2000);
    store.recordSkipped('1001', 3000);
    assert.equal(store.hasPersona('1002'), true);
    assert.deepEqual(store.recentPersonas(1), [
      { displayName: 'Maya Lin', bio: 'iced matcha, weekend walks and disposable film cameras.' },
    ]);

    store.record('1002', {
      unsplashId: 'photo_2',
      query: 'old bookstores',
      displayName: 'Alex Reed',
      bio: 'rainy afternoons and quiet bookstore corners.',
    }, 4000);
    assert.equal(store.isAvatarUsed('photo_2'), true);
    assert.equal(store.recentPersonas(1)[0].displayName, 'Alex Reed');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('flow profile setup honors CLI overrides and never opens the store in excluded modes', () => {
  const mainMode = { checkOnly: false, loopOnly: false, copyProfile: false };
  const enabled = { AUTO_SETUP_BLANK_PROFILE: 'true' };
  const noPersona = () => false;
  const unexpectedLookup = () => assert.fail('should skip the local persona lookup');

  assert.equal(shouldSetupBlankProfile(mainMode, {}, unexpectedLookup), false);
  assert.equal(shouldSetupBlankProfile(mainMode, enabled, noPersona), true);
  assert.equal(shouldSetupBlankProfile({ ...mainMode, setupProfile: true }, { AUTO_SETUP_BLANK_PROFILE: 'false' }, noPersona), true);
  assert.equal(shouldSetupBlankProfile({ ...mainMode, setupProfile: false }, enabled, unexpectedLookup), false);

  for (const flag of ['copyProfile', 'loopOnly', 'checkOnly'] as const) {
    assert.equal(shouldSetupBlankProfile({ ...mainMode, [flag]: true, setupProfile: true }, enabled, unexpectedLookup), false);
  }
  assert.equal(shouldSetupBlankProfile({ ...mainMode, setupProfile: true }, enabled, () => true), false);
});

test('generateEnglishLifestylePersona validates English output and rejects duplicates or links', async () => {
  const valid = await generateEnglishLifestylePersona({
    excludeNames: ['Noah Park'],
    excludeBios: ['existing bio text here'],
    client: mockLlm(JSON.stringify({
      displayName: 'Claire Bennett',
      bio: 'coffee shops, late night playlists, and film snapshots around town.',
      avatarQueries: ['iced coffee cafe table', 'film camera street walk'],
    })),
    model: 'mock',
  });
  assert.equal(valid.displayName, 'Claire Bennett');
  assert.equal(valid.avatarQueries.length, 2);

  await assert.rejects(
    generateEnglishLifestylePersona({
      client: mockLlm(JSON.stringify({
        displayName: '中文昵称',
        bio: 'coffee shops and weekend walks',
        avatarQueries: ['coffee'],
      })),
      model: 'mock',
    }),
    /英文昵称/,
  );

  await assert.rejects(
    generateEnglishLifestylePersona({
      client: mockLlm(JSON.stringify({
        displayName: 'Alex Reed',
        bio: 'check my site https://spam.example.com and dm me for promo',
        avatarQueries: ['coffee'],
      })),
      model: 'mock',
    }),
    /英文简介/,
  );

  await assert.rejects(
    generateEnglishLifestylePersona({
      excludeNames: ['claire bennett'],
      client: mockLlm(JSON.stringify({
        displayName: 'Claire Bennett',
        bio: 'rainy afternoons, vinyl records, and quiet bookstore corners.',
        avatarQueries: ['rainy window coffee'],
      })),
      model: 'mock',
    }),
    /重复/,
  );
});

test('searchUnsplashPhotos and pickUniqueLifestyleAvatar skip used photos and never leak access key', async () => {
  const secretKey = 'super-secret-unsplash-key';

  await assert.rejects(
    searchUnsplashPhotos('coffee', {
      accessKey: secretKey,
      fetchImpl: (async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch,
    }),
    err => err instanceof Error && /401/.test(err.message) && !err.message.includes(secretKey),
  );

  const requests: string[] = [];
  let downloadPinged = false;
  const mockFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith('https://api.unsplash.com/search/photos')) {
      assert.equal((init?.headers as Record<string, string>).Authorization, `Client-ID ${secretKey}`);
      return new Response(JSON.stringify({
        results: [
          {
            id: 'used_1',
            width: 800,
            height: 800,
            urls: { regular: 'https://images.unsplash.com/photo-used' },
          },
          {
            id: 'fresh_2',
            width: 1000,
            height: 1000,
            urls: { regular: 'https://images.unsplash.com/photo-fresh' },
            links: { download_location: 'https://api.unsplash.com/photos/fresh_2/download' },
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === 'https://api.unsplash.com/photos/fresh_2/download') {
      downloadPinged = true;
      return new Response('{}', { status: 200 });
    }
    if (url === 'https://images.unsplash.com/photo-fresh') {
      return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as unknown as typeof fetch;

  const picked = await pickUniqueLifestyleAvatar({
    queries: ['morning coffee outdoor'],
    accessKey: secretKey,
    isUsed: id => id === 'used_1',
    fetchImpl: mockFetch,
    random: () => 0,
    perturb: async buf => ({ name: 'avatar.jpg', mimeType: 'image/jpeg', buffer: Buffer.concat([buf, Buffer.from([1])]) }),
  });

  assert.equal(picked.unsplashId, 'fresh_2');
  assert.equal(picked.query, 'morning coffee outdoor');
  assert.equal(downloadPinged, true);
  assert.equal(picked.avatar.buffer.length, 5);
  assert.ok(requests.some(u => u.includes('photo-fresh')));
});

test('pickUniqueLifestyleAvatar retries a search transport failure and a broken CDN response', async () => {
  let searches = 0;
  let downloads = 0;
  const fetchImpl: typeof fetch = async input => {
    if (String(input).startsWith('https://api.unsplash.com/')) {
      if (++searches === 1) {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }) });
      }
      return Response.json({ results: [{ id: 'retry-photo', urls: { regular: 'https://images.unsplash.com/retry-photo' } }] });
    }

    const headers = { 'content-type': 'image/jpeg' };
    if (++downloads === 1) {
      return new Response(new ReadableStream({ start: stream => stream.error(new TypeError('terminated')) }), { headers });
    }
    return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { headers });
  };

  const picked = await pickUniqueLifestyleAvatar({
    queries: ['coffee and books'],
    accessKey: 'fixture',
    isUsed: () => false,
    fetchImpl,
    perturb: async buffer => ({ name: 'avatar.jpg', mimeType: 'image/jpeg', buffer }),
  });
  assert.equal(picked.unsplashId, 'retry-photo');
  assert.equal(searches, 2);
  assert.equal(downloads, 2);
});

test('verifySavedProfileIdentity rereads the profile when text or avatar is still stale', async () => {
  let reads = 0;
  const expected = {
    displayName: 'Elena Vance',
    bio: 'sunlight, espresso and weekend sketches.',
    previousAvatar: null,
    uploadedAvatar: 'https://pbs.twimg.com/profile_images/999/pic.jpg',
  };
  const page = {
    goto: async () => { reads++; },
    waitForTimeout: async () => undefined,
    getByTestId: (id: string) => id === 'UserName' ? {
      first: () => ({ waitFor: async () => undefined, innerText: async () => `${reads < 2 ? 'Old Name' : expected.displayName}\n@tester` }),
    } : {
      getByTestId: () => ({ first: () => ({ innerText: async () => expected.bio }) }),
    },
    locator: () => ({
      first: () => ({ getAttribute: async () => reads < 3
        ? 'https://abs.twimg.com/sticky/default_profile_images/default_profile_400x400.png'
        : 'https://pbs.twimg.com/profile_images/999/pic_200x200.jpg' }),
    }),
  } as unknown as Page;

  const guard = async () => undefined;
  await verifySavedProfileIdentity(page, 'tester', expected, guard);
  assert.equal(reads, 3);
  await assert.rejects(
    verifySavedProfileIdentity(page, 'tester', { ...expected, displayName: 'Unexpected Name' }, guard),
    /未核对到更新的英文显示名称/,
  );
  assert.equal(reads, 6);
});

test('readOwnProfileState detects default avatar/empty bio and saveProfileIdentity fills bio when provided', async () => {
  const filledValues: Record<string, string> = {};
  let active = '';
  const editable = (key: string, initial: string) => ({
    waitFor: async () => undefined,
    inputValue: async () => filledValues[key] ?? initial,
    isEditable: async () => true,
    focus: async () => { active = key; },
    evaluate: async () => active === key,
    fill: async (value: string) => { filledValues[key] = value; },
  });
  const hiddenButton = () => ({
    waitFor: async () => undefined,
    evaluate: async () => ({ hidden: true, enterActivates: true, position: { x: 8, y: 12 } }),
    press: async () => undefined,
    click: async () => assert.fail('background native button should use keyboard activation'),
  });
  const page = {
    goto: async () => null,
    waitForTimeout: async () => undefined,
    waitForEvent: async () => ({ setFiles: async () => undefined }),
    waitForResponse: async (predicate: (r: { request: () => { method: () => string }; url: () => string }) => boolean) => {
      if (predicate({ request: () => ({ method: () => 'POST' }), url: () => 'https://x.com/i/api/1.1/account/update_profile_image.json' })) {
        return { ok: () => true, json: async () => ({ profile_image_url_https: 'https://pbs.twimg.com/profile_images/999/pic_normal.jpg' }) };
      }
      return { ok: () => true, json: async () => ({}) };
    },
    waitForFunction: async () => true,
    keyboard: { insertText: async (character: string) => { filledValues[active] += character; } },
    getByTestId: (id: string) => {
      if (id === 'UserName') {
        return { first: () => ({ waitFor: async () => undefined, innerText: async () => 'OldName\n@tester' }) };
      }
      if (id === 'primaryColumn') {
        return {
          getByTestId: () => ({ first: () => ({ innerText: async () => '' }) }),
        };
      }
      if (id === 'Profile_Save_Button') {
        return hiddenButton();
      }
      return { first: () => ({}) };
    },
    getByRole: () => ({ first: hiddenButton, last: hiddenButton }),
    locator: (selector: string) => {
      if (selector.includes('default_profile_images')) {
        return {
          first: () => ({
            getAttribute: async () => 'https://abs.twimg.com/sticky/default_profile_images/default_profile_400x400.png',
          }),
        };
      }
      if (selector === 'input[name="displayName"]') {
        return editable('displayName', 'OldName');
      }
      if (selector === 'textarea[name="description"]') {
        return editable('bio', '');
      }
      return { first: () => ({ getAttribute: async () => null }) };
    },
  } as unknown as Page;

  const state = await readOwnProfileState(page, 'tester');
  assert.equal(state.isDefaultAvatar, true);
  assert.equal(state.bio, '');
  assert.equal(state.displayName, 'OldName');

  const saved = await saveProfileIdentity(
    page,
    'Elena Vance',
    { name: 'avatar.jpg', mimeType: 'image/jpeg', buffer: Buffer.from([1, 2, 3]) },
    () => undefined,
    { bio: 'sunlight, espresso and weekend sketches.' },
  );
  assert.equal(filledValues.displayName, 'Elena Vance');
  assert.equal(filledValues.bio, 'sunlight, espresso and weekend sketches.');
  assert.equal(saved.uploadedAvatar, 'https://pbs.twimg.com/profile_images/999/pic.jpg');
});
