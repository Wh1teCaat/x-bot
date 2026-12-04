import '../../src/runtime-config.ts';
import { AccountStore } from '../../src/account-store.ts';
import { FollowStore } from '../../src/follow-store.ts';
import { requireActiveAccount } from '../account/account-status.ts';
import { getBitBinding } from '../browser/bitbrowser-binding.ts';
import { withExporterLock } from '../browser/exporter-lock.ts';
import { makeLlm } from '../loop/loop-llm.ts';
import { withBitBrowserActivityContext } from './browser-activity.ts';
import { runBrowserDmTest } from './browser-dm-test.ts';
import { verifyBrowserFollowing } from './browser-follow.ts';

const [accountId, peer, flag, handle, sinceFlag, sinceText] = process.argv.slice(2);
const peerUsername = handle?.replace(/^@/, '');
const since = sinceFlag === '--since' && sinceText ? Date.parse(sinceText) : undefined;
if (![accountId, peer].every(id => /^\d{1,19}$/.test(id || '')) || accountId === peer || flag !== '--send-test' || (peerUsername !== undefined && !/^[A-Za-z0-9_]{1,15}$/.test(peerUsername)) || (sinceFlag && !Number.isFinite(since))) {
  throw new Error('用法: npm run dm:web-test -- <发送账号数字ID> <接收方数字ID> --send-test [对方用户名] [--since ISO时间]');
}
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60_000)]);
const root = '.data';
const { username } = requireActiveAccount(accountId);
const apiUrl = (await getBitBinding(accountId))?.apiUrl || process.env.BITBROWSER_API_URL || 'http://127.0.0.1:54345';
const llm = makeLlm();
const readFollowing = () => {
  const follows = new FollowStore(`${root}/following.sqlite`);
  try { return follows.status(accountId, peer) === 'following'; } finally { follows.close(); }
};
try {
  await withExporterLock(async () => {
    await withBitBrowserActivityContext(apiUrl, accountId, signal, async context => {
      const passed = await runBrowserDmTest(context, { accountId, username, peer, root, signal, llm, since,
        isFollowing: page => peerUsername ? verifyBrowserFollowing(page, username, peerUsername, peer) : readFollowing(),
        getPin: () => {
          const store = new AccountStore(root);
          try { return store.getXChatPin(accountId); } finally { store.close(); }
        },
        onStage: stage => console.log(stage),
      });
      if (!passed && !controller.signal.aborted) throw new Error('测试期限内未完成回关与回信');
    });
  }, { lockPath: `${root}/browser-activity-${accountId}.lock`, timeoutMs: 1_000 });
} catch (error) {
  if (!controller.signal.aborted) { console.error(error instanceof Error ? error.message : '网页私信测试未完成'); process.exitCode = 1; }
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
}
