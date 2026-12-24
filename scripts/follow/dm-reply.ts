import '../../src/runtime-config.ts';
import { readFileSync } from 'node:fs';
/** 收到回关事件后生成并发送欢迎私信。 */

/** 校验输入是否为合法的 X 数字用户 ID。 */
const validId = (value: unknown): value is string => typeof value === 'string' && /^\d{1,19}$/.test(value);
function shortReplyOptions() {
  try { if (new URL(process.env.LLM_BASE_URL || '').hostname === 'api.deepseek.com') return { thinking: { type: 'disabled' } }; }
  catch { /* 客户端会报告无效的模型服务地址 */ }
  return {};
}

/** 确保私信首句为字面 "hello"（大小写不敏感）。 */
export function ensureHello(text: string): string {
  const trimmed = text.trim();
  if (/^hello\b/i.test(trimmed)) return trimmed;
  return `hello ${trimmed}`;
}

const CONTACT = '+852 5712 7467';
const hasContact = (text: string) => /\b852[\s().-]*5712[\s().-]*7467\b/.test(text) || text.replace(/\D/g, '').includes('85257127467');
const mentionsWhatsApp = (text: string) => /\bwhats\s*app\b/i.test(text);

type Conversation = Array<{ role: string; text: string }>;
type CustomerReplyOptions = { round?: number; maxRounds?: number; hasIntroducedWhatsApp?: boolean };
type DmInput =
  | { stage: '回关后的第一条私信'; username: string }
  | { stage: '收到对方消息后的回复'; messages: Conversation; round?: number; maxRounds?: number; hasIntroducedWhatsApp?: boolean };

async function completeDm(client: any, input: DmInput, temperature: number, maxTokens: number): Promise<string> {
  const response = await client.chat.completions.create({
    model: process.env.LLM_MODEL, stream: false, temperature, max_tokens: maxTokens,
    ...shortReplyOptions(),
    messages: [
      { role: 'system', content: readFileSync(new URL('./dm-skill.md', import.meta.url), 'utf8') },
      { role: 'user', content: JSON.stringify(input) },
    ],
  });
  const choice = response.choices?.[0];
  const text = choice?.message?.content?.trim();
  if (choice?.finish_reason !== 'stop' || !text) {
    const reason = ['stop', 'length', 'content_filter', 'tool_calls', 'function_call'].includes(choice?.finish_reason) ? choice.finish_reason : 'missing';
    throw Object.assign(new Error('模型未返回完整私信'), { completionReason: reason });
  }
  return text;
}

/** 使用 LLM 生成一句简短的欢迎私信，首句固定为 "hello"，不包含 WhatsApp 引导。 */
export async function generateDmReply(client: any, follower: { username: string }): Promise<string> {
  if (!client) {
    const name = /^[A-Za-z0-9_]{1,15}$/.test(follower.username) ? ` @${follower.username}` : '';
    return `hello${name}, thanks for following and nice to connect with you!`;
  }
  const text = ensureHello(await completeDm(client, { stage: '回关后的第一条私信', username: follower.username }, 0.8, 200));
  return mentionsWhatsApp(text) || hasContact(text) ? 'hello, thanks for following and nice to connect with you!' : text;
}

/** 根据本账号与对方的已记录对话生成后续回复，在最多 maxRounds 轮内完成 WhatsApp 引导。 */
export async function generateCustomerReply(client: any, messages: Conversation, opts: CustomerReplyOptions = {}): Promise<string> {
  const input: DmInput = {
    stage: '收到对方消息后的回复',
    messages,
    ...(opts.round !== undefined ? { round: opts.round, maxRounds: opts.maxRounds ?? 3, hasIntroducedWhatsApp: Boolean(opts.hasIntroducedWhatsApp) } : {}),
  };
  const text = await completeDm(client, input, 0.7, 250);
  const maxRounds = opts.maxRounds ?? 3;
  if (opts.round !== undefined && opts.round >= maxRounds && !opts.hasIntroducedWhatsApp && !hasContact(text)) {
    return `${text} For more information, please add our customer service on WhatsApp at ${CONTACT}.`;
  }
  return text;
}

/** 封装仅连接本机授权服务发送私信的客户端。 */
export class LocalDmClient {
  origin: string;
  fetch: typeof fetch;
  /** 验证本地端口并初始化可替换的请求依赖。 */
  constructor({ port = process.env.PORT || '3000', fetchImpl = fetch } = {}) {
    if (!/^\d{1,5}$/.test(String(port)) || +port < 1 || +port > 65535) throw new Error('PORT 无效');
    this.origin = `http://127.0.0.1:${port}`;
    this.fetch = fetchImpl;
  }
  /** 通过本地服务向目标用户发送一条私信。 */
  async send(accountId: string, recipientId: string, text: string) {
    if (!validId(accountId) || !validId(recipientId)) throw new Error('账号 ID 无效');
    const response = await this.fetch(`${this.origin}/api/accounts/${accountId}/messages`, {
      method: 'POST',
      headers: { 'X-Local-Request': '1', Origin: this.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_id: recipientId, text }),
      signal: AbortSignal.timeout(30000),
    }).catch(error => {
      if (error?.cause?.code === 'ECONNREFUSED') {
        throw Object.assign(new Error('无法连接本地私信 API', { cause: error }), { code: 'local_service_offline' });
      }
      throw error;
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(body.error || `本地服务错误 (${response.status})`), {
        status: response.status, code: body.code, retryAfter: response.headers.get('retry-after'),
      });
    }
    if (body.errors?.length || typeof body.data?.dm_event_id !== 'string') throw new Error('私信发送结果不完整，请人工核查');
    return body;
  }
}

/** 仅在 API 明确没有发送时允许同一条私信切到网页。 */
export function dmApiUnavailable(error: unknown): boolean {
  const failure = error as { status?: number; code?: string } | null;
  if (!failure || failure.code === 'account_suspended') return false;
  return failure.status === 402 || failure.status === 401 ||
    ['dm_api_unavailable', 'follow_api_unavailable', 'local_service_offline'].includes(failure.code ?? '');
}

/** 回关私信串行分发器：按粉丝 ID 去重，失败只记录不阻塞，链式执行。 */
export type ReplyDispatcher = {
  enqueue: (accountId: string, followerId: string, followerUsername: string) => void;
  pending: () => number;
  drain: () => Promise<void>;
};

export function createReplyDispatcher(opts: {
  generate: (follower: { username: string }, accountId: string) => Promise<string>;
  send: (accountId: string, recipientId: string, text: string) => Promise<unknown>;
  onError?: (message: string) => void;
  onSent?: (message: string) => void;
}): ReplyDispatcher {
  const queue = new Set<string>();
  let chain: Promise<void> = Promise.resolve();
  const { generate, send, onError, onSent } = opts;
  return {
    enqueue(accountId, followerId, followerUsername) {
      if (queue.has(followerId)) return;
      queue.add(followerId);
      chain = chain
        .then(async () => {
          const text = await generate({ username: followerUsername }, accountId);
          await send(accountId, followerId, text);
          const message = `已向 @${followerUsername || followerId} 发送回关私信：${text}`;
          if (onSent) onSent(message); else console.log(message);
        })
        .catch((error) => {
          const message = `回关私信发送失败（@${followerUsername || followerId}）：${error instanceof Error ? error.message : String(error)}`;
          if (onError) onError(message); else console.error(message);
        })
        .finally(() => queue.delete(followerId));
    },
    pending() { return queue.size; },
    async drain() { await chain; },
  };
}
