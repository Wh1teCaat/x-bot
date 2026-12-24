import type { Page } from 'playwright';
import { actionDelay, pageAction } from '../browser/action-delay.ts';
import { clickBrowserElement, typeBrowserText } from '../browser/browser-interaction.ts';
import { gotoXPage } from '../browser/x-page-logo.ts';
import { originalAvatarUrl } from './core.ts';

type AvatarFile = { name: string; mimeType: string; buffer: Buffer };

export type OwnProfileState = {
  isDefaultAvatar: boolean;
  bio: string;
  displayName: string;
  avatarSrc: string | null;
};

/** 读取当前账号主页的显示名称、简介及是否为默认头像，用于避免重复修改已配置资料。 */
export async function readOwnProfileState(page: Page, owner: string): Promise<OwnProfileState> {
  if (!/^[A-Za-z0-9_]{1,15}$/.test(owner)) throw new Error('用户名无效');
  await actionDelay(page);
  await gotoXPage(page, `https://x.com/${owner}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  const heading = page.getByTestId('UserName').first();
  const editButton = page.getByTestId('editProfileButton');
  const followers = page.locator(`a[href="/${owner}/followers" i], a[href="/${owner}/verified_followers" i]`).first();
  const readyLocator = typeof heading.or === 'function'
    ? heading.or(editButton).or(followers).first()
    : heading;
  await readyLocator.waitFor({ state: 'visible', timeout: 20_000 });
  const expectedHandle = `@${owner.toLowerCase()}`;
  let displayName = '';
  let bio = '';
  const hasClassicHeading = typeof heading.isVisible === 'function' ? await heading.isVisible().catch(() => false) : true;
  if (hasClassicHeading) {
    const lines = (await heading.innerText()).split('\n').map(x => x.trim()).filter(Boolean);
    if (!lines.some(line => line.toLowerCase() === expectedHandle)) {
      throw new Error('未能确认当前登录账号主页');
    }
    displayName = lines[0] ?? '';
    bio = (await page.getByTestId('primaryColumn').getByTestId('UserDescription').first()
      .innerText({ timeout: 2000 }).catch(() => '')).trim();
  } else {
    // X 新版前端缺少 UserName / UserDescription testid，从 main 区域读取昵称与简介。
    const mainLines = (await page.locator('main, body').first().innerText().catch(() => ''))
      .split('\n').map(x => x.trim()).filter(Boolean);
    const handleIdx = mainLines.findIndex(line => line.toLowerCase() === expectedHandle);
    if (handleIdx < 0) throw new Error('未能确认当前登录账号主页');
    displayName = mainLines[handleIdx - 1] ?? '';
    const nextLine = mainLines[handleIdx + 1] ?? '';
    if (nextLine && nextLine !== displayName && !/^(?:Born |Joined |\d[\d.,KMB]*\s+(?:Following|Followers?)$|Posts$|Replies$|Highlights$|Media$|Likes$|Set up profile$|Edit profile$|加入于|出生日期|正在关注|关注者)/i.test(nextLine)) {
      bio = nextLine;
    }
  }
  const avatar = page.locator('main img[src*="pbs.twimg.com/profile_images/"], main img[src*="abs.twimg.com/sticky/default_profile_images/"]').first();
  const avatarSrc = await avatar.getAttribute('src', { timeout: 5000 }).catch(() => null);
  const isDefaultAvatar = !avatarSrc || avatarSrc.includes('default_profile_images');
  return { isDefaultAvatar, bio, displayName, avatarSrc };
}

/** 资料页可能短暂返回保存前的数据，重新读取几次再判定结果。 */
export async function verifySavedProfileIdentity(
  page: Page,
  owner: string,
  expected: { displayName: string; bio: string; previousAvatar: string | null; uploadedAvatar: string | null },
  guard: () => Promise<void>,
): Promise<void> {
  const normalizeText = (value: string) => value.replace(/\s+/g, ' ').trim();
  let failure: string;
  for (const delay of [2000, 3000, 5000]) {
    await page.waitForTimeout(delay);
    await guard();
    const profile = await readOwnProfileState(page, owner);
    await guard();

    if (normalizeText(profile.displayName) !== normalizeText(expected.displayName)) {
      failure = '保存后未核对到更新的英文显示名称';
      continue;
    }
    if (normalizeText(profile.bio) !== normalizeText(expected.bio)) {
      failure = '保存后未核对到更新的英文简介';
      continue;
    }
    const avatar = !profile.isDefaultAvatar && profile.avatarSrc ? originalAvatarUrl(profile.avatarSrc) : null;
    if (avatar && (expected.uploadedAvatar ? avatar === expected.uploadedAvatar : avatar !== expected.previousAvatar)) return;
    failure = '保存后未能确认新头像已生效，请在浏览器中核查';
  }
  throw new Error(failure);
}

/** 更新 X 设置页的显示名称、可选简介（description）和头像，等待异步上传与保存完成。 */
export async function saveProfileIdentity(
  page: Page,
  name: string,
  avatar: AvatarFile,
  guard: () => void,
  options: { bio?: string } = {},
) {
  const classicNameField = page.locator('input[name="displayName"]');
  const nameField = typeof classicNameField.or === 'function'
    ? classicNameField.or(page.locator('input[name="name"]')).first()
    : classicNameField;
  await nameField.waitFor({ state: 'visible', timeout: 20000 });
  const nameChanged = await nameField.inputValue() !== name;
  if (nameChanged) await pageAction(() => typeBrowserText(page, nameField, name, { replace: true, guard }), page);

  let bioChanged = false;
  if (options.bio !== undefined) {
    const bioField = page.locator('textarea[name="description"]');
    await bioField.waitFor({ state: 'visible', timeout: 15000 });
    bioChanged = await bioField.inputValue() !== options.bio;
    if (bioChanged) await pageAction(() => typeBrowserText(page, bioField, options.bio!, { replace: true, guard }), page);
  }

  const previousSrc = await page.locator('img[src*="pbs.twimg.com/profile_images/"]').first()
    .getAttribute('src', { timeout: 1500 }).catch(() => null);
  const previousAvatar = previousSrc && originalAvatarUrl(previousSrc);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 15000 }),
    pageAction(() => clickBrowserElement(page, page.getByRole('button', { name: /avatar photo|头像照片|大頭照/i }).first(),
      { timeout: 15_000, guard }), page),
  ]);
  await pageAction(() => chooser.setFiles(avatar), page);
  const crop = page.getByRole('button', { name: /^(apply|应用|套用)$/i }).last();
  await crop.waitFor({ state: 'visible', timeout: 15000 });
  const avatarUpdate = page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname.endsWith('/account/update_profile_image.json'), { timeout: 40000 }).catch(() => null);
  await pageAction(() => clickBrowserElement(page, crop, { timeout: 15_000, guard }), page);
  await crop.waitFor({ state: 'hidden', timeout: 15000 });

  const saveTestId = page.getByTestId('Profile_Save_Button');
  const save = typeof saveTestId.or === 'function'
    ? saveTestId.or(page.getByRole('button', { name: /^(save|保存|儲存)$/i })).first()
    : saveTestId;
  const saveEnabled = await page.waitForFunction(() => {
    const button = document.querySelector<HTMLButtonElement>('[data-testid="Profile_Save_Button"]')
      ?? Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(b => /^(save|保存|儲存)$/i.test((b.innerText || '').trim()));
    return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true';
  }, undefined, { timeout: 10000 }).then(() => true, () => false);

  const shouldConfirmProfileText = nameChanged || bioChanged;
  let profileUpdate: Promise<import('playwright').Response | null> | undefined;
  if (saveEnabled) {
    if (shouldConfirmProfileText) {
      profileUpdate = page.waitForResponse(response => response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith('/account/update_profile.json'), { timeout: 30000 }).catch(() => null);
    }
    await pageAction(() => clickBrowserElement(page, save, { timeout: 15_000, guard }), page);
  } else if (shouldConfirmProfileText) {
    throw new Error('显示名称或简介的保存按钮不可用');
  }

  // 名称已保存的重试中，X 可以在应用裁剪时直接更新头像。
  const response = await avatarUpdate;
  if (!response?.ok()) throw new Error('头像上传未确认，请检查资料保存结果');
  if (profileUpdate) {
    const textResponse = await profileUpdate;
    if (!textResponse?.ok()) throw new Error('昵称或简介保存未确认，请检查资料保存结果');
  }
  const profile = await response.json().catch(() => null);
  const uploadedAvatar = typeof profile?.profile_image_url_https === 'string'
    ? originalAvatarUrl(profile.profile_image_url_https)
    : null;
  return { previousAvatar, uploadedAvatar };
}
