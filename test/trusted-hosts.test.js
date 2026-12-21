import test from 'node:test';
import assert from 'node:assert/strict';

import { isTrustedRequest, resolveTrustedHosts } from '../lib/util/http-guard.js';

test('DSH 0.3: 读取 webStartup 的 trustedHosts 和绑定地址', () => {
  const ctx = {
    get(name) {
      if (name === 'webStartup') {
        return { trustedHosts: ['app.example.com:8443'], host: '192.168.1.10' };
      }
      if (name === 'webRuntime') return { trustedHosts: ['old.example.com'] };
      return undefined;
    },
  };
  const hosts = resolveTrustedHosts(ctx);
  assert.deepEqual(hosts, ['app.example.com:8443', '192.168.1.10']);
  assert.equal(isTrustedRequest({
    method: 'GET', headers: { host: 'app.example.com:8443' },
  }, hosts), true);
  assert.equal(isTrustedRequest({
    method: 'GET', headers: { host: '192.168.1.10:8080' },
  }, hosts), true);
  assert.equal(isTrustedRequest({
    method: 'GET', headers: { host: 'evil.example.com' },
  }, hosts), false);
});

test('旧版 DSH: 没有 webStartup 时回退 webRuntime', () => {
  const ctx = {
    get(name) {
      return name === 'webRuntime' ? { trustedHosts: ['lan.example.com'] } : undefined;
    },
  };
  assert.deepEqual(resolveTrustedHosts(ctx), ['lan.example.com']);
});

test('宿主服务缺失或 ctx.get 抛错时返回空列表', () => {
  assert.deepEqual(resolveTrustedHosts({ get() { return undefined; } }), []);
  assert.deepEqual(resolveTrustedHosts({ get() { throw new Error('missing service'); } }), []);
});
