/**
 * opencode-go 抓取器。
 * 从 fetch-quotas.js 原样搬出（逻辑未改）；契约见 ./fetcher-contract.js。
 */

import { STATUS } from '../quota-snapshot.js';
import { resolveCredential } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

/* --------------------- OpenCode 订阅额度 --------------------- */

const OPENCODE_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';

/** OpenCode 使用量解析：{ usage: { rolling, weekly, monthly: { status, percent, resetsAt } } }。
 *  percent 为已用百分比（8 = 已用 8%）；三窗口语义：rolling=5h 滚动、weekly=7d 本周、monthly=30d 本月。
 *  产出 timeWindows（按 5h → 7d → 30d 顺序），无有效窗口时返回 null。 */
function parseOpencodeUsage(data) {
  const u = data && typeof data === 'object' ? data.usage : null;
  if (!u || typeof u !== 'object') return null;
  const pick = (period, w) => {
    if (!w || typeof w !== 'object') return null;
    const pct = Number(w.percent);
    if (!isFinite(pct)) return null;
    const resetAt = Date.parse(w.resetsAt);
    const win = { period, usedPct: pct };
    if (isFinite(resetAt)) win.resetAt = resetAt;
    return win;
  };
  const timeWindows = [
    pick('5h', u.rolling),
    pick('7d', u.weekly),
    pick('30d', u.monthly),
  ].filter(Boolean);
  return timeWindows.length ? { timeWindows } : null;
}

async function fetchOpencodeGo(ctx, config) {
  // id 用 DSH 路由名 'opencode-go'（settings.yaml llm-pi-ai.providers.opencode-go），
  // 与徽标定位（PROVIDER_ALIASES 直查 current.provider）对齐，避免"未配置监控"。
  const base = { providerId: 'opencode-go', billingType: 'quota' };
  const key = await resolveCredential(ctx, 'OPENCODE_GO_API_KEY');
  if (!key) return { ...base, status: STATUS.NO_CREDENTIAL };

  const url = (config.url || OPENCODE_USAGE_URL).replace(/\/+$/, '');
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
  const quota = parseOpencodeUsage(res.data);
  // 结构不符时明确报"无有效额度数据"，不再用通用 walk 兜底拼出语义不明的指标行
  if (!quota) return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
  return { ...base, status: STATUS.OK, quota };
}

export const opencodeGo = {
  id: 'opencode-go',
  vendor: 'opencode',
  billingType: 'quota',
  envKeys: ["OPENCODE_GO_API_KEY"],
  fetch: fetchOpencodeGo,
};
