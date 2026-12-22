import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FETCHERS } from '../lib/util/fetchers/fetcher-registry.js';
import { buildQueryAccountBalanceUrl } from '../lib/util/fetchers/bailian-balance.js';
import { STATUS } from '../lib/util/quota-snapshot.js';
import { saveStoredCredential } from '../lib/util/credential-store.js';

test('aliyun-bailian: QueryAccountBalance URL 带 RPC 公共参数和签名', () => {
  const url = buildQueryAccountBalanceUrl({
    accessKeyId: 'AKID',
    accessKeySecret: 'SECRET',
    nonce: 'nonce-1',
    timestamp: '2026-12-20T00:00:00Z',
  });
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, 'https://business.aliyuncs.com/');
  assert.equal(u.searchParams.get('Action'), 'QueryAccountBalance');
  assert.equal(u.searchParams.get('Version'), '2017-12-14');
  assert.equal(u.searchParams.get('AccessKeyId'), 'AKID');
  assert.equal(u.searchParams.get('SignatureMethod'), 'HMAC-SHA1');
  assert.equal(u.searchParams.get('SignatureNonce'), 'nonce-1');
  assert.equal(u.searchParams.get('Timestamp'), '2026-12-20T00:00:00Z');
  assert.ok(u.searchParams.get('Signature'));
  const stsUrl = buildQueryAccountBalanceUrl({
    accessKeyId: 'STS_AKID',
    accessKeySecret: 'STS_SECRET',
    securityToken: 'STS_TOKEN',
    nonce: 'nonce-2',
    timestamp: '2026-12-20T00:00:00Z',
  });
  const sts = new URL(stsUrl);
  assert.equal(sts.searchParams.get('SecurityToken'), 'STS_TOKEN');
  assert.notEqual(sts.searchParams.get('Signature'), u.searchParams.get('Signature'));
});

test('aliyun-bailian: 解析 QueryAccountBalance 返回的可用额度', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    Code: '200',
    Success: true,
    Message: 'success',
    Data: {
      AvailableAmount: '10000.00',
      AvailableCashAmount: '8000.00',
      CreditAmount: '0.00',
      Currency: 'CNY',
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const oldHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tm-cred-'));
  process.env.DSH_HOME = home;
  try {
    saveStoredCredential('aliyun-bailian', {
      kind: 'accessKey',
      fields: { accessKeyId: 'AKID', accessKeySecret: 'SECRET' },
    });
    const result = await FETCHERS['aliyun-bailian']({
      logger: { warn() {}, info() {}, error() {} },
    }, {});
    assert.equal(result.status, STATUS.OK);
    assert.equal(result.providerId, 'aliyun-bailian');
    assert.equal(result.billingType, 'balance');
    assert.equal(result.balance.amount, 10000);
    assert.equal(result.balance.currency, 'CNY');
  } finally {
    globalThis.fetch = oldFetch;
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('aliyun-bailian: 没有 AccessKey 时返回 NO_CREDENTIAL', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tm-cred-'));
  process.env.DSH_HOME = home;
  try {
    const result = await FETCHERS['aliyun-bailian']({
      logger: { warn() {}, info() {}, error() {} },
    }, {});
    assert.equal(result.status, STATUS.NO_CREDENTIAL);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('aliyun-bailian: AccessKey 失效返回 UNAUTHORIZED（即使 HTTP 404）', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    Code: 'InvalidAccessKeyId.NotFound',
    Success: false,
    Message: 'Specified access key is not found',
  }), { status: 404, headers: { 'content-type': 'application/json' } });
  const oldHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tm-cred-'));
  process.env.DSH_HOME = home;
  try {
    saveStoredCredential('aliyun-bailian', {
      kind: 'accessKey',
      fields: { accessKeyId: 'OLD_AKID', accessKeySecret: 'OLD_SECRET' },
    });
    const result = await FETCHERS['aliyun-bailian']({
      logger: { warn() {}, info() {}, error() {} },
    }, {});
    assert.equal(result.status, STATUS.UNAUTHORIZED);
    assert.equal(result.message, '凭证无效');
  } finally {
    globalThis.fetch = oldFetch;
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
