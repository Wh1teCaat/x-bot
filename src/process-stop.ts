/** 按进程树停止任务；发送信号前复核命令，避免使用已被复用的 PID。 */
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
export function processSnapshot() {
  return execFileSync('ps', ['-axo', 'pid=,ppid=,args='], { encoding: 'utf8' }).trim().split('\n').flatMap(line => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    return m ? [{ pid: Number(m[1]), parent: Number(m[2]), command: m[3] }] : [];
  });
}
export async function stopProcessTree(pid: number, includeRoot = true, options: { exclude?: number; rootGraceMs?: number } = {}) {
  const snapshot = processSnapshot();
  const ids = new Set([pid]);
  let size = 0;
  while (size !== ids.size) {
    size = ids.size;
    for (const row of snapshot) if (ids.has(row.parent) && row.pid !== options.exclude) ids.add(row.pid);
  }
  const targets = snapshot.filter(row => ids.has(row.pid) && (includeRoot || row.pid !== pid));
  const signal = (kind: NodeJS.Signals, selected = targets) => {
    const current = new Map(processSnapshot().map(row => [row.pid, row.command]));
    for (const row of selected) if (current.get(row.pid) === row.command) {
      try { process.kill(row.pid, kind); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  };
  if (includeRoot && options.rootGraceMs) {
    signal('SIGTERM', targets.filter(row => row.pid === pid));
    const deadline = Date.now() + options.rootGraceMs;
    while (Date.now() < deadline) {
      const current = new Map(processSnapshot().map(row => [row.pid, row.command]));
      if (!targets.some(row => current.get(row.pid) === row.command)) return;
      await delay(250);
    }
  }
  signal('SIGTERM');
  if (targets.length) { await delay(1500); signal('SIGKILL'); }
}
