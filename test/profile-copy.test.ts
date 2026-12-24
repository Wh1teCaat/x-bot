import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { parseHandle, originalAvatarUrl } from '../scripts/clone_user/core.ts';
import { saveProfileIdentity } from '../scripts/clone_user/profile-identity.ts';

test('accepts valid handles and rejects unsafe input', () => {
  assert.equal(parseHandle('@Brand_1'), 'Brand_1');
  for (const value of ['../bad', 'x/y', 'a'.repeat(16), '']) assert.throws(() => parseHandle(value));
});
test('accepts only the X avatar CDN and preserves the original image', () => {
  assert.equal(originalAvatarUrl('https://pbs.twimg.com/profile_images/123/foo_normal.jpg'), 'https://pbs.twimg.com/profile_images/123/foo.jpg');
  assert.equal(originalAvatarUrl('https://pbs.twimg.com/profile_images/123/foo_400x400.jpg'), 'https://pbs.twimg.com/profile_images/123/foo.jpg');
  assert.equal(originalAvatarUrl('https://pbs.twimg.com/profile_images/123/foo_200x200.jpg'), 'https://pbs.twimg.com/profile_images/123/foo.jpg');
  assert.throws(() => originalAvatarUrl('https://evil.example/profile_images/123/x.jpg'));
  assert.throws(() => originalAvatarUrl('http://pbs.twimg.com/profile_images/123/x.jpg'));
});

test('profile copy saves only the display name and avatar', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const page = await browser.newPage();
    const profileAvatar = 'https://pbs.twimg.com/profile_images/123/profile_normal.jpg';
    const avatarWrites: string[] = [];
    const profileWrites: string[] = [];
    await page.route('https://profile.test/**', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/account/update_profile_image.json') {
        avatarWrites.push(route.request().postData() ?? '');
        await route.fulfill({ json: { profile_image_url_https: profileAvatar } });
        return;
      }
      if (pathname === '/account/update_profile.json') {
        profileWrites.push(route.request().postData() ?? '');
        await route.fulfill({ json: {} });
        return;
      }
      await route.fulfill({ contentType: 'text/html', body: `
        <input name="displayName" value="Original name">
        <textarea name="description">Keep this bio</textarea>
        <input name="location" value="Seoul">
        <input name="url" value="https://example.test/">
        <input name="username" value="original_handle">
        <input id="avatar" type="file" hidden>
        <input id="banner" type="file" hidden>
        <button onclick="document.querySelector('#avatar').click()">Add avatar photo</button>
        <button onclick="document.querySelector('#banner').click()">Add banner photo</button>
        <button id="apply" hidden>Apply</button>
        <button data-testid="Profile_Save_Button" id="save">Save</button>
        <img src="https://pbs.twimg.com/profile_images/123/previous_200x200.jpg">
        <script>
          const avatar = document.querySelector('#avatar');
          const apply = document.querySelector('#apply');
          avatar.onchange = () => { apply.hidden = false; };
          apply.onclick = () => { apply.hidden = true; };
          document.querySelector('#save').onclick = () => {
            void fetch('/account/update_profile_image.json', { method: 'POST', body: avatar.files[0].name });
            void fetch('/account/update_profile.json', { method: 'POST', body: document.querySelector('[name=displayName]').value });
          };
        </script>` });
    });
    await page.route('https://pbs.twimg.com/**', route => route.abort());
    await page.goto('https://profile.test/settings/profile');
    const saved = await saveProfileIdentity(page, 'Target name', { name: 'target.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('avatar') }, () => {});
    assert.deepEqual(avatarWrites, ['target.jpg']);
    assert.deepEqual(profileWrites, ['Target name']);
    assert.equal(saved.uploadedAvatar, 'https://pbs.twimg.com/profile_images/123/profile.jpg');
    assert.equal(saved.previousAvatar, 'https://pbs.twimg.com/profile_images/123/previous.jpg');
    assert.equal(await page.locator('[name=displayName]').inputValue(), 'Target name');
    assert.equal(await page.locator('[name=description]').inputValue(), 'Keep this bio');
    assert.equal(await page.locator('[name=location]').inputValue(), 'Seoul');
    assert.equal(await page.locator('[name=url]').inputValue(), 'https://example.test/');
    assert.equal(await page.locator('[name=username]').inputValue(), 'original_handle');
    assert.equal(await page.locator('#banner').inputValue(), '');
  } finally { await browser.close(); }
});
