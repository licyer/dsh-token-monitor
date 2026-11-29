/**
 * minimax / minimax-cn 抓取器。
 * 从 fetch-quotas.js 原样搬出（逻辑未改）；契约见 ./fetcher-contract.js。
 */

import { STATUS } from '../quota-snapshot.js';
import { pctNum, resolveCredential } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

/* ------------------------- MiniMax（Hailuo）Token Plan -------------------------
 * 国际（api.minimax.io）与国内（api.minimaxi.com）两站，参数化共用。
 * GET {base}/v1/token_plan/remains（或 /v1/api/openplatform/coding_plan/remains）
 * → data.model_remains[]，取 model_name === 'general' 的行：
 *   current_interval_remaining_percent（5h 剩余%）、current_weekly_remaining_percent（7d 剩余%）。
 */

const MINIMAX_REGIONS = {
  global: { base: 'https://api.minimax.io', label: 'MiniMax' },
  cn: { base: 'https://api.minimaxi.com', label: 'MiniMax（CN）' },
};
const MINIMAX_REMAINS_PATHS = ['/v1/token_plan/remains', '/v1/api/openplatform/coding_plan/remains'];

async function fetchMiniMaxRegion(ctx, config, region) {
  const R = MINIMAX_REGIONS[region];
  const id = region === 'cn' ? 'minimax-cn' : 'minimax';
  const envKey = region === 'cn' ? 'MINIMAX_CN_API_KEY' : 'MINIMAX_API_KEY';
  const base = { providerId: id, billingType: 'quota' };
  const key = await resolveCredential(ctx, envKey);
  if (!key) return { ...base, status: STATUS.NO_CREDENTIAL };

  const baseUrl = (config.baseUrl || R.base).replace(/\/+$/, '');
  const candidates = config.url ? [config.url] : MINIMAX_REMAINS_PATHS.map((p) => `${baseUrl}${p}`);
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
    const body = res.data;
    // MiniMax 假 key 也返回 HTTP 200，但 body 带业务错误码（base_resp.status_code）：1004=登录失败
    if (body && body.base_resp && Number(body.base_resp.status_code) !== 0) {
      return { ...base, status: STATUS.UNAUTHORIZED, message: `凭证被拒绝（${body.base_resp.status_code}）` };
    }
    const rows = (body && body.data && Array.isArray(body.data.model_remains)) ? body.data.model_remains
      : (Array.isArray(body && body.model_remains) ? body.model_remains : []);
    const row = rows.find((x) => x && x.model_name === 'general') || rows[0] || null;
    if (!row) {
      lastError = '响应中未找到 model_remains';
      continue;
    }
    // percent 是剩余百分比（0-100），用量 = 100 - 剩余
    const pct5h = pctNum(row.current_interval_remaining_percent);
    const pctWk = pctNum(row.current_weekly_remaining_percent);
    const timeWindows = [];
    if (pct5h !== null) timeWindows.push({ period: '5h', usedPct: Math.round(100 - pct5h) });
    if (pctWk !== null) timeWindows.push({ period: '7d', usedPct: Math.round(100 - pctWk) });
    if (!timeWindows.length) {
      lastError = 'general 行无可用百分比';
      continue;
    }
    return { ...base, status: STATUS.OK, quota: { timeWindows } };
  }
  return { ...base, status: STATUS.REQUEST_FAILED, message: lastError };
}

async function fetchMiniMax(ctx, config) {
  return fetchMiniMaxRegion(ctx, config, 'global');
}

async function fetchMiniMaxCn(ctx, config) {
  return fetchMiniMaxRegion(ctx, config, 'cn');
}

export const minimax = {
  id: 'minimax',
  vendor: 'minimax',
  billingType: 'quota',
  envKeys: ["MINIMAX_API_KEY"],
  fetch: fetchMiniMax,
};

export const minimaxCn = {
  id: 'minimax-cn',
  vendor: 'minimax',
  billingType: 'quota',
  envKeys: ["MINIMAX_CN_API_KEY"],
  fetch: fetchMiniMaxCn,
};
