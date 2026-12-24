import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LlmClientLike } from '../browser/llm/llm-driver.ts';
import { makeLlm } from '../loop/loop-llm.ts';

export type GeneratedPersona = {
  displayName: string;
  bio: string;
  avatarQueries: string[];
};

/** 持久化已分配的英文个人生活向人设与 Unsplash 头像 ID，避免多账号雷同。 */
export class ProfilePersonaStore {
  private db: DatabaseSync;

  constructor(path = '.data/profile-setup.sqlite') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS used_avatars (
        unsplash_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        query TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS used_personas (
        account_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        bio TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  isAvatarUsed(unsplashId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM used_avatars WHERE unsplash_id=?').get(unsplashId));
  }

  hasPersona(accountId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM used_personas WHERE account_id=?').get(accountId));
  }

  recentPersonas(limit = 30): Array<{ displayName: string; bio: string }> {
    const rows = this.db.prepare(
      "SELECT display_name, bio FROM used_personas WHERE display_name <> '' ORDER BY created_at DESC LIMIT ?",
    ).all(Math.max(1, Math.min(limit, 100))) as Array<{ display_name: string; bio: string }>;
    return rows.map(row => ({ displayName: row.display_name, bio: row.bio }));
  }

  /** 空记录表示已确认账号有头像及简介，无需再次初始化。 */
  recordSkipped(accountId: string, now = Date.now()) {
    this.db.prepare(
      `INSERT INTO used_personas (account_id, display_name, bio, created_at) VALUES (?, '', '', ?)
       ON CONFLICT(account_id) DO NOTHING`,
    ).run(accountId, now);
  }

  record(accountId: string, entry: { unsplashId: string; query: string; displayName: string; bio: string }, now = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(
        `INSERT INTO used_avatars (unsplash_id, account_id, query, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(unsplash_id) DO UPDATE SET account_id=excluded.account_id, query=excluded.query, created_at=excluded.created_at`,
      ).run(entry.unsplashId, accountId, entry.query, now);
      this.db.prepare(
        `INSERT INTO used_personas (account_id, display_name, bio, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET display_name=excluded.display_name, bio=excluded.bio, created_at=excluded.created_at`,
      ).run(accountId, entry.displayName, entry.bio, now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    this.db.close();
  }
}

const englishPrintablePattern = /^[\x20-\x7E]+$/;
const forbiddenContentPattern = /https?:\/\/|www\.|\.com\b|\.io\b|\.co\b|@|\b(?:dm me|follow back|crypto|airdrop|promo|affiliate|discount|link in bio|official)\b/i;

function normalizeSpaces(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function validatePersona(
  raw: unknown,
  excludeNames: string[],
  excludeBios: string[],
): GeneratedPersona {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('模型人设输出必须是 JSON 对象');
  }
  const data = raw as Record<string, unknown>;
  const displayName = typeof data.displayName === 'string' ? normalizeSpaces(data.displayName) : '';
  const bio = typeof data.bio === 'string' ? normalizeSpaces(data.bio) : '';

  if (displayName.length < 2 || displayName.length > 30 || !englishPrintablePattern.test(displayName) || forbiddenContentPattern.test(displayName)) {
    throw new Error('模型生成的英文昵称格式无效');
  }
  if (bio.length < 15 || bio.length > 160 || !englishPrintablePattern.test(bio) || forbiddenContentPattern.test(bio)) {
    throw new Error('模型生成的英文简介格式无效或包含禁止内容');
  }
  if (excludeNames.some(n => normalizeSpaces(n).toLowerCase() === displayName.toLowerCase())) {
    throw new Error('模型生成的英文昵称与历史账号重复');
  }
  if (excludeBios.some(b => normalizeSpaces(b).toLowerCase() === bio.toLowerCase())) {
    throw new Error('模型生成的英文简介与历史账号重复');
  }

  if (!Array.isArray(data.avatarQueries)) {
    throw new Error('模型人设缺少 avatarQueries 数组');
  }
  const seenQueries = new Set<string>();
  const avatarQueries: string[] = [];
  for (const item of data.avatarQueries) {
    if (typeof item !== 'string') continue;
    const cleaned = normalizeSpaces(item);
    if (cleaned.length < 3 || cleaned.length > 60 || !englishPrintablePattern.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seenQueries.has(key)) continue;
    seenQueries.add(key);
    avatarQueries.push(cleaned);
  }
  if (!avatarQueries.length) {
    throw new Error('模型未生成有效的英文头像检索词');
  }

  return { displayName, bio, avatarQueries: avatarQueries.slice(0, 4) };
}

export type GeneratePersonaOptions = {
  excludeNames?: string[];
  excludeBios?: string[];
  client?: LlmClientLike;
  model?: string;
};

/** 调用 LLM 生成纯英文个人生活向人设（昵称、简介及 Unsplash 搜图关键词）。 */
export async function generateEnglishLifestylePersona(options: GeneratePersonaOptions = {}): Promise<GeneratedPersona> {
  const client = options.client ?? makeLlm();
  const model = options.model ?? process.env.LLM_MODEL;
  if (!model) throw new Error('缺少 LLM_MODEL 配置');

  const excludeNames = options.excludeNames ?? [];
  const excludeBios = options.excludeBios ?? [];

  let isDeepSeek = false;
  try {
    isDeepSeek = Boolean(process.env.LLM_BASE_URL) && new URL(process.env.LLM_BASE_URL!).hostname === 'api.deepseek.com';
  } catch {}

  const themes = [
    'morning coffee & cozy cafe journaling',
    'casual film photography & weekend walks',
    'indoor plants, books & rainy afternoons',
    'minimalist everyday style & thrifting',
    'home cooking, matcha & late night playlists',
    'city cycling, sunset skies & analog music',
    'cat owner, sketchbook & quiet mornings',
    'weekend bakery runs & travel snapshots',
  ];
  const themeHint = themes[Math.floor(Math.random() * themes.length)];

  const systemPrompt = [
    'You generate authentic, ordinary personal English Twitter/X account personas.',
    'Requirements:',
    '1. Language: strictly natural, casual English only (ASCII characters, no emojis or non-ASCII symbols needed).',
    '2. displayName: realistic everyday personal name or casual nickname (2-24 chars), NOT a brand, media page, or celebrity.',
    '3. bio: natural personal lifestyle bio (30-120 chars, max 160 chars). Casual, human tone about everyday hobbies/vibes. NO URLs, NO @mentions, NO promo/crypto/DM phrases, at most 1 hashtag or none.',
    '4. avatarQueries: 3 concrete English Unsplash photo search phrases for candid, authentic personal lifestyle photos matching the persona (e.g. "iced coffee sunny cafe table", "person walking city street film", "cat sleeping near window light"). Avoid studio celebrity headshots or corporate stock photos.',
    '5. Never reuse any name in excludeNames or bio in excludeBios.',
    '6. Output strict JSON only: {"displayName":"...","bio":"...","avatarQueries":["...","...","..."]}',
  ].join('\n');

  const response = await client.chat.completions.create({
    model,
    stream: false,
    temperature: 0.85,
    max_tokens: 512,
    ...(isDeepSeek ? { thinking: { type: 'disabled' } } : {}),
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: JSON.stringify({
          suggestedVibe: themeHint,
          excludeNames: excludeNames.slice(-30),
          excludeBios: excludeBios.slice(-20),
        }),
      },
    ],
  });

  const choice = response.choices?.[0];
  const content = choice?.message?.content?.trim();
  if (choice?.finish_reason !== 'stop' || !content) {
    throw new Error(`模型未返回完整人设 JSON（结束状态：${choice?.finish_reason || '缺失'}）`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error('模型返回的人设 JSON 无效');
  }

  return validatePersona(parsed, excludeNames, excludeBios);
}
