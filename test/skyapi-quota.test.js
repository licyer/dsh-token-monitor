/**
 * SkyAPI 抓取器（fetchers/skyapi-quota.js）：
 * 地址与凭证写死（与其他提供方同一套做法），这里覆盖：
 *  - 响应解析：quota{remaining,used,unit} / 顶层 remaining / isValid；
 *  - 抓取出口：无凭证 / 401 / isValid=false / 正常 / 非该格式；
 *  - 地址：内置常量，config.url 可覆盖（与 openrouter 同款）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSkyapiUsage, skyapi } from '../lib/util/fetchers/skyapi-quota.js';
import { STATUS, validate } from '../lib/util/quota-snapshot.js';

/* 真实响应样本（issue #18，2026-12-11 实测） */
const SAMPLE = {
  isValid: true,
  mode: 'quota_limited',
  status: 'active',
  unit: 'USD',
  remaining: 9.92662,
  quota: { limit: 10, used: 0.07338, remaining: 9.92662, unit: 'USD' },
  usage: {
    today: { requests: 1, cost: 0.07338, total_tokens: 11656 },
    total: { requests: 1, cost: 0.07338, total_tokens: 11656 },
    rpm: 0,
    tpm: 0,
  },
};

test('解析：识别 quota 字段（余额 / 已用 / 币种）', () => {
  const parsed = parseSkyapiUsage(SAMPLE);
  assert.ok(parsed, '应识别为这种格式');
  assert.equal(parsed.remaining, 9.92662);
  assert.equal(parsed.spent, 0.07338);
  assert.equal(parsed.unit, 'USD');
  assert.equal(parsed.isValid, true);
  assert.equal(parsed.statusText, 'active');
});

test('解析：只有顶层 remaining 也算识别成功', () => {
  const parsed = parseSkyapiUsage({ remaining: 3.5, unit: 'CNY' });
  assert.ok(parsed);
  assert.equal(parsed.remaining, 3.5);
  assert.equal(parsed.unit, 'CNY');
  assert.equal(parsed.spent, null);
});

test('解析：没有余额字段 → null（交给调用方判"无有效数据"）', () => {
  assert.equal(parseSkyapiUsage({ ok: true }), null);
  assert.equal(parseSkyapiUsage({ quota: { limit: 10 } }), null);
  assert.equal(parseSkyapiUsage(null), null);
  assert.equal(parseSkyapiUsage('nope'), null);
});

test('解析：isValid=false 时要保留该信号', () => {
  const parsed = parseSkyapiUsage({ ...SAMPLE, isValid: false });
  assert.ok(parsed);
  assert.equal(parsed.isValid, false);
});

/* --------------------------- 抓取 --------------------------- */

/** 造一个最小 ctx：credentials 可注入、logger 静默。 */
function makeCtx({ key = null } = {}) {
  return {
    logger: { warn() {}, info() {} },
    get(name) {
      if (name === 'credentials') return { resolve: async () => (key ? { value: key } : undefined) };
      return undefined;
    },
  };
}

/** 用全局 fetch 桩模拟响应，并在结束后还原。 */
async function withFetch(responder, run) {
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const { status = 200, body = {} } = responder(String(url));
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    return { result: await run(), urls };
  } finally {
    globalThis.fetch = original;
  }
}

test('抓取：没有凭证 → NO_CREDENTIAL，不发请求', async () => {
  const { result, urls } = await withFetch(() => ({ body: SAMPLE }), () => skyapi.fetch(makeCtx(), {}));
  assert.equal(result.status, STATUS.NO_CREDENTIAL);
  assert.equal(urls.length, 0, '缺凭证不该发请求');
});

test('抓取：正常响应 → OK + balance（余额 / 币种 / 已用）', async () => {
  const { result, urls } = await withFetch(() => ({ body: SAMPLE }), () => skyapi.fetch(makeCtx({ key: 'sk-test' }), {}));

  assert.equal(result.status, STATUS.OK);
  assert.equal(result.billingType, 'balance');
  assert.equal(result.providerId, 'skyapi');
  assert.equal(result.balance.amount, 9.92, '金额按两位小数截断');
  assert.equal(result.balance.currency, 'USD');
  assert.equal(result.balance.accounts.length, 1, '单账户结构（与 DeepSeek 同构）');
  assert.equal(result.balance.accounts[0].label, '美元账户');
  assert.equal(result.balance.accounts[0].amount, 9.92);
  assert.equal(result.balance.accounts[0].currency, 'USD');
  assert.equal(result.balance.accounts[0].spent, 0.07, '累计消费取 usage.total');
  assert.equal(result.balance.accounts[0].recharged, undefined, '本站没有余额构成拆分，不填充值');
  assert.deepEqual(result.balance.accounts[0].parts, [{ label: '限制余额', amount: 9.92 }], '右侧明细显示 quota.remaining');

test('限制余额：响应无 quota 时不加这一项', async () => {
  const { result } = await withFetch(() => ({ body: { isValid: true, unit: 'USD', remaining: 5, usage: { total: { cost: 2 } } } }),
    () => skyapi.fetch(makeCtx({ key: 'sk-test' }), {}));
  assert.equal(result.status, STATUS.OK);
  assert.equal(result.balance.accounts[0].parts, undefined, '没有 quota 就不显示限制余额');
  assert.equal(result.balance.accounts[0].spent, 2);
});
  assert.equal(urls[0], 'http://43.159.131.189:8080/v1/usage', '默认打内置地址');
  assert.equal(validate(result).ok, true, '产物必须符合快照契约');
});

