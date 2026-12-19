/**
 * 供应商抓取器契约（每家实现一个文件，放在本目录）。
 *
 * 这就是"规则"本身：谁能进注册表、必须长什么样、返回什么结构，全在这里定义，
 * 并由 `assertFetcher` / `assertQuotaResult` 在启动与返回时校验。
 *
 * ── 一个抓取器（Fetcher）────────────���───────────────────────────────
 *
 * @typedef {Object} Fetcher
 * @property {string}   id            提供方 id（mapping-registry 归一后的 PROVIDERS 键）
 * @property {'quota'|'balance'|'mixed'} [billingType] 计费形态：订阅额度 / 按量余额 / 多份快照（列表）
 * @property {string[]} [envKeys]     需要哪些凭证引用（仅作文档与自检用，取凭证仍走 resolveCredential）
 * @property {(ctx, config) => Promise<QuotaResult>} fetch  抓取实现
 *
 * ── 一次抓取的返回（QuotaResult）────────────────────────────────────
 * 详细字段契约见 `../quota-snapshot.js`（validate 在那里做深度校验）。要点：
 *   { providerId, billingType, status, message?, quota?, balance? }
 * - `status` 必填，取自 STATUS；成功且有数据 = STATUS.OK（1）。
 * - `status !== OK` 时可以只带 `message`（走白名单文案，不含原始响应/HTTP 细节）。
 * - `message` 只写给人看的短句，原始错误交给日志。
 *
 * ── 写新抓取器的要求 ────────────────────────────────────────────────
 * 1. 缺凭证 → 直接返回 `{ providerId, billingType, status: STATUS.NO_CREDENTIAL }`，不要 throw；
 * 2. 401/403 → `STATUS.UNAUTHORIZED`；其余网络/格式问题 → `STATUS.REQUEST_FAILED`（或对应状态）；
 * 3. 不要在抓取器里读配置以外的东西（config 来自 cordis.yml 的 providers.<id>）；
 * 4. 公共小工具从 `./fetcher-shared.js` 取，不要各写一份。
 */

/** 启动自检：注册表里每一条都必须满足契约，否则直接抛错（不要等运行时才发现）。 */
export function assertFetcher(key, spec) {
  if (!spec || typeof spec !== 'object') throw new Error(`fetcher ${key}: 必须是对象`);
  if (typeof spec.id !== 'string' || !spec.id) throw new Error(`fetcher ${key}: 缺少 id`);
  if (key !== spec.id) throw new Error(`fetcher ${key}: 注册表键与 id（${spec.id}）不一致`);
  if (typeof spec.fetch !== 'function') throw new Error(`fetcher ${key}: 缺少 fetch 函数`);
  if (spec.envKeys !== undefined && !Array.isArray(spec.envKeys)) {
    throw new Error(`fetcher ${key}: envKeys 必须是数组`);
  }
  if (spec.billingType !== undefined && spec.billingType !== 'quota' && spec.billingType !== 'balance' && spec.billingType !== 'mixed') {
    throw new Error(`fetcher ${key}: billingType 只能是 quota / balance / mixed`);
  }
}

/** 返回结构自检：抓取器自己声明的 id/billingType 必须与返回一致（防复制粘贴改漏）。 */
export function assertQuotaResult(spec, result) {
  // 多份快照：返回快照数组（Magpie 这类网关一次给出多条不同 billingType 的条目）
  if (Array.isArray(result)) {
    if (spec.billingType !== 'mixed') {
      throw new Error(`fetcher ${spec.id}: 返回数组但声明的 billingType 不是 mixed`);
    }
    for (const item of result) assertQuotaResult(spec, item);
    return result;
  }
  if (!result || typeof result !== 'object') throw new Error(`fetcher ${spec.id}: fetch 未返回对象`);
  if (typeof result.status !== 'number') throw new Error(`fetcher ${spec.id}: 返回缺少 status`);
  if (result.providerId !== undefined && result.providerId !== spec.id) {
    throw new Error(`fetcher ${spec.id}: 返回 providerId=${result.providerId} 与声明不符`);
  }
  if (spec.billingType !== undefined && spec.billingType !== 'mixed' && result.billingType !== undefined && result.billingType !== spec.billingType) {
    throw new Error(`fetcher ${spec.id}: 返回 billingType=${result.billingType} 与声明 ${spec.billingType} 不符`);
  }
  return result;
}
