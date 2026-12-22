import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  authAccountDir, deleteAuthAccount, listAuthAccounts, readAuthAccount,
  saveAuthAccount, summarizeAuthAccount,
} from '../lib/util/auth-vault.js';

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tm-auth-'));
}

function sampleAccount(overrides = {}) {
  return {
    authProvider: 'aliyun',
    accountId: 'aliyun-test-account',
    site: 'cn',
    displayName: '测试账号',
    status: 'active',
    oauth: { accessToken: 'access-token', refreshToken: 'refresh-token', expiresAt: Date.now() + 3600_000 },
    sts: { accessKeyId: 'ak', accessKeySecret: 'sk', securityToken: 'sts', expiresAt: Date.now() + 1800_000 },
    ...overrides,
  };
}

test('auth-vault: 一账号一文件、无 v1 目录，摘要不泄露 token', () => {
  const home = tempHome();
  const dir = authAccountDir('aliyun', home);
  assert.equal(dir, path.join(home, 'storages', 'token-monitor', 'auth', 'aliyun'));
  assert.equal(dir.includes(`${path.sep}v1${path.sep}`), false);

  const saved = saveAuthAccount(sampleAccount(), home);
  assert.equal(saved.authProvider, 'aliyun');
  assert.equal(saved.accountId, 'aliyun-test-account');
  assert.ok(saved.createdAt);
  assert.ok(saved.updatedAt);
  assert.equal(fs.existsSync(path.join(dir, 'aliyun-test-account.json')), true);

  const read = readAuthAccount('aliyun', 'aliyun-test-account', home);
  assert.equal(read.oauth.accessToken, 'access-token');
  const summary = summarizeAuthAccount(read);
  assert.equal(summary.displayName, '测试账号');
  assert.equal(JSON.stringify(summary).includes('access-token'), false);
  assert.equal(JSON.stringify(summary).includes('refresh-token'), false);
  assert.equal(JSON.stringify(summary).includes('STS'), false);
  assert.equal(Object.hasOwn(summary, 'oauth'), false);
  assert.equal(Object.hasOwn(summary, 'sts'), false);
});

test('auth-vault: 列表按更新时间排序，损坏文件不阻止其它账号', () => {
  const home = tempHome();
  saveAuthAccount(sampleAccount({ accountId: 'older', updatedAt: 1000 }), home);
  saveAuthAccount(sampleAccount({ accountId: 'newer', updatedAt: 2000 }), home);
  fs.writeFileSync(path.join(authAccountDir('aliyun', home), 'broken.json'), '{bad json');
  const list = listAuthAccounts('aliyun', home);
  assert.deepEqual(list.map((account) => account.accountId), ['newer', 'older']);
});

test('auth-vault: 保存保留 createdAt，删除只删目标账号', () => {
  const home = tempHome();
  const first = saveAuthAccount(sampleAccount({ createdAt: 123, updatedAt: 456 }), home);
  assert.equal(first.createdAt, 123);
  const second = saveAuthAccount(sampleAccount({ updatedAt: 789 }), home);
  assert.equal(second.createdAt, 123);
  assert.equal(second.updatedAt, 789);

  saveAuthAccount(sampleAccount({ accountId: 'other' }), home);
  deleteAuthAccount('aliyun', 'other', home);
  assert.equal(readAuthAccount('aliyun', 'other', home), null);
  assert.ok(readAuthAccount('aliyun', 'aliyun-test-account', home));
});

test('auth-vault: 非法 accountId 被拒绝', () => {
  const home = tempHome();
  assert.throws(() => saveAuthAccount(sampleAccount({ accountId: '../bad' }), home), /accountId/);
});
