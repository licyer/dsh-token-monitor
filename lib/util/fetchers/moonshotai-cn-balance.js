/**
 * moonshotai-cn 抓取器。
 * 从 fetch-quotas.js 原样搬出（逻辑未改）；契约见 ./fetcher-contract.js。
 */

import { STATUS } from '../quota-snapshot.js';
import { resolveCredential, money } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

/* -------------------- Moonshot 国内站（moonshotai-cn）余额 --------------------
 * 月之暗面开放平台（platform.moonshot.cn）：按量付费余额。
 * 端点 GET {baseUrl}/v1/users/me/balance，Bearer 凭证（apiKeyEnv=MOONSHOTAI_CN_API_KEY）。
 * 响应 { data: { available_balance, voucher_balance, cash_balance, ... } }（单位：元）。
 * 已纳入 provider_mappings：moonshotai-cn → vendor kimi（与 kimi-coding 聚合为月之暗面）。
 */

const MOONSHOT_CN_BASE = 'https://api.moonshot.cn';
const MOONSHOT_CN_BALANCE_PATH = '/v1/users/me/balance';

async function fetchMoonshotAiCn(ctx, config) {
  const base = { providerId: 'moonshotai-cn', billingType: 'balance' };
  const key = await resolveCredential(ctx, 'MOONSHOTAI_CN_API_KEY');
  if (!key) return { ...base, status: STATUS.NO_CREDENTIAL };

  const baseUrl = (config.baseUrl || MOONSHOT_CN_BASE).replace(/\/+$/, '');
  const candidates = config.url ? [config.url] : [`${baseUrl}${MOONSHOT_CN_BALANCE_PATH}`];
  let lastError = '无可用端点';
  for (const url of candidates) {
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
    // 兼容两种响应形态：{ data: {...} }（Moonshot 官方）或平铺对象
    const root = res.data;
    const bal = (root && root.data && typeof root.data === 'object') ? root.data : root;
    // 与 DeepSeek 同构封装：一个「人民币账户」= 实际余额（现金 + 代金券），
    // 分项用结构化 parts 展开（弹层格式与 DeepSeek 一致，文案用"现金/代金券"而非"充值/赠送"）。
    // 注意：amount 用 cash + voucher（可为负，欠费照显），官方 available_balance 做了
    // clamp(≥0) 会把欠费抹平成 0，只在两个分项都缺失时才拿它兜底。
    const hasCash = typeof bal.cash_balance === 'number';
    const hasVoucher = typeof bal.voucher_balance === 'number';
    let amount = null;
    const accounts = [];
    if (hasCash || hasVoucher) {
      const cash = hasCash ? money(bal.cash_balance) : 0;
      const voucher = hasVoucher ? money(bal.voucher_balance) : 0;
      amount = money(cash + voucher);
      const account = { label: '人民币账户', amount, currency: 'CNY', parts: [] };
      if (hasCash) account.parts.push({ label: '现金', amount: cash });
      if (hasVoucher) account.parts.push({ label: '代金券', amount: voucher });
      accounts.push(account);
    } else if (typeof bal.available_balance === 'number') {
      amount = money(bal.available_balance);
    }
    if (amount === null) {
      return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
    }
    const balance = { amount, currency: 'CNY' };
    if (accounts.length) balance.accounts = accounts;
    return { ...base, status: STATUS.OK, balance };
  }
  return { ...base, status: STATUS.REQUEST_FAILED, message: lastError };
}

export const moonshotaiCn = {
  id: 'moonshotai-cn',
  vendor: 'kimi',
  billingType: 'balance',
  envKeys: ["MOONSHOTAI_CN_API_KEY"],
  fetch: fetchMoonshotAiCn,
};
