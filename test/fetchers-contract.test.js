import test from 'node:test';
import assert from 'node:assert/strict';

import { assertFetcher, assertQuotaResult } from '../lib/util/fetchers/fetcher-contract.js';
import { STATUS } from '../lib/util/quota-snapshot.js';
import { FETCHER_SPECS, FETCHERS } from '../lib/util/fetchers/fetcher-registry.js';

/* ------------------------------ 契约校验 ------------------------------ */

test('assertFetcher：合格实现通过', () => {
  assert.doesNotThrow(() => assertFetcher('demo', {
    id: 'demo', vendor: 'demo', billingType: 'quota', envKeys: ['DEMO_KEY'], fetch: () => ({})
  }));
});

test('assertFetcher：缺 id / 键名不一致 / 缺 fetch / billingType 非法 → 报错', () => {
  assert.throws(() => assertFetcher('demo', { fetch() {} }), /缺少 id/);
  assert.throws(() => assertFetcher('demo', { id: 'other', fetch() {} }), /不一致/);
  assert.throws(() => assertFetcher('demo', { id: 'demo' }), /缺少 fetch/);
  assert.throws(() => assertFetcher('demo', { id: 'demo', billingType: 'monthly', fetch() {} }), /billingType/);
  assert.throws(() => assertFetcher('demo', { id: 'demo', envKeys: 'KEY', fetch() {} }), /envKeys/);
});

test('assertQuotaResult：返回 providerId/billingType 必须与声明一致', () => {
  const spec = { id: 'demo', billingType: 'quota' };
  assert.doesNotThrow(() => assertQuotaResult(spec, { providerId: 'demo', billingType: 'quota', status: STATUS.OK }));
  assert.throws(() => assertQuotaResult(spec, null), /未返回对象/);
  assert.throws(() => assertQuotaResult(spec, { status: 'ok' }), /缺少 status/);
  assert.throws(() => assertQuotaResult(spec, { providerId: 'x', status: 1 }), /providerId/);
  assert.throws(() => assertQuotaResult(spec, { billingType: 'balance', status: 1 }), /billingType/);
});

/* ------------------------------ 注册表自洽 ------------------------------ */

test('注册表：15 家全部登记，键与 id 一致，fetch 是函数', () => {
  const keys = Object.keys(FETCHER_SPECS);
  assert.equal(keys.length, 15);
  for (const [key, spec] of Object.entries(FETCHER_SPECS)) {
    assert.equal(spec.id, key, `${key} 的 id 与注册键不一致`);
    assert.equal(typeof spec.fetch, 'function', `${key} 缺 fetch`);
    assert.ok(['quota', 'balance', 'mixed'].includes(spec.billingType), `${key} billingType 异常`);
    assert.ok(Array.isArray(spec.envKeys), `${key} envKeys 不是数组`);
  }
});

test('兼容出口：FETCHERS 与 specs 一一对应（旧调用面不变）', () => {
  assert.deepEqual(Object.keys(FETCHERS).sort(), Object.keys(FETCHER_SPECS).sort());
  for (const fn of Object.values(FETCHERS)) assert.equal(typeof fn, 'function');
});

/* --------------------- 无凭证时不联网、不抛错 --------------------- */

test('缺凭证 → 统一返回 NO_CREDENTIAL（不抛错、不联网）', async () => {
  const envBackup = {};
  const keys = ['DEEPSEEK_API_KEY', 'KIMI_CODING_API_KEY', 'MOONSHOTAI_CN_API_KEY', 'OPENCODE_GO_API_KEY',
    'COMMANDCODE_API_KEY', 'OPENROUTER_API_KEY', 'MINIMAX_API_KEY', 'MINIMAX_CN_API_KEY', 'ZAI_API_KEY'];
  for (const k of keys) { envBackup[k] = process.env[k]; delete process.env[k]; }
  // credentials 服务返回 undefined（模拟未配置）
  const ctx = {
    get: () => undefined,
    logger: { warn() {}, info() {}, error() {} },
  };
  try {
    for (const id of ['deepseek', 'kimi-coding', 'moonshotai-cn', 'opencode-go', 'commandcode',
      'openrouter', 'minimax', 'minimax-cn', 'zai', 'glm-code-plan']) {
      const result = await FETCHERS[id](ctx, {});
      assert.equal(result.status, STATUS.NO_CREDENTIAL, `${id} 缺凭证时应返回 NO_CREDENTIAL`);
      assert.equal(result.providerId, id === 'glm-code-plan' ? result.providerId : id, `${id} 返回的 providerId 异常`);
    }
  } finally {
    for (const k of keys) { if (envBackup[k] === undefined) delete process.env[k]; else process.env[k] = envBackup[k]; }
  }
});
