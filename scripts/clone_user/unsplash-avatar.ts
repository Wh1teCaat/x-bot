import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { retryTransient } from '../loop/resilience.ts';

const execFileAsync = promisify(execFile);

export type UnsplashPhoto = {
  id: string;
  downloadUrl: string;
  downloadLocation?: string;
  width: number;
  height: number;
  description: string;
};

export type AvatarUploadFile = {
  name: string;
  mimeType: string;
  buffer: Buffer;
};

function requireAccessKey(accessKey?: string): string {
  const key = (accessKey ?? process.env.UNSPLASH_ACCESS_KEY ?? '').trim();
  if (!key) throw new Error('缺少 UNSPLASH_ACCESS_KEY，请在 .env 中配置 Unsplash Access Key');
  return key;
}

function isAllowedUnsplashHost(urlText: string, expectedHost: string): boolean {
  try {
    const parsed = new URL(urlText);
    return parsed.protocol === 'https:' && parsed.hostname === expectedHost;
  } catch {
    return false;
  }
}

function networkFailure(error: unknown): string | undefined {
  if (!(error instanceof Error)) return;
  if (error.name === 'TimeoutError') return '请求超时';
  if (!(error instanceof TypeError) || !/^(fetch failed|terminated)$/.test(error.message)) return;
  const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
  if (code && /^(EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET)$/.test(code)) {
    return code;
  }
  return error.message;
}

async function requestUnsplash<T>(operation: string, action: () => Promise<T>): Promise<T> {
  const attempts = 3;
  try {
    return await retryTransient(action, {
      attempts,
      classify: error => {
        const reason = networkFailure(error);
        return { kind: reason ? 'transient' : 'manual', reason, retryable: Boolean(reason) };
      },
    });
  } catch (error) {
    const reason = networkFailure(error);
    if (!reason) throw error;
    throw new Error(`${operation}网络请求失败（${reason}，已尝试 ${attempts} 次）`, { cause: error });
  }
}

/** 调用 Unsplash Search API 搜索个人生活向照片。 */
export async function searchUnsplashPhotos(
  query: string,
  options: { accessKey?: string; perPage?: number; fetchImpl?: typeof fetch } = {},
): Promise<UnsplashPhoto[]> {
  const key = requireAccessKey(options.accessKey);
  const fetchImpl = options.fetchImpl ?? fetch;
  const perPage = Math.min(Math.max(Math.round(options.perPage ?? 15), 1), 30);

  const params = new URLSearchParams({
    query: query.trim(),
    per_page: String(perPage),
    content_filter: 'high',
  });
  const payload = await requestUnsplash('Unsplash 搜索', async () => {
    const response = await fetchImpl(`https://api.unsplash.com/search/photos?${params}`, {
      headers: {
        Authorization: `Client-ID ${key}`,
        'Accept-Version': 'v1',
      },
      signal: AbortSignal.timeout(20_000),
    });

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new Error(`Unsplash 鉴权或配额受限（HTTP ${response.status}），请检查 UNSPLASH_ACCESS_KEY 或小时限额`);
      }
      throw new Error(`Unsplash 搜索失败（HTTP ${response.status}）`);
    }

    return await response.json().catch(error => {
      if (error instanceof SyntaxError) return null;
      throw error;
    }) as { results?: unknown[] } | null;
  });
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const photos: UnsplashPhoto[] = [];

  for (const raw of results) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const urls = item.urls as Record<string, unknown> | undefined;
    const candidateUrl = typeof urls?.regular === 'string'
      ? urls.regular
      : typeof urls?.small === 'string'
        ? urls.small
        : '';
    if (!id || !isAllowedUnsplashHost(candidateUrl, 'images.unsplash.com')) continue;

    const links = item.links as Record<string, unknown> | undefined;
    const downloadLocation = typeof links?.download_location === 'string' && isAllowedUnsplashHost(links.download_location, 'api.unsplash.com')
      ? links.download_location
      : undefined;

    photos.push({
      id,
      downloadUrl: candidateUrl,
      downloadLocation,
      width: Number(item.width ?? 0) || 0,
      height: Number(item.height ?? 0) || 0,
      description: String(item.alt_description ?? item.description ?? '').slice(0, 120),
    });
  }

  return photos;
}

