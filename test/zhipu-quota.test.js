import test from 'node:test';
import assert from 'node:assert/strict';

import { FETCHERS } from '../lib/util/fetchers/fetcher-registry.js';
import { STATUS } from '../lib/util/quota-snapshot.js';

test('glm-code-plan: 自定义 Provider 用 credentialRef 取凭证并保留自身 providerId', async () => {
  const oldFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({
      code: 200,
      success: true,
      data: {
        limits: [
          { type: 'TOKENS_LIMIT', unit: 3, number: 5, usage: 100, remaining: 80, nextResetTime: 1797760000000 },
          { type: 'TOKENS_LIMIT', unit: 6, number: 1, usage: 100, remaining: 50, nextResetTime: 1798364800000 },
        ],
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const ctx = {
      get(name) {
        if (name !== 'credentials') return undefined;
        return { resolve: async (ref) => (ref === 'MY_ZHIPU_KEY' ? { value: 'test-key' } : undefined) };
      },
      logger: { warn() {} },
    };
    const result = await FETCHERS['glm-code-plan'](
      ctx,
      { providerId: 'zhipu-glm', credentialRef: 'MY_ZHIPU_KEY' },
    );
    assert.equal(result.status, STATUS.OK);
    assert.equal(result.providerId, 'zhipu-glm');
    assert.equal(result.billingProviderId, 'glm-code-plan');
    assert.deepEqual(result.quota.timeWindows.map((w) => w.period), ['5h', '7d']);
    assert.deepEqual(result.quota.timeWindows.map((w) => w.usedPct), [20, 50]);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /open\.bigmodel\.cn\/api\/monitor\/usage\/quota\/limit$/);
    assert.equal(calls[0].init.headers.authorization, 'Bearer test-key');
  } finally {
    globalThis.fetch = oldFetch;
  }
});
