import { DatabaseSync } from 'node:sqlite';
import { resetAccountPageCircuit } from './x-page-scope.ts';

const [accountId, ...extra] = process.argv.slice(2);
if (!/^\d{1,19}$/.test(accountId ?? '') || extra.length) {
  console.error('用法：npm run x:page-circuit-reset -- <账号数字ID>');
  process.exit(1);
}
const db = new DatabaseSync('.data/loop.sqlite');
try {
  const reset = resetAccountPageCircuit(db, accountId);
  console.log(reset ? '该账号的 X 页面熔断已解除，采集断点保留。' : '该账号没有可解除的 X 页面熔断。');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally { db.close(); }
