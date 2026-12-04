import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { postId } from '../loop/processed-posts.ts';
import { parseCsv, partitionReplyCandidates } from './reply-candidates.ts';

type ReplyExport = {
  destination: string;
  count: number;
  text?: string;
  stoppedWhy?: string;
  expectedCount?: number;
  plan?: string | null;
};

/** Reuse an unfinished run's verified reply file for the same account and post. */
export async function findSavedReplyExport(db: DatabaseSync, account: string | undefined, url: string, currentRun: string) {
  const id = postId(url);
  if (!account || !id) return;
  const directory = await realpath(resolve('.data/reply-exports')).catch(() => undefined);
  if (!directory) return;
  const rows = db.prepare(`
    SELECT state FROM runs
    WHERE id<>? AND status IN ('failed', 'incomplete') AND stage IN ('filter', 'qualify')
      AND json_valid(state) AND json_extract(state, '$.followAccountId')=?
      AND json_extract(state, '$.phase')='replies'
    ORDER BY updated_at DESC
  `).all(currentRun, account);
  const fileName = new RegExp(`^${id}-\\d+\\.csv$`);
  for (const row of rows) {
    const saved = JSON.parse(String(row.state));
    const replyExport: ReplyExport | undefined = saved.export;
    if (postId(saved.post?.url) !== id || !replyExport || !Number.isSafeInteger(replyExport.count) || replyExport.count < 1 ||
        typeof replyExport.destination !== 'string' || !fileName.test(basename(replyExport.destination))) continue;
    try {
      const file = await realpath(replyExport.destination);
      if (dirname(file) !== directory || !fileName.test(basename(file))) continue;
      const csv = await readFile(file, 'utf8');
      if (parseCsv(csv).length - 1 !== replyExport.count) continue;
      const { direct, remaining } = partitionReplyCandidates(csv, id);
      const verifiedIds = new Set([...direct, ...remaining].flatMap(candidate => candidate.replyIds));
      if (verifiedIds.size === replyExport.count) return { ...replyExport, destination: file };
    } catch {
      // A missing or malformed export cannot be reused.
    }
  }
}
