import type { Page, Response } from 'playwright';
import { EXPORTER24_EXTENSION_ID } from './exporter24.ts';
import { COMMENTCRATE_EXTENSION_ID } from './extension-packages.ts';

const profile = ['UserByScreenName', 'UserByRestId', 'users/show.json', 'users/lookup.json'];
const timeline = [...profile, 'UserTweets', 'UserTweetsAndReplies', 'statuses/user_timeline.json'];
const operations = {
  login: ['Viewer', 'account/verify_credentials.json', 'account/settings.json'],
  search: timeline,
  discovery: [...timeline, 'SearchTimeline'],
  qualify: profile,
  export: ['TweetDetail', 'TweetResultByRestId', 'TweetResultsByRestIds'],
  'followers-export': [...profile, 'Followers', 'BlueVerifiedFollowers', 'followers/list.json', 'followers/ids.json'],
  follow: [...profile, 'CreateFriendship', 'friendships/create.json'],
  clone: [...profile, 'Viewer', 'account/update_profile.json', 'account/update_profile_image.json', 'account/update_profile_banner.json', 'media/upload.json'],
};
export type XPageTask = keyof typeof operations;

/** Return only the operation name, never URL parameters or account data. */
export function xTaskResponse(response: Response, page: Page, task: XPageTask): string | undefined {
  const url = new URL(response.url());
  if (url.protocol !== 'https:' || !/(^|\.)(x|twitter)\.com$/i.test(url.hostname)) return;
  const request = response.request();
  const worker = request.serviceWorker();
  const frame = worker ? null : response.frame();
  if (frame?.page() === page) {
    if (request.isNavigationRequest() && frame === page.mainFrame()) return 'document';
  } else {
    const extension = task === 'export' ? COMMENTCRATE_EXTENSION_ID
      : task === 'qualify' || task === 'followers-export' ? EXPORTER24_EXTENSION_ID : null;
    if (!extension || !(worker?.url() ?? frame?.url())?.startsWith(`chrome-extension://${extension}/`)) return;
  }
  const operation = url.pathname.match(/^\/(?:i\/api\/)?graphql\/[^/]+\/([^/]+)\/?$/)?.[1]
    ?? url.pathname.match(/^\/(?:i\/api\/)?1\.1\/(.+\.json)$/)?.[1];
  if (operation && operations[task]?.includes(operation)) return operation;
}
