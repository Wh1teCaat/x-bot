import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRuntimeConfig, saveRuntimeConfig, validateConfig, xApiEnabled } from '../src/runtime-config.ts';

test('X API is opt-in and rejects ambiguous configuration', () => {
  assert.equal(validateConfig({}).X_API_ENABLED, false);
  for (const value of [undefined, 'false', '0']) assert.equal(xApiEnabled({ X_API_ENABLED: value }), false);
  for (const value of ['true', '1', 'TRUE']) assert.equal(xApiEnabled({ X_API_ENABLED: value }), true);
  assert.throws(() => xApiEnabled({ X_API_ENABLED: 'yes' }), /X_API_ENABLED/);
  assert.throws(() => validateConfig({ X_API_ENABLED: 'true' }), /类型/);
});

test('automatic blank profile setup is opt-in and requires a boolean setting', () => {
  assert.equal(validateConfig({}).AUTO_SETUP_BLANK_PROFILE, false);
  assert.equal(validateConfig({ AUTO_SETUP_BLANK_PROFILE: true }).AUTO_SETUP_BLANK_PROFILE, true);
  assert.throws(() => validateConfig({ AUTO_SETUP_BLANK_PROFILE: 'true' }), /AUTO_SETUP_BLANK_PROFILE 类型错误/);
});

test('TOML settings validate types, reject secrets and prevent lost updates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xbot-config-')); const path = join(dir, 'config.toml');
  try {
    const initial = readRuntimeConfig(path);
    const saved = saveRuntimeConfig({ ...initial.values, MIRROR_REQUEST_JITTER_MS: 0, FASHION_SEARCH_QUERIES: '时尚,"fashion"' }, initial.revision, path);
    assert.equal(saved.values.MIRROR_REQUEST_JITTER_MS, 0);
    assert.equal(saved.values.FASHION_SEARCH_QUERIES, '时尚,"fashion"');
    assert.throws(() => saveRuntimeConfig(saved.values, initial.revision, path), /重新加载/);
    const raw = readFileSync(path, 'utf8');
    assert.throws(() => saveRuntimeConfig({ PORT: -1 }, saved.revision, path), /范围/);
    assert.equal(readFileSync(path, 'utf8'), raw);
    assert.throws(() => validateConfig({ X_CLIENT_SECRET: 'secret' }), /不支持/);
    assert.throws(() => validateConfig({ X_AUTO_START_LOOP: 'false' }), /类型/);
    assert.throws(() => validateConfig({ MIRROR_POST_GAP_MIN_MS: 20000 }), /最大/);
    assert.throws(() => validateConfig({ X_ACCOUNT_ACTION_GAP_MIN_MS: 4000 }), /最大操作间隔/);
    assert.equal(validateConfig({}).X_ACCOUNT_ACTION_GAP_MIN_MS, 1000);
    assert.equal(validateConfig({}).X_ACCOUNT_ACTION_GAP_MAX_MS, 3000);
    writeFileSync(path, '[runtime]\nPORT = nope');
    assert.throws(() => readRuntimeConfig(path));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
