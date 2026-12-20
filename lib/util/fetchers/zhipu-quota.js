/**
 * zai / glm-code-plan 抓取器。
 * 从 fetch-quotas.js 原样搬出（逻辑未改）；契约见 ./fetcher-contract.js。
 */

import { STATUS } from '../quota-snapshot.js';
import { num, pctNum, resolveCredential } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

/* ------------------------- 智谱 GLM / bigmodel.cn -------------------------
 * 国际（api.z.ai）与国内（open.bigmodel.cn）两站，参数化共用。
 * GET {base}/api/monitor/usage/quota/limit → data.limits[]（参考 token-monitor 实现）：
 *   type ∈ TOKENS_LIMIT / CREDIT_LIMIT（token 窗口）/ TIME_LIMIT（MCP 月度桶，忽略）
 *   usage（总量）/ remaining（剩余）/ percentage / next_reset_time；
 *   窗口编码 unit+number：5=分钟 3=小时 1=天 6=周。
 *  token 类按窗口分钟升序：最短 → 5小时用量，最长 → 7天用量（与 Kimi/OpenCode 同款展示）。
 */

const ZAI_REGIONS = {
  global: { base: 'https://api.z.ai', label: 'GLM' },
  cn: { base: 'https://open.bigmodel.cn', label: 'GLM Coding（CN）' },
};
const ZAI_QUOTA_PATH = '/api/monitor/usage/quota/limit';
/** glm-code-plan（cn 区）的凭证变量，按序尝试、任一配好即可用：DSH 原生路由用
 *  GLM_CODE_PLAN_API_KEY，pi-ai 渠道（zai-coding-cn，已归一到这里）用 ZAI_CODING_CN_API_KEY。
 *  两者打同一个官方端点、同一套解析，故合并为一条提供方；每次抓取实时解析，换 key 不改代码。 */
const GLM_CODE_PLAN_ENV_KEYS = ['GLM_CODE_PLAN_API_KEY', 'ZAI_CODING_CN_API_KEY'];

/** unit+number → 窗口分钟（unit：5=分钟 3=小时 1=天 6=周）。 */
function zaiWindowMinutes(unit, number) {
  if (unit === null || number === null || number <= 0) return null;
  if (unit === 5) return number;
  if (unit === 3) return number * 60;
  if (unit === 1) return number * 24 * 60;
  if (unit === 6) return number * 7 * 24 * 60;
  return null;
}

/** limit → 已用百分比（usage/remaining 优先，percentage 兜底）。 */
function zaiUsedPercent(limit) {
  const total = num(limit.usage ?? limit.total);
  const remaining = num(limit.remaining);
  const currentValue = num(limit.currentValue ?? limit.current_value);
  let usedRaw = null;
  if (remaining !== null && total !== null) {
    usedRaw = currentValue === null ? total - remaining : Math.max(total - remaining, currentValue);
  } else if (currentValue !== null) {
    usedRaw = currentValue;
  }
  if (usedRaw !== null && total !== null && total > 0) {
    return Math.max(0, Math.min(100, Math.round((usedRaw / total) * 100)));
  }
  return pctNum(limit.percentage ?? limit.usedPercent ?? limit.used_percent);
}

/** limit → 重置时刻（毫秒时间戳）；无有效时间返回 undefined。
 *  bigmodel.cn 返回毫秒时间戳（实测 1792043549840），z.ai 可能返回日期字符串。 */
function zaiResetAt(limit) {
  const r = limit.nextResetTime ?? limit.next_reset_time;
  if (!r) return undefined;
  const s = String(r).trim();
  const ms = /^\d+$/.test(s) ? (s.length >= 13 ? Number(s) : Number(s) * 1000) : NaN;
  if (Number.isFinite(ms) && ms > 0) return ms;
  const t = new Date(s).getTime();
  return Number.isFinite(t) && t > 0 ? t : undefined;
}

