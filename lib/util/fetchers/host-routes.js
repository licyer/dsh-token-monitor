/**
 * 按地址识别"用户自定义命名的路由"（中转站）。
 *
 * 官方提供方的路由 id 是固定的，`canonicalProvider()` 按 id 就能对上；
 * 但用户在 DSH 里自己加的中转站，路由名每人不同（skyapi / myrelay / 随便什么），
 * 只有 baseURL 是这家站固定的地址。所以这里读 DSH 已加载的配置，
 * 按 host 查到规范 providerId（映射见 mapping-registry 的 PROVIDER_HOSTS）。
 *
 * 数据来源：cordis loader entries 里 `@deepseek-ai/dsh-llm-pi-ai` 这一项的
 * `options.config.providers`（用户手写 cordis 配置或在设置页添加，都落在这里）。
 * 纯内存遍历，不发请求；读不到就返回空表，不影响其他提供方。
 */

import { PROVIDER_HOSTS } from '../mapping-registry.js';

/** URL → host:port（解析失败返回空串）。 */
export function hostOf(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    return new URL(url.trim()).host;
  } catch {
    return '';
  }
}

/**
 * 找出所有"按地址可识别"的路由。
 * @returns {Map<string, { canonical: string, credentialRef: string|null, host: string }>}
 *   key = 用户自己的路由 id；value.canonical = 规范 providerId（抓取器/映射表的键）
 */
export function resolveHostRoutes(ctx) {
  /** @type {Map<string, { canonical: string, credentialRef: string|null, host: string }>} */
  const out = new Map();
  try {
    const loader = ctx.get('loader') || ctx.loader;
    if (!loader || typeof loader.entries !== 'function') return out;
    for (const entry of loader.entries()) {
      const options = entry && entry.options;
      if (!options || options.disabled) continue;
      if (typeof options.name !== 'string' || !/dsh-llm-pi-ai$/.test(options.name)) continue;
      const providers = options.config && options.config.providers;
      if (!providers || typeof providers !== 'object') continue;
      for (const [routeId, profile] of Object.entries(providers)) {
        if (!profile || typeof profile !== 'object') continue;
        const host = hostOf(profile.baseURL);
        const canonical = PROVIDER_HOSTS[host];
        if (!canonical) continue;
        const ref = typeof profile.apiKeyEnv === 'string' ? profile.apiKeyEnv.trim() : '';
        // displayName 是用户在 DSH 里给这条路由起的显示名（可缺省）：身份仍以路由名为准
        const displayName = typeof profile.displayName === 'string' ? profile.displayName.trim() : '';
        out.set(routeId, { canonical, credentialRef: ref || null, host, displayName: displayName || null });
      }
    }
  } catch { /* 配置读不到：返回空表，调用方按"未适配"处理 */ }
  return out;
}
