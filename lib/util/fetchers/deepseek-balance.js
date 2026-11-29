/**
 * deepseek 抓取器。
 * 从 fetch-quotas.js 原样搬出（逻辑未改）；契约见 ./fetcher-contract.js。
 */

import { STATUS } from '../quota-snapshot.js';
import { resolveCredential, money } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

/* ------------------------- DeepSeek 余额 ------------------------- */

const DEEPSEEK_URLS = [
  'https://api.deepseek.com/user/balance',
  'https://api.deepseek.com/v1/user/balance',
];

async function fetchDeepSeek(ctx, config) {
  const base = { providerId: 'deepseek', billingType: 'balance' };
  const key = await resolveCredential(ctx, 'DEEPSEEK_API_KEY');
  if (!key) return { ...base, status: STATUS.NO_CREDENTIAL };

  const urls = [config.url, ...DEEPSEEK_URLS].filter(Boolean);
  let lastError = '无可用端点';
  for (const url of urls) {
    let res;
    try {
      res = await fetchJson(url, { authorization: `Bearer ${key}` });
    } catch (error) {
      lastError = errorText(error);
      continue;
    }
    if (res.status === 404) {
      lastError = `404 ${url}`;
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      return { ...base, status: STATUS.UNAUTHORIZED, message: `凭证被拒绝（HTTP ${res.status}）` };
    }
    if (!res.ok || !res.data) {
      return { ...base, status: STATUS.REQUEST_FAILED, message: `HTTP ${res.status}` };
    }
    const data = res.data;
    // 账户结构：[{ currency, total_balance, topped_up_balance, granted_balance }]
    const infos = Array.isArray(data.balance_infos) ? data.balance_infos : [];
    const accounts = infos
      .filter((info) => info && typeof info.currency === 'string' && info.currency)
      .map((info) => ({
        label: info.currency === 'CNY' ? '人民币账户' : `${info.currency} 账户`,
        amount: money(info.total_balance),
        currency: info.currency,
        recharged: money(info.topped_up_balance),
        granted: money(info.granted_balance),
      }));
    // 没有任何账户数据：拿不到余额数字，按"无有效额度数据"处理（不编造 0）
    if (!accounts.length) {
      return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
    }
    const primary = accounts.find((a) => a.currency === 'CNY') || accounts[0];
    return {
      ...base,
      status: STATUS.OK,
      balance: { amount: primary.amount, currency: primary.currency, accounts },
    };
  }
  return { ...base, status: STATUS.REQUEST_FAILED, message: lastError };
}

export const deepseek = {
  id: 'deepseek',
  vendor: 'deepseek',
  billingType: 'balance',
  envKeys: ["DEEPSEEK_API_KEY"],
  fetch: fetchDeepSeek,
};
