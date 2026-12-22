import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  aliyunOAuthSiteForProvider, cancelAliyunOAuth, clearAliyunOAuthAccounts,
  disposeAliyunOAuth, getAliyunAccessCredential, getAliyunOAuthCredential,
  migrateLegacyAliyunCredentials, pollAliyunOAuth, saveAliyunAccessKey,
  startAliyunOAuth,
} from '../lib/util/oauth/aliyun-oauth.js';
import { listAuthAccounts, saveAuthAccount } from '../lib/util/auth-vault.js';
import {
  credentialFilePath, readStoredCredential, saveStoredCredential,
} from '../lib/util/credential-store.js';

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tm-aliyun-oauth-'));
}

test('aliyun-oauth: providerId → 国内/国际区域', () => {
  assert.equal(aliyunOAuthSiteForProvider('qwen-token-plan-cn'), 'cn');
  assert.equal(aliyunOAuthSiteForProvider('qwen-token-plan-individual-cn'), 'cn');
  assert.equal(aliyunOAuthSiteForProvider('aliyun-bailian'), 'cn');
  assert.equal(aliyunOAuthSiteForProvider('qwen-token-plan'), 'intl');
  assert.equal(aliyunOAuthSiteForProvider('unknown'), null);
});

test('aliyun-oauth: PKCE 授权回调后保存账号，返回的 STS 可读取但 token 不出前端摘要', async () => {
  const oldHome = process.env.DSH_HOME;
  const oldFetch = globalThis.fetch;
  const home = tempHome();
  process.env.DSH_HOME = home;
  const calls = [];
  const idToken = `x.${Buffer.from(JSON.stringify({ sub: 'user-123', name: '测试账号' })).toString('base64url')}.x`;
  const tokenData = {
    access_token: 'access-token-value',
    refresh_token: 'refresh-token-value',
    token_type: 'Bearer',
    expires_in: 3600,
    id_token: idToken,
  };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    calls.push({ target, init });
    if (target === 'https://oauth.aliyun.com/v1/token') {
      assert.equal(init.method, 'POST');
      assert.match(init.headers['content-type'], /application\/x-www-form-urlencoded/);
      assert.match(String(init.body), /grant_type=authorization_code/);
      assert.match(String(init.body), /code=test-code/);
      assert.match(String(init.body), /code_verifier=/);
      return new Response(JSON.stringify(tokenData), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target === 'https://oauth.aliyun.com/v1/exchange') {
      assert.equal(init.headers.authorization, 'Bearer access-token-value');
      return new Response(JSON.stringify({
        AccessKeyId: 'STS_AK',
        AccessKeySecret: 'STS_SK',
        SecurityToken: 'STS_SECURITY_TOKEN',
        Expiration: new Date(Date.now() + 3600_000).toISOString(),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
  try {
    const flow = await startAliyunOAuth('cn');
    const auth = new URL(flow.authUrl);
    assert.equal(auth.origin + auth.pathname, 'https://signin.aliyun.com/oauth2/v1/auth');
    assert.equal(auth.searchParams.get('response_type'), 'code');
    assert.equal(auth.searchParams.get('client_id'), '4001958595402383681');
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    assert.match(auth.searchParams.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
    assert.match(auth.searchParams.get('scope'), /openid/);
    assert.match(auth.searchParams.get('scope'), /bailian\/cli/);

    const callback = new URL(auth.searchParams.get('redirect_uri'));
    callback.searchParams.set('code', 'test-code');
    callback.searchParams.set('state', auth.searchParams.get('state'));
    const callbackResponse = await oldFetch(callback.toString());
    assert.equal(callbackResponse.status, 200);

    let result;
    for (let i = 0; i < 200; i += 1) {
      result = pollAliyunOAuth(flow.flowId);
      if (result.status !== 'pending') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(result.status, 'done');
    assert.equal(result.account.displayName, '测试账号');
    assert.equal(result.account.accountId, 'cn-oauth');
    assert.equal(JSON.stringify(result).includes('access-token-value'), false);
    assert.equal(JSON.stringify(result).includes('refresh-token-value'), false);
    assert.equal(JSON.stringify(result).includes('STS_SECURITY_TOKEN'), false);

    const accounts = listAuthAccounts('aliyun');
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].oauth.accessToken, 'access-token-value');
    assert.equal(accounts[0].sts.accessKeyId, 'STS_AK');
    assert.equal(fs.existsSync(path.join(home, 'storages', 'token-monitor', 'auth', 'aliyun', `${accounts[0].accountId}.json`)), true);

    const credential = await getAliyunOAuthCredential('cn');
    assert.deepEqual(credential, {
      accessKeyId: 'STS_AK',
      accessKeySecret: 'STS_SK',
      securityToken: 'STS_SECURITY_TOKEN',
    });
    assert.equal(calls.filter((call) => call.target.endsWith('/v1/token')).length, 1);
  } finally {
    disposeAliyunOAuth();
    globalThis.fetch = oldFetch;
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
  }
});

test('aliyun-oauth: 取消流程后 poll 返回过期', async () => {
  const flow = await startAliyunOAuth('intl');
  assert.equal(cancelAliyunOAuth(flow.flowId), true);
  assert.equal(pollAliyunOAuth(flow.flowId).status, 'expired');
});

test('aliyun-oauth: 旧 credentials.json 的 AccessKey 自动迁入 auth/aliyun 并移除旧文件', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = tempHome();
  process.env.DSH_HOME = home;
  try {
    saveStoredCredential('aliyun-bailian', {
      kind: 'accessKey',
      fields: { accessKeyId: 'MIGRATE_AK', accessKeySecret: 'MIGRATE_SK' },
    });
    assert.ok(readStoredCredential('aliyun-bailian'));
    const credential = await getAliyunAccessCredential('cn');
    assert.deepEqual(credential, { accessKeyId: 'MIGRATE_AK', accessKeySecret: 'MIGRATE_SK' });
    assert.equal(readStoredCredential('aliyun-bailian'), null);
    assert.equal(fs.existsSync(credentialFilePath()), false);
    const accounts = listAuthAccounts('aliyun');
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].method, 'accessKey');
    assert.equal(accounts[0].site, 'cn');
    assert.equal(accounts[0].accessKey.accessKeyId, 'MIGRATE_AK');
    assert.equal(accounts[0].accountId, 'cn-access-key');
    assert.equal(fs.existsSync(path.join(home, 'storages', 'token-monitor', 'auth', 'aliyun', `${accounts[0].accountId}.json`)), true);
    assert.equal(migrateLegacyAliyunCredentials(), 0);
    assert.equal(migrateLegacyAliyunCredentials(), 0);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
  }
});

test('aliyun-oauth: 同一区域保存 AccessKey 后清理 OAuth 账号，且保留新 AccessKey', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = tempHome();
  process.env.DSH_HOME = home;
  try {
    const now = Date.now();
    saveAuthAccount({
      authProvider: 'aliyun', accountId: 'oauth-cn', method: 'oauth', site: 'cn', status: 'active',
      displayName: 'OAuth 账号',
      oauth: { accessToken: 'AT', refreshToken: 'RT', expiresAt: now + 3600_000 },
      sts: { accessKeyId: 'STS_AK', accessKeySecret: 'STS_SK', securityToken: 'STS_TOKEN', expiresAt: now + 3600_000 },
    }, home);
    saveAliyunAccessKey('cn', { accessKeyId: 'NEW_AK', accessKeySecret: 'NEW_SK' }, now);
    clearAliyunOAuthAccounts('cn');
    const accounts = listAuthAccounts('aliyun');
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].method, 'accessKey');
    assert.equal(accounts[0].accessKey.accessKeyId, 'NEW_AK');
    const credential = await getAliyunAccessCredential('cn');
    assert.deepEqual(credential, { accessKeyId: 'NEW_AK', accessKeySecret: 'NEW_SK' });
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
  }
});
