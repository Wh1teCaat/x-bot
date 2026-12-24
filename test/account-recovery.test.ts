import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExporterTransientError, isResultCardTimeout, nextExporter24LookupRetry, rateLimitDeadline } from '../scripts/browser/exporter-retry.ts';
import { assertBrowserOwner } from '../scripts/browser/browser-account-task.ts';
import { XVerificationRequired, isXVerification } from '../scripts/browser/x-verification.ts';
import { readXPorterFollowerBatch } from '../scripts/browser/xporter.ts';
import { classifyFailure } from '../scripts/loop/resilience.ts';

test('429 respects the longest server deadline and never triggers profile fallback', () => {
  const now = 1800000000000;
  const reset = rateLimitDeadline({'retry-after':'1200','x-rate-limit-reset':'1800001800'},now);
  const error = new ExporterTransientError('429', undefined, 429, reset);
  assert.equal(nextExporter24LookupRetry('alice',undefined,now,error).nextAt, now + 1800000);
  assert.equal(rateLimitDeadline({'retry-after':new Date(now+2400000).toUTCString()},now),now+2400000);
  assert.equal(nextExporter24LookupRetry('alice',undefined,now,new ExporterTransientError('429',undefined,429)).nextAt,now+900000);
  assert.equal(isResultCardTimeout(error),false);
  assert.equal(isResultCardTimeout(Object.assign(new Error('locator.waitFor: Timeout 10000ms exceeded.'),{name:'TimeoutError'})),true);
  assert.equal(isResultCardTimeout(Object.assign(new Error('page.goto: Timeout'),{name:'TimeoutError'})),false);
});

test('verification redirects stop owner checks without guessing identity', async () => {
  for (const path of ['/account/access','/i/flow/verify?next=1','/i/flow/challenge']) {
    await assert.rejects(assertBrowserOwner({url:()=> 'https://x.com'+path} as any,'alice'),XVerificationRequired);
  }
  assert.equal(isXVerification('https://x.com/account/accessibility'),false);
  assert.equal(isXVerification('https://example.com/account/access'),false);
  assert.equal(classifyFailure(new XVerificationRequired(),'qualify').kind,'manual');
});

test('XPorter authentication failure never commits partially read rows', async () => {
  const checkpoint = {taskId:'xporter:123',offset:400,due:0,done:false};
  const page = { evaluate: async (_fn, arg) => arg ? {startedAt:123, username:'alice',exportMode:'followers',tweetCount:400,status:'error',error:'AUTH_ERROR',running:false} : {account:'1',startedAt:123} };
  await assert.rejects(readXPorterFollowerBatch(page as any,'1','alice',checkpoint,()=>{}),error => {
    assert.match(classifyFailure(error,'followers-export').reason,/认证失败/);
    return true;
  });
  assert.equal(checkpoint.offset,400);
});

import { DatabaseSync } from 'node:sqlite';
import { resumableExporterLookup } from '../scripts/browser/exporter-retry.ts';

test('restart resumes only the latest matching read-only lookup', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE runs(id,status,stage,state,updated_at)');
  const state = JSON.stringify({version:5,followAccountId:'42',blogger:'Alice',phase:'replies',singlePost:false,
    options:{language:null,evaluate:false},exporterLookupRetry:{username:'bob',attempts:5,nextAt:null}});
  db.prepare("INSERT INTO runs VALUES('old','failed','qualify',?,1)").run(state);
  assert.equal(resumableExporterLookup(db,'42','alice',undefined,false),'old');
  assert.equal(resumableExporterLookup(db,'42','other',undefined,false),undefined);
  assert.equal(resumableExporterLookup(db,'42','alice',undefined,true),undefined);
  assert.equal(resumableExporterLookup(db,'43','alice',undefined,false),undefined);
  db.prepare("INSERT INTO runs VALUES('new','completed','done',?,2)").run(state);
  assert.equal(resumableExporterLookup(db,'42','alice',undefined,false),undefined);
  db.close();
});
