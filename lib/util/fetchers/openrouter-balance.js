/**
 * openrouter 抓取器。
 * 从 fetch-quotas.js 原样搬出（逻辑未改）；契约见 ./fetcher-contract.js。
 */

import { STATUS } from '../quota-snapshot.js';
import { num, resolveCredential, money } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

/* ------------------------- OpenRouter 余额 -------------------------
 * 聚合平台，标准 API key 即可查询账户余额。
 * GET https://openrouter.ai/api/v1/credits → { total_credits, total_usage, ... }（美元）。
 */

const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/api/v1/credits';

async function fetchOpenRouter(ctx, config) {
  const base = { providerId: 'openrouter', billingType: 'balance' };
  const key = await resolveCredential(ctx, 'OPENROUTER_API_KEY');
  if (!key) return { ...base, status: STATUS.NO_CREDENTIAL };

  const url = (config.url || OPENROUTER_CREDITS_URL).replace(/\/+$/, '');
  let res;
  try {
    res = await fetchJson(url, { authorization: `Bearer ${key}` });
  } catch (error) {
    return { ...base, status: STATUS.REQUEST_FAILED, message: errorText(error) };
  }
  if (res.status === 401 || res.status === 403) {
    return { ...base, status: STATUS.UNAUTHORIZED, message: `凭证被拒绝（HTTP ${res.status}）` };
  }
  if (!res.ok || !res.data) {
    return { ...base, status: STATUS.REQUEST_FAILED, message: `HTTP ${res.status}` };
  }
  // 响应有一层 data 包装：{ data: { total_credits, total_usage } }（实测 2026-08-25）
  const d = res.data && typeof res.data === 'object' && res.data.data && typeof res.data.data === 'object'
    ? res.data.data
    : res.data;
  const total = num(d.total_credits);
  const usage = num(d.total_usage);
  // 余额（1 积分 = 1 美元）：总额度减去已用；只有总额度时直接用它
  const remaining = (total !== null && usage !== null) ? Math.max(0, total - usage) : total;
  if (remaining === null) {
    return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
  }
  const balance = { amount: money(remaining), currency: 'USD' };
  const monthSpend = num(d.usage_monthly);
  const spending = {};
  if (monthSpend !== null) spending.thisMonth = money(monthSpend);
  if (usage !== null) spending.total = money(usage);
  if (Object.keys(spending).length) {
    spending.currency = 'USD';
    balance.spending = spending;
  }
  return { ...base, status: STATUS.OK, balance };
}

export const openrouter = {
  id: 'openrouter',
  vendor: 'openrouter',
  billingType: 'balance',
  envKeys: ["OPENROUTER_API_KEY"],
  fetch: fetchOpenRouter,
};