/** 在 macOS 上使用 sips 做轻微居中裁剪并重编码为 JPEG，去除原图 EXIF 并保证文件哈希唯一。 */
export async function perturbImageWithSips(
  buffer: Buffer,
  ext: string,
  random: () => number = Math.random,
): Promise<AvatarUploadFile> {
  if (process.platform !== 'darwin') {
    const mimeType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    return { name: `avatar.${ext}`, mimeType, buffer };
  }

  const dir = mkdtempSync(join(tmpdir(), 'xbot-avatar-'));
  const inputPath = join(dir, `raw.${ext}`);
  const outputPath = join(dir, 'avatar.jpg');
  try {
    writeFileSync(inputPath, buffer);
    const { stdout } = await execFileAsync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', inputPath]);
    const w = Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1] ?? 0);
    const h = Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1] ?? 0);
    if (w < 200 || h < 200) {
      const mimeType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      return { name: `avatar.${ext}`, mimeType, buffer };
    }
    const side = Math.min(w, h);
    const ratio = 0.92 + random() * 0.06;
    const targetSide = Math.max(200, Math.min(1080, Math.round(side * ratio)));
    const quality = 86 + Math.floor(random() * 6);
    await execFileAsync('/usr/bin/sips', [
      '--cropToHeightWidth', String(targetSide), String(targetSide),
      '-s', 'format', 'jpeg',
      '-s', 'formatOptions', String(quality),
      inputPath, '--out', outputPath,
    ]);
    const processed = readFileSync(outputPath);
    if (!processed.length || processed.length > 10 * 1024 * 1024) {
      throw new Error('处理后的头像文件大小异常');
    }
    return { name: 'avatar.jpg', mimeType: 'image/jpeg', buffer: processed };
  } catch {
    const mimeType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    return { name: `avatar.${ext}`, mimeType, buffer };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 下载 Unsplash 头像图片，可选触发下载上报并执行去重微扰动处理。 */
export async function downloadAndPerturbAvatar(
  photo: UnsplashPhoto,
  options: {
    accessKey?: string;
    fetchImpl?: typeof fetch;
    random?: () => number;
    perturb?: (buffer: Buffer, ext: string) => Promise<AvatarUploadFile>;
  } = {},
): Promise<AvatarUploadFile> {
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!isAllowedUnsplashHost(photo.downloadUrl, 'images.unsplash.com')) {
    throw new Error('头像下载地址不是受信任的 Unsplash CDN');
  }

  if (photo.downloadLocation) {
    const key = requireAccessKey(options.accessKey);
    await fetchImpl(photo.downloadLocation, {
      headers: { Authorization: `Client-ID ${key}`, 'Accept-Version': 'v1' },
      signal: AbortSignal.timeout(8_000),
    }).catch(() => null);
  }

  const { rawBuffer, contentType } = await requestUnsplash('Unsplash 图片下载', async () => {
    const response = await fetchImpl(photo.downloadUrl, { signal: AbortSignal.timeout(25_000) });
    if (!response.ok) {
      throw new Error(`下载 Unsplash 头像失败（HTTP ${response.status}）`);
    }
    const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
      throw new Error(`不支持的头像格式：${contentType || '未知'}`);
    }
    return { rawBuffer: Buffer.from(await response.arrayBuffer()), contentType };
  });
  if (!rawBuffer.length || rawBuffer.length > 10 * 1024 * 1024) {
    throw new Error('下载的头像为空或超过 10 MB');
  }
  const ext = contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg';
  return options.perturb ? options.perturb(rawBuffer, ext) : perturbImageWithSips(rawBuffer, ext, options.random);
}

/** 按检索词从 Unsplash 挑选尚未给其他账号使用过的生活感头像。 */
export async function pickUniqueLifestyleAvatar(options: {
  queries: string[];
  accessKey?: string;
  isUsed: (unsplashId: string) => boolean;
  fetchImpl?: typeof fetch;
  random?: () => number;
  perturb?: (buffer: Buffer, ext: string) => Promise<AvatarUploadFile>;
}): Promise<{ unsplashId: string; query: string; avatar: AvatarUploadFile }> {
  const random = options.random ?? Math.random;
  for (const query of options.queries) {
    const cleaned = query.trim();
    if (!cleaned) continue;
    const photos = await searchUnsplashPhotos(cleaned, {
      accessKey: options.accessKey,
      fetchImpl: options.fetchImpl,
    });
    const unused = photos.filter(photo => !options.isUsed(photo.id));
    if (!unused.length) continue;

    // 从靠前的结果中随机挑选，既保证相关性又避免不同账号总选第 1 张
    const pool = unused.slice(0, Math.min(unused.length, 8));
    const chosen = pool[Math.floor(random() * pool.length)];
    const avatar = await downloadAndPerturbAvatar(chosen, {
      accessKey: options.accessKey,
      fetchImpl: options.fetchImpl,
      random,
      perturb: options.perturb,
    });
    return { unsplashId: chosen.id, query: cleaned, avatar };
  }
  throw new Error('Unsplash 搜索词均未找到可用的未复用生活向头像');
}
