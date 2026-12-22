import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FETCHERS } from '../lib/util/fetchers/fetcher-registry.js';
import { readWindows } from '../lib/util/fetchers/qwen-token-plan-quota.js';
import { STATUS } from '../lib/util/quota-snapshot.js';
import { saveStoredCredential } from '../lib/util/credential-store.js';
import { saveAuthAccount } from '../lib/util/auth-vault.js';

function tempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tm-tp-'));
  return home;
}

test('qwen-token-plan: 复用 aliyun-bailian 的 AccessKey 查个人版额度', async () => {
  const oldFetch = globalThis.fetch;
  const oldHome = process.env.DSH_HOME;
  const home = tempHome();
  process.env.DSH_HOME = home;
  let mintCalls = 0;
  let gatewayCalls = 0;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes('/modelstudio/cli/generateAccessToken')) {
      mintCalls += 1;
      assert.match(init.headers.authorization, /^ACS3-HMAC-SHA256 Credential=AK_TP_1/);
      return new Response(JSON.stringify({ cliAccessToken: 'console-token-1' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (target.includes('/cli/api.json')) {
      gatewayCalls += 1;
      assert.match(init.headers.authorization, /^Bearer console-token-1$/);
      assert.match(String(init.body), /params=/);
      return new Response(JSON.stringify({
        data: {
          success: true,
          DataV2: {
            per5HourPercentage: 0.1,
            per5HourResetTime: 1000,
            per1WeekPercentage: 0.5,
            per1WeekResetTime: 2000,
            per1MonthPercentage: 0.2,
            per1MonthResetTime: 3000,
            per1MonthUsedCredits: 458.384,
            per1MonthTotalCredits: 20000,
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected URL ${target}`);
  };
  try {
    saveStoredCredential('aliyun-bailian', {
      kind: 'accessKey',
      fields: { accessKeyId: 'AK_TP_1', accessKeySecret: 'SK_TP_1' },
    });
    const result = await FETCHERS['qwen-token-plan-cn']({ logger: { warn() {} } }, {});
    assert.equal(result.status, STATUS.OK);
    assert.equal(result.providerId, 'qwen-token-plan-cn');
    assert.equal(result.billingProviderId, 'qwen-token-plan-cn');
    assert.deepEqual(result.quota.timeWindows.map((w) => w.period), ['5h', '7d', 'month']);
    assert.deepEqual(result.quota.timeWindows.map((w) => w.usedPct), [10, 50, 20]);
    assert.equal(result.quota.timeWindows[2].used, 458.38);
    assert.equal(result.quota.timeWindows[2].total, 20000);
    assert.equal(result.quota.timeWindows[2].remaining, 19541.62);
    assert.equal(result.quota.timeWindows[2].unit, 'Credits');
    assert.equal(mintCalls, 1);
    assert.equal(gatewayCalls, 1);
    const customResult = await FETCHERS['qwen-token-plan-cn'](
      { logger: { warn() {} } }, { providerId: 'aliyum-bailin-token-plan' },
    );
    assert.equal(customResult.status, STATUS.OK);
    assert.equal(customResult.providerId, 'aliyum-bailin-token-plan');
    assert.equal(customResult.billingProviderId, 'qwen-token-plan-cn');
    assert.equal(mintCalls, 1);
    assert.equal(gatewayCalls, 2);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('qwen-token-plan: 无 AccessKey 返回 NO_CREDENTIAL', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = tempHome();
  process.env.DSH_HOME = home;
  try {
    const result = await FETCHERS['qwen-token-plan-cn']({ logger: { warn() {} } }, {});
    assert.equal(result.status, STATUS.NO_CREDENTIAL);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('qwen-token-plan: 存在 OAuth 账号时优先使用 STS 临时凭证', async () => {
  const oldFetch = globalThis.fetch;
  const oldHome = process.env.DSH_HOME;
  const home = tempHome();
  process.env.DSH_HOME = home;
  const now = Date.now();
  let mintCalls = 0;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes('/modelstudio/cli/generateAccessToken')) {
      mintCalls += 1;
      assert.match(init.headers.authorization, /^ACS3-HMAC-SHA256 Credential=STS_AK/);
      assert.equal(init.headers['x-acs-security-token'], 'STS_SECURITY_TOKEN');
      return new Response(JSON.stringify({ cliAccessToken: 'oauth-console-token' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (target.includes('/cli/api.json')) {
      assert.match(init.headers.authorization, /^Bearer oauth-console-token$/);
      return new Response(JSON.stringify({
        data: { success: true, DataV2: { per1MonthPercentage: 10, per1MonthResetTime: 3000 } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected URL ${target}`);
  };
  try {
    saveAuthAccount({
      authProvider: 'aliyun', accountId: 'oauth-cn', site: 'cn',
      displayName: 'OAuth 账号', status: 'active',
      oauth: { accessToken: 'oauth-access', refreshToken: 'oauth-refresh', expiresAt: now + 3600_000 },
      sts: { accessKeyId: 'STS_AK', accessKeySecret: 'STS_SK', securityToken: 'STS_SECURITY_TOKEN', expiresAt: now + 1800_000 },
    }, home);
    const result = await FETCHERS['qwen-token-plan-cn']({ logger: { warn() {} } }, {});
    assert.equal(result.status, STATUS.OK);
    assert.equal(result.quota.timeWindows[0].usedPct, 10);
    assert.equal(mintCalls, 1);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('qwen-token-plan: 解析 DataV2 内层 data 和带百分比的窗口', () => {
  const windows = readWindows({
    per5HourPercentage: 0.25,
    per5HourResetTime: '1000',
    per1WeekPercentage: 75,
  });
  assert.deepEqual(windows.map((w) => w.period), ['5h', '7d']);
  assert.deepEqual(windows.map((w) => w.usedPct), [25, 75]);
  assert.equal(windows[0].resetAt, 1000);
});

test('qwen-token-plan: 百分比和 Credits 保留两位小数', () => {
  const windows = readWindows({
    per1MonthPercentage: 0.0229192,
    per1MonthUsedCredits: 458.384,
    per1MonthTotalCredits: 20000,
  });
  assert.equal(windows[0].usedPct, 2.29);
  assert.equal(windows[0].used, 458.38);
  assert.equal(windows[0].total, 20000);
  assert.equal(windows[0].remaining, 19541.62);
  assert.equal(windows[0].unit, 'Credits');
});