async function fetchZaiRegion(ctx, config, region) {
  const R = ZAI_REGIONS[region];
  const canonicalId = region === 'cn' ? 'glm-code-plan' : 'zai';
  const providerId = typeof config.providerId === 'string' && config.providerId
    ? config.providerId
    : canonicalId;
  // cn 区（glm-code-plan）凭证变量按序尝试，见 GLM_CODE_PLAN_ENV_KEYS 注释
  const envKeys = region === 'cn' ? GLM_CODE_PLAN_ENV_KEYS : ['ZAI_API_KEY'];
  // 两家都查 coding plan 的窗口配额（同一端点、同一解析），按 quota 型产出
  const base = { providerId, billingProviderId: canonicalId, billingType: 'quota' };
  let key;
  const credentialRef = typeof config.credentialRef === 'string' ? config.credentialRef.trim() : '';
  if (credentialRef) key = await resolveCredential(ctx, credentialRef);
  if (!key) {
    for (const ref of envKeys) {
      key = await resolveCredential(ctx, ref);
      if (key) break;
    }
  }
  if (!key) return { ...base, status: STATUS.NO_CREDENTIAL };

  const baseUrl = (config.baseUrl || R.base).replace(/\/+$/, '');
  const url = (config.url || `${baseUrl}${ZAI_QUOTA_PATH}`).replace(/\/+$/, '');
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
  // 智谱业务错误也返回 HTTP 200：成功响应 z.ai 是 code=0，bigmodel.cn 是 code=200
  //（实测 glm-code-plan /api/monitor/usage/quota/limit，且 success=true 并存）——
  // success!==false 且 code 缺省/为 0/为 200 都算成功，其余视为业务失败。
  // 按量付费账户无查询口（如"当前用户不存在coding plan"）——key 有效但官方未开放，
  // 统一提示"官方暂未提供查询接口"。
  const rdata = res.data;
  const bizCode = rdata && typeof rdata === 'object' && rdata.code !== undefined ? Number(rdata.code) : null;
  const bizFailed = (rdata && typeof rdata === 'object' && rdata.success === false)
    || (bizCode !== null && bizCode !== 0 && bizCode !== 200);
  if (rdata && typeof rdata === 'object' && bizFailed) {
    return { ...base, status: STATUS.NO_DATA, message: '官方暂未提供查询接口' };
  }
  const data = res.data && res.data.data;
  const limits = Array.isArray(data && data.limits) ? data.limits : (Array.isArray(data) ? data : []);
  const tokenLimits = [];
  for (const limit of limits) {
    if (!limit || typeof limit !== 'object') continue;
    const type = String(limit.type || limit.limit_type || '').trim().toUpperCase();
    if ((type === 'TOKENS_LIMIT' || type === 'CREDIT_LIMIT' || type === '') && zaiUsedPercent(limit) !== null) {
      tokenLimits.push(limit);
    }
  }
  // 按窗口分钟升序：最短 = 5小时滚动，最长 = 7天/更大窗口
  tokenLimits.sort((a, b) => {
    const am = zaiWindowMinutes(num(a.unit), num(a.number)) ?? Number.MAX_SAFE_INTEGER;
    const bm = zaiWindowMinutes(num(b.unit), num(b.number)) ?? Number.MAX_SAFE_INTEGER;
    return am - bm;
  });
  const session = tokenLimits.length >= 2 ? tokenLimits[0]
    : (tokenLimits[0] && (zaiWindowMinutes(num(tokenLimits[0].unit), num(tokenLimits[0].number)) ?? Infinity) <= 360 ? tokenLimits[0] : null);
  const weekly = tokenLimits.length >= 2 ? tokenLimits[tokenLimits.length - 1]
    : (session ? null : (tokenLimits[0] || null));

  const timeWindows = [];
  if (session) {
    timeWindows.push({ period: '5h', usedPct: zaiUsedPercent(session), resetAt: zaiResetAt(session) });
  }
  if (weekly) {
    timeWindows.push({ period: '7d', usedPct: zaiUsedPercent(weekly), resetAt: zaiResetAt(weekly) });
  }
  // 清理缺字段的窗口（usedPct 必须是数字）
  const valid = timeWindows.filter((w) => typeof w.usedPct === 'number');
  if (!valid.length) {
    return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
  }
  return { ...base, status: STATUS.OK, quota: { timeWindows: valid } };
}

async function fetchZai(ctx, config) {
  return fetchZaiRegion(ctx, config, 'global');
}

/** glm-code-plan：智谱 Coding 套餐额度。DSH 原生路由（providers.glm-code-plan，
 *  baseURL open.bigmodel.cn/api/anthropic）与 pi-ai 渠道的 zai-coding-cn 打同一个
 *  官方端点（/api/monitor/usage/quota/limit），后者已在 fold 层归一到本条目。 */
async function fetchGlmCodePlan(ctx, config) {
  return fetchZaiRegion(ctx, config, 'cn');
}

export const zai = {
  id: 'zai',
  billingType: 'quota',
  envKeys: ["ZAI_API_KEY"],
  fetch: fetchZai,
};

export const glmCodePlan = {
  id: 'glm-code-plan',
  vendor: 'zhipu',
  billingType: 'quota',
  envKeys: ["GLM_CODE_PLAN_API_KEY","ZAI_CODING_CN_API_KEY"],
  fetch: fetchGlmCodePlan,
};
