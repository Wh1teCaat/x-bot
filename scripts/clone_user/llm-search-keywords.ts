import { DEFAULT_FASHION_SEARCH_QUERIES, isUserSearchQuery } from '../../src/user-search-query.ts';
import type { LlmClientLike } from '../browser/llm/llm-driver.ts';
import { makeLlm } from '../loop/loop-llm.ts';

const operatorPattern = /\b(?:from|to|filter|min_faves|min_replies|min_retweets|since|until|lang|url):/i;

function sanitizeKeywords(raw: unknown, excludeQueries: string[] = []): string[] {
  if (!Array.isArray(raw)) throw new Error('模型关键词响应缺少 keywords 数组');
  const excludeSet = new Set(excludeQueries.map(q => q.replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const cleaned = entry.replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.length > 80 || /[\r\n\0]/.test(cleaned)) continue;
    if (operatorPattern.test(cleaned)) continue;
    if (!isUserSearchQuery(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (excludeSet.has(key) || seen.has(key)) continue;
    seen.add(key);
    keywords.push(cleaned);
  }
  if (!keywords.length) throw new Error('模型未生成有效的搜索关键词');
  return keywords;
}

export type GenerateKeywordsOptions = {
  seedQueries?: string[];
  excludeQueries?: string[];
  count?: number;
  client?: LlmClientLike;
  model?: string;
};

/** 调用 LLM 生成用于在 X 上搜索相关原创帖子的关键词列表。 */
export async function generatePostSearchKeywords(options: GenerateKeywordsOptions = {}): Promise<string[]> {
  const seedQueries = options.seedQueries?.length ? options.seedQueries : DEFAULT_FASHION_SEARCH_QUERIES;
  const excludeQueries = options.excludeQueries ?? [];
  const count = Math.min(Math.max(Math.round(options.count ?? 4), 2), 8);
  const client = options.client ?? makeLlm();
  const model = options.model ?? process.env.LLM_MODEL;
  if (!model) throw new Error('缺少 LLM_MODEL 配置');

  let isDeepSeek = false;
  try {
    isDeepSeek = Boolean(process.env.LLM_BASE_URL) && new URL(process.env.LLM_BASE_URL!).hostname === 'api.deepseek.com';
  } catch {}

  const systemPrompt = [
    '你是 X (Twitter) 内容运营与博主发掘助手。',
    '根据提供的领域参考词，生成适合在 X 搜索“热门/高互动帖子”的关键词短语，用来找到近期发帖评论活跃的目标领域博主。',
    '要求：',
    `1. 生成 ${count} 个具体、自然、能在 X 搜到高讨论度原创帖子的关键词短语（可结合英语及阿拉伯语/目标领域语言）。`,
    '2. 严禁重复 excludeQueries 中已经搜过的关键词，必须生成新的相关词。',
    '3. 同组关键词覆盖不同的讨论点，例如红毯造型点评、秀场争议、穿搭讨论。优先近期话题，避免往年年份，以及意思相近的多条关键词。每条不超过 40 个字符。',
    '4. 严禁包含 from:、filter:、min_replies: 等高级搜索运算符，不要带引号或换行。',
    '5. 只返回合法 JSON，格式严格为 {"keywords":["词1","词2"]}。',
  ].join('\n');

  const response = await client.chat.completions.create({
    model,
    stream: false,
    temperature: 0.7,
    max_tokens: 512,
    ...(isDeepSeek ? { thinking: { type: 'disabled' } } : {}),
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: JSON.stringify({
          seedQueries: seedQueries.slice(0, 12),
          excludeQueries: excludeQueries.slice(-24),
          count,
        }),
      },
    ],
  });

  const choice = response.choices?.[0];
  const content = choice?.message?.content?.trim();
  if (choice?.finish_reason !== 'stop' || !content) {
    throw new Error(`模型未返回完整关键词 JSON（结束状态：${choice?.finish_reason || '缺失'}）`);
  }

  let parsed: { keywords?: unknown };
  try {
    parsed = JSON.parse(content) as { keywords?: unknown };
  } catch {
    throw new Error('模型返回的关键词 JSON 无效');
  }

  return sanitizeKeywords(parsed.keywords, excludeQueries).slice(0, count);
}

/** 优先使用 LLM 生成帖子搜索关键词；关闭或失败时回退到静态种子词表。 */
export async function resolveTargetSearchKeywords({
  seedQueries,
  excludeQueries,
  enabled,
  client,
  model,
  count,
}: {
  seedQueries: string[];
  excludeQueries?: string[];
  enabled: boolean;
  client?: LlmClientLike;
  model?: string;
  count?: number;
}): Promise<string[]> {
  if (!enabled) return seedQueries;
  try {
    const generated = await generatePostSearchKeywords({ seedQueries, excludeQueries, client, model, count });
    console.log(`LLM 生成帖子搜索关键词：${generated.map(q => `「${q}」`).join('、')}`);
    return generated;
  } catch (error) {
    if (!seedQueries.length) throw error;
    console.warn(`LLM 生成搜索关键词失败，回退到配置词表：${error instanceof Error ? error.message : String(error)}`);
    return seedQueries;
  }
}
