import test from 'node:test';
import assert from 'node:assert/strict';

import { FETCHERS } from '../lib/util/fetchers/fetcher-registry.js';
import { STATUS } from '../lib/util/quota-snapshot.js';
import { checkinWorkBuddy2Api, creditsBalance, gatewayRoot } from '../lib/util/fetchers/workbuddy2api-quota.js';

const SOURCE_LISTS = [
  '/admin/api/accounts',
  '/admin/api/trae/accounts',
  '/admin/api/qoder/accounts',
  '/admin/api/qoder-global/accounts',
  '/admin/api/dumate/accounts',
  '/admin/api/codearts/accounts',
  '/admin/api/loomy/accounts',
];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

test('workbuddy2api: 每个账号一份快照，WorkBuddy 与 Trae 分开显示', async () => {
  const oldFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.endsWith('/admin/api/accounts')) {
      return json({ accounts: [{ id: 'acct-wb', backend: 'domestic', active: true, nickname: 'wb-user' }] });
    }
    if (target.endsWith('/admin/api/trae/accounts')) {
      return json({ accounts: [{ id: 'acct-trae', uid: 'u-trae', nickname: 'trae-user' }] });
    }
    if (SOURCE_LISTS.some((path) => target.endsWith(path))) return json({ accounts: [] });
    if (target.endsWith('/admin/api/accounts/acct-wb/credits')) {
      return json({
        remaining: 2100,
        packages: [
          { name: '月度积分包', remaining: 1500, total: 1500, expired: false, expire_at: 1893456000 },
          { name: '已过期', remaining: 100, total: 100, expired: true },
        ],
        partial: false,
        source: 'user_center',
        provider: 'workbuddy',
      });
    }
    if (target.endsWith('/admin/api/trae/accounts/acct-trae/credits')) {
      return json({
        remaining: 610,
        packages: [
          { name: 'Trae 月度', total: 500, used: 0, remaining: 500, expire_at: 1893456000 },
        ],
        provider: 'trae',
      });
    }
    if (target.endsWith('/admin/api/accounts/acct-wb/checkin-status')) {
      return json({ date: '2026-12-21', status: 'checked', checked: true });
    }
    if (target.endsWith('/admin/api/trae/accounts/acct-trae/checkin-status')) {
      return json({ date: '2026-12-21', status: 'unchecked', checked: false });
    }
    throw new Error(`unexpected URL ${target}`);
  };
  try {
    const result = await FETCHERS.workbuddy2api(
      { logger: { warn() {} } },
      { baseURL: 'http://127.0.0.1:8787/v1' },
      { force: true },
    );
    assert.ok(Array.isArray(result), 'fetcher 返回快照数组');
    assert.equal(result.length, 2);
    assert.equal(result[0].status, STATUS.OK);
    assert.equal(result[0].providerId, 'workbuddy2api');
    assert.equal(result[0].billingType, 'balance');
    assert.equal(result[0].badgeMode, 'sum');
    assert.equal(result[0].displayLabel, 'WorkBuddy · wb-user');
    assert.equal(result[0].upstream, 'workbuddy');
    assert.equal(result[0].balance.amount, 2100);
    assert.equal(result[0].balance.currency, '积分');
    assert.deepEqual(result[0].balance.accounts.map((a) => a.label), ['月度积分包']);
    assert.equal(result[0].balance.accounts[0].expiresAt, 1893456000000);
    assert.equal(result[0].checkin.status, 'checked');
    assert.equal(result[1].displayLabel, 'Trae CN · trae-user');
    assert.equal(result[1].upstream, 'trae');
    assert.equal(result[1].balance.amount, 610);
    assert.deepEqual(result[1].balance.accounts.map((a) => a.label), ['Trae 月度']);
    assert.equal(result[1].balance.accounts[0].expiresAt, 1893456000000);
    assert.equal(result[1].checkin.status, 'unchecked');
    assert.equal(calls.filter((target) => target.endsWith('/credits')).length, 2);
    assert.ok(calls.includes('http://127.0.0.1:8787/admin/api/trae/accounts/acct-trae/credits'));
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('workbuddy2api: 没有任何账号时不伪造余额', async () => {
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (SOURCE_LISTS.some((path) => target.endsWith(path))) return json({ accounts: [] });
      throw new Error(`unexpected URL ${target}`);
    };
    const result = await FETCHERS.workbuddy2api(
      { logger: { warn() {} } }, { baseURL: 'http://127.0.0.1:1/v1' }, { force: true },
    );
    assert.ok(Array.isArray(result));
    assert.equal(result.length, 1);
    assert.equal(result[0].status, STATUS.REQUEST_FAILED);
    assert.equal(result[0].message, 'WorkBuddy2API 未添加账号');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('workbuddy2api: partial 数据不当作完整余额', async () => {
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.endsWith('/admin/api/accounts')) {
        return json({ accounts: [{ id: 'acct-2', active: true, nickname: 'tester' }] });
      }
      if (SOURCE_LISTS.some((path) => target.endsWith(path))) return json({ accounts: [] });
      if (target.endsWith('/admin/api/accounts/acct-2/credits')) {
        return json({ remaining: 42, packages: [], partial: true });
      }
      throw new Error(`unexpected URL ${target}`);
    };
    const result = await FETCHERS.workbuddy2api(
      { logger: { warn() {} } }, { baseURL: 'http://127.0.0.1:2/v1' }, { force: true },
    );
    assert.equal(result[0].status, STATUS.NO_DATA);
    assert.equal(result[0].message, 'WorkBuddy2API 额度数据不完整');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('workbuddy2api: gatewayRoot 去掉 /v1，creditsBalance 忽略过期或零积分包', () => {
  assert.equal(gatewayRoot('http://127.0.0.1:8787/v1/'), 'http://127.0.0.1:8787');
  assert.equal(gatewayRoot('http://127.0.0.1:9999'), 'http://127.0.0.1:9999');
  const balance = creditsBalance({
    remaining: 10,
    packages: [
      { name: '有效', remaining: 10, expired: false },
      { name: '用完', remaining: 0, expired: false },
      { name: '过期', remaining: 5, expired: true },
      { name: '已到期', remaining: 5, expire_at: 1 },
    ],
  });
  assert.deepEqual(balance.accounts, [{ label: '有效', amount: 10, currency: '积分' }]);
  const stripped = creditsBalance({
    remaining: 20,
    packages: [{ name: 'Buddy AI个人拉新权益包', remaining: 20 }],
  });
  assert.equal(stripped.accounts[0].label, '个人拉新权益包');
});

test('workbuddy2api: 兼容官方其他上游的 credits 结构', () => {
  // DuMate / CodeArts: remaining/total/used/packages
  const dumate = creditsBalance({
    remaining: 123, total: 200, used: 77, partial: false,
    packages: [{ name: 'DuMate 积分', remaining: 123, total: 200, used: 77 }],
  });
  assert.equal(dumate.amount, 123);
  assert.equal(dumate.accounts[0].label, 'DuMate 积分');

  // Loomy: remaining + packages（仅有 name/remaining）
  const loomy = creditsBalance({
    remaining: 30,
    packages: [{ name: '长期积分', remaining: 20 }, { name: '每日赠送积分', remaining: 10 }],
  });
  assert.deepEqual(loomy.accounts.map((a) => a.label), ['长期积分', '每日赠送积分']);
  assert.equal(loomy.accounts.reduce((sum, a) => sum + a.amount, 0), 30);

  // Qoder: remaining + buckets（没有 packages）
  const qoder = creditsBalance({
    status: 'ok', remaining: 100, total: 200, used: 100,
    buckets: [
      { kind: 'userQuota', remaining: 80, total: 100 },
      { kind: 'addon', remaining: 20, total: 20 },
    ],
  });
  assert.equal(qoder.amount, 100);
  assert.deepEqual(qoder.accounts.map((a) => a.label), ['套餐额度', '附加额度']);
});

test('workbuddy2api: 一键签到只 POST 明确未签到的账号并带管理头', async () => {
  const oldFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    calls.push({ target, method, headers: init.headers || {} });
    if (target.endsWith('/admin/api/accounts')) {
      return json({ accounts: [{ id: 'acct-wb', active: true, nickname: 'wb-user' }] });
    }
    if (target.endsWith('/admin/api/trae/accounts')) {
      return json({ accounts: [{ id: 'acct-trae', nickname: 'trae-user' }] });
    }
    if (SOURCE_LISTS.some((path) => target.endsWith(path))) return json({ accounts: [] });
    if (target.endsWith('/admin/api/accounts/acct-wb/checkin-status')) {
      return json({ date: '2026-12-21', status: 'unchecked', checked: false });
    }
    if (target.endsWith('/admin/api/accounts/acct-wb/checkin') && method === 'POST') {
      return json({ date: '2026-12-21', status: 'checked', checked: true });
    }
    if (target.endsWith('/admin/api/trae/accounts/acct-trae/checkin-status')) {
      return json({ date: '2026-12-21', status: 'checked', checked: true });
    }
    throw new Error(`unexpected URL ${method} ${target}`);
  };
  try {
    const result = await checkinWorkBuddy2Api(
      { logger: { warn() {} } },
      { baseURL: 'http://127.0.0.1:8787/v1' },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.counts, { checked: 1, skipped: 1, failed: 0, pending: 0 });
    const posts = calls.filter((call) => call.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].target, 'http://127.0.0.1:8787/admin/api/accounts/acct-wb/checkin');
    assert.equal(posts[0].headers['X-Account-Manager'], '1');
    assert.equal(result.results.find((r) => r.upstream === 'trae').action, 'skipped');
    assert.equal(result.results.find((r) => r.upstream === 'workbuddy').action, 'checked');
  } finally {
    globalThis.fetch = oldFetch;
  }
});
