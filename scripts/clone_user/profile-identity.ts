import type { Page } from 'playwright';
import { pageAction } from '../browser/action-delay.ts';
import { originalAvatarUrl } from './core.ts';

type AvatarFile = { name: string; mimeType: string; buffer: Buffer };

/** 更新 X 设置页的显示名称和头像，等待异步上传完成。 */
export async function saveProfileIdentity(page: Page, name: string, avatar: AvatarFile, guard: () => void) {
  const nameField = page.locator('input[name="displayName"]');
  await nameField.waitFor({ state: 'visible', timeout: 20000 });
  const nameChanged = await nameField.inputValue() !== name;
  if (nameChanged) await pageAction(() => nameField.fill(name), page);

  const previousSrc = await page.locator('img[src*="pbs.twimg.com/profile_images/"]').first()
    .getAttribute('src', { timeout: 1500 }).catch(() => null);
  const previousAvatar = previousSrc && originalAvatarUrl(previousSrc);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 15000 }),
    pageAction(() => {
      guard();
      return page.getByRole('button', { name: /avatar photo|头像照片|大頭照/i }).first().click({ timeout: 15000 });
    }, page),
  ]);
  await pageAction(() => chooser.setFiles(avatar), page);
  const crop = page.getByRole('button', { name: /^(apply|应用|套用)$/i }).last();
  await crop.waitFor({ state: 'visible', timeout: 15000 });
  const avatarUpdate = page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname.endsWith('/account/update_profile_image.json'), { timeout: 40000 }).catch(() => null);
  await pageAction(() => { guard(); return crop.click({ timeout: 15000 }); }, page);
  await crop.waitFor({ state: 'hidden', timeout: 15000 });

  const save = page.getByTestId('Profile_Save_Button');
  const saveEnabled = await page.waitForFunction(() => {
    const button = document.querySelector<HTMLButtonElement>('[data-testid="Profile_Save_Button"]');
    return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true';
  }, undefined, { timeout: 10000 }).then(() => true, () => false);
  if (saveEnabled) {
    await pageAction(() => { guard(); return save.click({ timeout: 15000 }); }, page);
  } else if (nameChanged) {
    throw new Error('显示名称的保存按钮不可用');
  }
  // 名称已保存的重试中，X 可以在应用裁剪时直接更新头像。
  const response = await avatarUpdate;
  if (!response?.ok()) throw new Error('头像上传未确认，请检查资料保存结果');
  const profile = await response.json().catch(() => null);
  const uploadedAvatar = typeof profile?.profile_image_url_https === 'string'
    ? originalAvatarUrl(profile.profile_image_url_https)
    : null;
  return { previousAvatar, uploadedAvatar };
}
