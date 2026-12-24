/** Non-secret runtime settings; environment overrides are reserved for explicit process/CLI overrides. */
import 'dotenv/config';
import { readFileSync, existsSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parse, stringify } from 'smol-toml';
import { DEFAULT_FASHION_SEARCH_QUERIES } from './user-search-query.ts';
export const configSchema: Record<string, { default: string | number | boolean; label: string; min?: number; max?: number }> = {
  "X_API_ENABLED": {
    "default": false,
    "label": "允许已完成 OAuth 的账号使用 X API"
  },
  "X_ACCOUNT_ACTION_GAP_MIN_MS": {
    "default": 1000,
    "label": "账号关注、私信、发帖最小间隔（毫秒）",
    "min": 0,
    "max": 60000
  },
  "X_ACCOUNT_ACTION_GAP_MAX_MS": {
    "default": 3000,
    "label": "账号关注、私信、发帖最大间隔（毫秒）",
    "min": 0,
    "max": 60000
  },
  "PORT": {
    "default": 3000,
    "label": "服务端口",
    "min": 1,
    "max": 65535
  },
  "X_AUTO_START_LOOP": {
    "default": false,
    "label": "授权后自动启动旧版后台会话"
  },
  "AUTO_SETUP_BLANK_PROFILE": {
    "default": false,
    "label": "启动主流程前自动初始化空白账号头像和英文简介"
  },
  "MIRROR_INTERVAL_MS": {
    "default": 60000,
    "label": "镜像轮询间隔（毫秒）",
    "min": 5000,
    "max": 86400000
  },
  "MIRROR_POST_GAP_MIN_MS": {
    "default": 5000,
    "label": "发帖最小间隔（毫秒）",
    "min": 0,
    "max": 86400000
  },
  "MIRROR_POST_GAP_MAX_MS": {
    "default": 10000,
    "label": "发帖最大间隔（毫秒）",
    "min": 0,
    "max": 86400000
  },
  "MIRROR_POLL_JITTER_MS": {
    "default": 12000,
    "label": "轮询随机抖动（毫秒）",
    "min": 0,
    "max": 86400000
  },
  "MIRROR_REQUEST_JITTER_MS": {
    "default": 800,
    "label": "API 请求随机抖动（毫秒）",
    "min": 0,
    "max": 60000
  },
  "MIRROR_REPLY_DELAY_MS": {
    "default": 18000000,
    "label": "新帖回复采集延迟（毫秒）",
    "min": 0,
    "max": 604800000
  },
  "MIRROR_REPLY_SCHEDULER_MS": {
    "default": 60000,
    "label": "回复调度检查间隔（毫秒）",
    "min": 1000,
    "max": 86400000
  },
  "MIRROR_REPLY_RETRY_MS": {
    "default": 600000,
    "label": "回复采集重试间隔（毫秒）",
    "min": 1000,
    "max": 86400000
  },
  "MIRROR_REPLY_AUTO_YES": {
    "default": false,
    "label": "延迟采集任务自动确认"
  },
  "CLONE_TARGET_MIN_REPLIES": {
    "default": 50,
    "label": "目标帖子最少回复数",
    "min": 1,
    "max": 1000000
  },
  "CLONE_TARGET_MIN_FOLLOWERS": {
    "default": 1000,
    "label": "目标最少粉丝数",
    "min": 1,
    "max": 1000000000
  },
  "CLONE_TARGET_REQUIRED_POSTS": {
    "default": 1,
    "label": "目标符合要求的帖子数",
    "min": 1,
    "max": 3
  },
  "CLONE_TARGET_MAX_CANDIDATES": {
    "default": 0,
    "label": "候选检查数量上限（0 表示不限）",
    "min": 0,
    "max": 10000
  },
  "FASHION_SEARCH_QUERIES": {
    "default": DEFAULT_FASHION_SEARCH_QUERIES.join(','),
    "label": "博主搜索关键词（逗号分隔）"
  },
  "X_BROWSER_EXECUTABLE": {
    "default": "",
    "label": "Chrome 可执行文件（空值使用默认路径）"
  },
  "PROFILE_COPY_CHROME": {
    "default": "",
    "label": "资料复制 Chrome 路径"
  },
  "X_COOKIE_FILE": {
    "default": "",
    "label": "指定 Cookie 文件（空值按账号选择）"
  },
  "X_FOLLOW_ACCOUNT_ID": {
    "default": "",
    "label": "默认关注账号 ID"
  },
  "X_ACTIVITY_ACCOUNT_ID": {
    "default": "",
    "label": "默认关注事件账号 ID"
  },
  "X_EXPORTER24_EXTENSION_ID": {
    "default": "ebcejikneofoobengkjlojmbohgjacne",
    "label": "exporter24 扩展 ID"
  },
  "X_PROFILE_TEMPLATE": {
    "default": "",
    "label": "浏览器模板目录"
  },
  "X_PROFILE_TEMPLATE_SOURCE": {
    "default": "",
    "label": "浏览器模板来源目录"
  },
  "X_BOT_CDP_PORT": {
    "default": 9333,
    "label": "浏览器调试端口",
    "min": 1,
    "max": 65535
  },
  "FOLLOWER_EXPORT_TIMEOUT_MS": {
    "default": 600000,
    "label": "粉丝导出超时（毫秒）",
    "min": 30000,
    "max": 86400000
  },
  "LLM_BROWSER_SELF_HEAL": {
    "default": false,
    "label": "启用 Playwright LLM 异常自愈与弹窗处理"
  },
  "LLM_BROWSER_WARMUP_PROBABILITY": {
    "default": 0,
    "label": "关注批次前触发拟人浏览的概率（百分比）",
    "min": 0,
    "max": 100
  },
  "LLM_BROWSER_WARMUP_MAX_STEPS": {
    "default": 8,
    "label": "单次拟人浏览最大步数",
    "min": 1,
    "max": 30
  },
  "LLM_BROWSER_WARMUP_MAX_MS": {
    "default": 90000,
    "label": "单次拟人浏览最长耗时（毫秒）",
    "min": 10000,
    "max": 600000
  },
  "LLM_TARGET_KEYWORDS_ENABLED": {
    "default": true,
    "label": "使用 LLM 生成目标博主帖子搜索关键词"
  },
  "LLM_TARGET_SEARCH_ENABLED": {
    "default": true,
    "label": "并行使用 DeepSeek 联网搜索并核验目标博主"
  },
  "CLONE_TARGET_ACTIVE_DAYS": {
    "default": 14,
    "label": "目标博主近期活跃时间窗口（天）",
    "min": 1,
    "max": 365
  },
  "CLONE_TARGET_MIN_RECENT_POSTS": {
    "default": 2,
    "label": "目标博主活跃窗口内最少高回复原帖数",
    "min": 1,
    "max": 20
  }
};
export const configPath = process.env.NODE_ENV === 'test' && process.env.X_TEST_DATA_DIR ? resolve(process.env.X_TEST_DATA_DIR, 'config.toml') : resolve('config.toml');
export function validateConfig(input: unknown): Record<string, string | number | boolean> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('配置必须是对象');
  const result = Object.fromEntries(Object.entries(configSchema).map(([key, rule]) => [key, rule.default]));
  for (const [key, value] of Object.entries(input)) {
    const rule = configSchema[key];
    if (!rule) throw new Error(`不支持的运行配置：${key}`);
    if (typeof value !== typeof rule.default) throw new Error(`${key} 类型错误`);
    if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < rule.min! || value > rule.max!)) throw new Error(`${key} 超出范围 ${rule.min}–${rule.max}`);
    if (typeof value === 'string' && (value.length > 4096 || /[\r\n\0]/.test(value))) throw new Error(`${key} 内容无效`);
    if (['X_FOLLOW_ACCOUNT_ID', 'X_ACTIVITY_ACCOUNT_ID'].includes(key) && value && !/^\d{1,19}$/.test(String(value))) throw new Error(`${key} 必须为数字账号 ID`);
    result[key] = value;
  }
  if (Number(result.MIRROR_POST_GAP_MAX_MS) < Number(result.MIRROR_POST_GAP_MIN_MS)) throw new Error('最大发帖间隔不能小于最小间隔');
  if (Number(result.X_ACCOUNT_ACTION_GAP_MAX_MS) < Number(result.X_ACCOUNT_ACTION_GAP_MIN_MS)) throw new Error('账号最大操作间隔不能小于最小间隔');
  return result;
}
export function readRuntimeConfig(path = configPath) {
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const parsed = parse(raw);
  if (Object.keys(parsed).some(key => key !== 'runtime')) throw new Error('配置仅支持 [runtime] 节');
  return { values: validateConfig(parsed.runtime ?? {}), revision: createHash('sha256').update(raw).digest('hex') };
}
export function saveRuntimeConfig(values: unknown, revision: string, path = configPath) {
  const checked = validateConfig(values);
  if (readRuntimeConfig(path).revision !== revision) throw new Error('配置已被其他操作修改，请重新加载后保存');
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, '# 非密钥运行配置；修改后重启服务及任务生效。\n' + stringify({ runtime: checked }), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  return readRuntimeConfig(path);
}
const initial = readRuntimeConfig();
for (const [key, value] of Object.entries(initial.values)) {
  if (process.env[key] === undefined && value !== '') process.env[key] = String(value);
}

/** Each worker fixes its provider at startup; credentials alone never enable X API. */
export function xApiEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.X_API_ENABLED ?? 'false';
  if (!/^(true|false|1|0)$/i.test(value)) throw new Error('X_API_ENABLED 必须为 true 或 false');
  return /^(true|1)$/i.test(value);
}

export function xAccountApiEnabled(account: { authenticated: boolean; accessToken: string | null; invalid: boolean } | null | undefined): boolean {
  return Boolean(account?.authenticated && account.accessToken && !account.invalid && xApiEnabled());
}
