/**
 * 按地址识别自定义路由（fetchers/host-routes.js）。
 *
 * 官方提供方按路由 id 匹配；用户自己起名的中转站只能按 baseURL 的 host 认，
 * 所以这里覆盖：命中 / 不命中 / 多家 / 非 llm-pi-ai 条目 / loader 不可用。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { hostOf, providerIdForHost, resolveHostRoutes, usageProviderId } from '../lib/util/fetchers/host-routes.js';

function loaderCtx(providers, { name = '@deepseek-ai/dsh-llm-pi-ai', disabled = false } = {}) {
  return {
    get: (n) => (n === 'loader'
      ? { entries: () => [{ options: { name, disabled, config: { providers } } }] }
      : undefined),
  };
}

test('hostOf：只取 host:port，非法输入返回空串', () => {
  assert.equal(hostOf('http://43.159.131.189:8080/v1'), '43.159.131.189:8080');
  assert.equal(hostOf('https://api.example.com/v1/'), 'api.example.com');
  assert.equal(hostOf(''), '');
  assert.equal(hostOf('not a url'), '');
  assert.equal(hostOf(null), '');
});

test('按地址命中：路由叫什么名字都行', () => {
  const routes = resolveHostRoutes(loaderCtx({
    'my-relay-whatever': { baseURL: 'http://43.159.131.189:8080/v1', apiKeyEnv: 'MY_RELAY_KEY', displayName: 'SkyAPI 备线' },
  }));
  assert.deepEqual(routes.get('my-relay-whatever'), {
    canonical: 'skyapi', credentialRef: 'MY_RELAY_KEY', host: '43.159.131.189:8080', displayName: 'SkyAPI 备线',
  });
});

test('未登记的 host 不会命中（不误判成已适配）', () => {
  const routes = resolveHostRoutes(loaderCtx({
    other: { baseURL: 'https://api.example.com/v1', apiKeyEnv: 'OTHER_KEY' },
    commandcode: { baseURL: 'https://api.commandcode.ai/provider/v1', apiKeyEnv: 'COMMANDCODE_API_KEY' },
  }));
  assert.equal(routes.size, 0);
});

test('同一条路由只有一处命中时不会重复登记', () => {
  const routes = resolveHostRoutes(loaderCtx({
    skyapi: { baseURL: 'http://43.159.131.189:8080/v1', apiKeyEnv: 'SKYAPI_API_KEY' },
    'skyapi-2': { baseURL: 'http://43.159.131.189:8080/v1/extra', apiKeyEnv: 'SKYAPI_API_KEY' },
  }));
  assert.equal(routes.size, 2, '两条不同路由名各自登记（第二段路径不影响 host 判定）');
  assert.equal(routes.get('skyapi').canonical, 'skyapi');
  assert.equal(routes.get('skyapi-2').canonical, 'skyapi');
});

test('非 llm-pi-ai 条目 / disabled 条目 / loader 缺失都不命中', () => {
  assert.equal(resolveHostRoutes(loaderCtx({ x: { baseURL: 'http://43.159.131.189:8080/v1' } }, { name: '@deepseek-ai/other-plugin' })).size, 0);
  assert.equal(resolveHostRoutes(loaderCtx({ x: { baseURL: 'http://43.159.131.189:8080/v1' } }, { disabled: true })).size, 0);
  assert.equal(resolveHostRoutes({ get: () => undefined }).size, 0);
});

test('缺 apiKeyEnv 时 credentialRef 为 null（抓取器会用默认变量名）', () => {
  const routes = resolveHostRoutes(loaderCtx({ relay: { baseURL: 'http://43.159.131.189:8080/v1' } }));
  assert.equal(routes.get('relay').credentialRef, null);
});

test('Token Plan：按 Base URL 识别，不依赖自定义 Provider ID', () => {
  assert.equal(providerIdForHost('token-plan.cn-beijing.maas.aliyuncs.com'), 'qwen-token-plan-cn');
  assert.equal(providerIdForHost('token-plan.ap-southeast-1.maas.aliyuncs.com'), 'qwen-token-plan');
  assert.equal(providerIdForHost('token-plan.maas.qianwenaiapi.com'), 'qwen-token-plan-cn');
  assert.equal(providerIdForHost('token-plan.maas.qwencloudapi.com'), 'qwen-token-plan');
  const routes = resolveHostRoutes(loaderCtx({
    'aliyum-bailin-token-plan': {
      baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      apiKeyEnv: 'TOKEN_PLAN_KEY',
    },
  }));
  assert.equal(routes.get('aliyum-bailin-token-plan').canonical, 'qwen-token-plan-cn');
  assert.equal(usageProviderId('aliyum-bailin-token-plan', routes), 'qwen-token-plan-cn');
  assert.equal(usageProviderId('bailian', routes), 'aliyun-bailian');
  assert.equal(usageProviderId('deepseek-official', routes), 'deepseek');
});

test('智谱：按 Base URL 识别自定义 Provider ID', () => {
  assert.equal(providerIdForHost('open.bigmodel.cn'), 'glm-code-plan');
  assert.equal(providerIdForHost('api.z.ai'), 'zai');
  const routes = resolveHostRoutes(loaderCtx({
    'zhipu-glm': {
      baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4',
      apiKeyEnv: 'MY_GLM_KEY',
    },
  }));
  assert.equal(routes.get('zhipu-glm').canonical, 'glm-code-plan');
  assert.equal(usageProviderId('zhipu-glm', routes), 'glm-code-plan');
});

test('WorkBuddy2API 不按地址自动识别，只走固定 Provider ID', () => {
  assert.equal(providerIdForHost('127.0.0.1:8787'), '');
  assert.equal(providerIdForHost('localhost:8787'), '');
  assert.equal(providerIdForHost('[::1]:8787'), '');
});