test('抓取：config.url 可覆盖内置地址', async () => {
  const { result, urls } = await withFetch(() => ({ body: SAMPLE }), () =>
    skyapi.fetch(makeCtx({ key: 'sk-test' }), { url: 'http://example.test/v1/usage/' }));
  assert.equal(result.status, STATUS.OK);
  assert.equal(urls[0], 'http://example.test/v1/usage', '末尾斜杠会被去掉');
});

test('抓取：401 → UNAUTHORIZED，且不带数据', async () => {
  const { result } = await withFetch(() => ({ status: 401, body: { error: 'bad key' } }), () =>
    skyapi.fetch(makeCtx({ key: 'sk-bad' }), {}));
  assert.equal(result.status, STATUS.UNAUTHORIZED);
  assert.equal(result.balance, undefined, '失败态不能带数据');
});

test('抓取：isValid=false → UNAUTHORIZED（凭证已失效）', async () => {
  const { result } = await withFetch(() => ({ body: { ...SAMPLE, isValid: false } }), () =>
    skyapi.fetch(makeCtx({ key: 'sk-expired' }), {}));
  assert.equal(result.status, STATUS.UNAUTHORIZED);
  assert.equal(validate(result).ok, true);
});

test('抓取：响应不是这种格式 → NO_DATA', async () => {
  const { result } = await withFetch(() => ({ body: { total_credits: 10 } }), () =>
    skyapi.fetch(makeCtx({ key: 'sk-test' }), {}));
  assert.equal(result.status, STATUS.NO_DATA);
});

test('账户名：常见币种用中文名，认不出用「账户余额」', async () => {
  const { accountLabelOf } = await import('../lib/util/fetchers/skyapi-quota.js');
  assert.equal(accountLabelOf('USD'), '美元账户');
  assert.equal(accountLabelOf('CNY'), '人民币账户');
  assert.equal(accountLabelOf('JPY'), '日元账户');
  assert.equal(accountLabelOf('XYZ'), '账户余额');
  assert.equal(accountLabelOf(undefined), '账户余额');
});

test('解析：余额取顶层 remaining（quota.remaining 只是 key 限额，不优先）', () => {
  const parsed = parseSkyapiUsage({
    remaining: 8.8268,
    quota: { limit: 10, used: 1.1732, remaining: 9.9, unit: 'USD' },
    usage: { total: { cost: 1.1732 } },
  });
  assert.equal(parsed.remaining, 8.8268, '有顶层 remaining 就只用它');
});

test('解析：没有顶层 remaining 时才回落到 quota.remaining', () => {
  const parsed = parseSkyapiUsage({ quota: { limit: 10, used: 1, remaining: 9, unit: 'USD' } });
  assert.equal(parsed.remaining, 9);
});

test('解析：累计消费取 usage.total，额度周期重置（quota.used=0）也不归零', () => {
  const parsed = parseSkyapiUsage({
    remaining: 8.8268,
    quota: { limit: 10, used: 0, remaining: 8.8268, unit: 'USD' },
    usage: { total: { cost: 1.1732, actual_cost: 1.1 } },
  });
  assert.equal(parsed.spent, 1.1, '实付优先于原价');
});

test('抓取：余额用顶层 remaining，卡片按单账户渲染', async () => {
  const { result } = await withFetch(() => ({ body: {
    isValid: true,
    unit: 'USD',
    remaining: 8.8268,
    quota: { limit: 10, used: 1.1732, remaining: 8.8268, unit: 'USD' },
    usage: { total: { cost: 1.1732, actual_cost: 1.1732 } },
  } }), () => skyapi.fetch(makeCtx({ key: 'sk-test' }), {}));
  assert.equal(result.status, STATUS.OK);
  assert.equal(result.balance.amount, 8.82);
  assert.equal(result.balance.accounts[0].label, '美元账户');
  assert.equal(result.balance.accounts[0].spent, 1.17);
});

test('抓取：路由改名后，providerId 与凭证引用都按传入值走', async () => {
  const { result } = await withFetch(() => ({ body: SAMPLE }), () =>
    skyapi.fetch(
      { logger: { warn() {} }, get: (n) => (n === 'credentials' ? { resolve: async (ref) => (ref === 'MY_RELAY_KEY' ? { value: 'sk-x' } : undefined) } : undefined) },
      { providerId: 'my-relay-whatever', credentialRef: 'MY_RELAY_KEY' },
    ));
  assert.equal(result.status, STATUS.OK);
  assert.equal(result.providerId, 'my-relay-whatever', '卡片要挂在用户自己的路由名下');
});
test('映射：skyapi 不配跳转链接（私人小范围使用，无充值/订阅页）', async () => {
  const { PROVIDERS, VENDORS } = await import('../lib/util/mapping-registry.js');
  const entry = PROVIDERS.skyapi;
  assert.ok(entry, 'PROVIDERS 应包含 skyapi');
  assert.equal(entry.label, 'SkyAPI');
  assert.equal(entry.fetch, 'skyapi');
  assert.equal(entry.urls, undefined, '不配 urls，前端就不渲染充值/续费按钮');
  assert.equal(VENDORS.skyapi.kind, 'reseller', '归属中转站，不是厂商自研');
});

test('注册表：skyapi 已登记且结构合法', async () => {
  const { FETCHER_SPECS } = await import('../lib/util/fetchers/fetcher-registry.js');
  const spec = FETCHER_SPECS.skyapi;
  assert.ok(spec, 'FETCHER_SPECS 应包含 skyapi');
  assert.equal(spec.id, 'skyapi');
  assert.equal(spec.billingType, 'balance');
  assert.deepEqual(spec.envKeys, ['SKYAPI_API_KEY']);
});
