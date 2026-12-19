/**
 * Magpie 抓取器（本地网关，统一余量接口 `/v1/magpie/quotas?kept=1`）。
 *
 * magpie 把各家供应商（订阅 / 套餐 / 余额）统一成一个 data 数组返回，每条是一个
 * 上游账号/Key。我们把这批条目**拆成多份快照**（同一 providerId: 'magpie'，
 * 用 displayLabel 区分），这样弹层一张 Magpie 卡里能同时展示订阅窗口、余额、
 * 以及有 error 的条目（例如没有生效套餐）。
 *
 * 路由识别：DSH 路由 id 为 magpie / magpie-responses / magpie-anthropic，
 * 或 apiKeyEnv === MAGPIE_GATEWAY_KEY（见 lib/index.js dispatchFor）。
 */

import { STATUS } from '../quota-snapshot.js';
import { resolveCredential } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

const DEFAULT_BASE = 'http://127.0.0.1:3425';
const GATEWAY_KEY_ENV = 'MAGPIE_GATEWAY_KEY';

/** 去掉结尾斜杠与 /v1：网关根地址（hello 与 /v1/magpie/* 都挂在这个根上）。 */
export function gatewayRoot(baseURL) {
  let base = String(baseURL || DEFAULT_BASE).trim().replace(/\/+$/, '');
  base = base.replace(/\/v1$/i, '').replace(/\/+$/, '');
  return base;
}

/** magpie 窗口名 → 我们的 period。认不出的返回 null（不猜）。 */
const WINDOW_MAP = [
  [/^5\s*(?:h|hour|hours)$/i, '5h'],
  [/^7\s*(?:d|day|days)$/i, '7d'],
  [/^(?:weekly|week)$/i, '7d'],
  [/^30\s*(?:d|day|days)$/i, '30d'],
  [/^(?:monthly|month)$/i, 'month'],
];

export function mapWindowName(name) {
  const s = String(name || '').trim();
  if (!s) return null;
  for (const [re, period] of WINDOW_MAP) if (re.test(s)) return period;
  return null;
}

/** 解析余额字符串（如 "¥10.08" / "$12.40" / "1,234.5 CNY"）→ { amount, currency } 或 null。 */
export function parseBalance(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  // 注意：先取数值再判币种——`$12.40` 里的 `$` 不能被正则当结尾锚点
  const numText = s.replace(/[^\d.,-]/g, '').replace(/,/g, '');
  const amount = Number(numText);
  if (!Number.isFinite(amount)) return null;
  const currency = /¥|cny/i.test(s) ? 'CNY'
    : /€|eur/i.test(s) ? 'EUR'
      : /£|gbp/i.test(s) ? 'GBP'
        : /usd|^\$/i.test(s) ? 'USD'
          : 'CNY';
  return { amount, currency };
}

/** 条目的展示标签：上游 provider（+ 账号标识）。 */
function entryLabel(entry) {
  const name = String(entry.name || entry.provider || '').trim() || 'magpie';
  // 套餐不放标题：卡片右栏由前端沿用旧版「套餐 · 模型」拼接，避免重复
  return name;
}

/**
 * Magpie 上游 provider → 我们映射表里用于充值/续费链接的 providerId。
 * - deepseek：DeepSeek 余额 → deepseek（urls.balance）
 * - codex / chatgpt：ChatGPT Codex 订阅 → chatgpt-codex（urls.usage）
 * - zcode：ZCode → zcode（映射表里的官方地址）
 * 其余未登记的返回 undefined，前端回退用快照的 providerId（magpie，无链接）。
 */
const BILLING_PROVIDER = {
  deepseek: 'deepseek',
  codex: 'chatgpt-codex',
  chatgpt: 'chatgpt-codex',
  zcode: 'zcode',
};

function billingProviderOf(entry) {
  const id = String(entry.provider || '').trim().toLowerCase();
  if (BILLING_PROVIDER[id]) return BILLING_PROVIDER[id];
  const name = String(entry.name || '').trim().toLowerCase();
  if (BILLING_PROVIDER[name]) return BILLING_PROVIDER[name];
  return undefined;
}

/**
 * magpie 响应 data[] → 快照数组。每个条目一份快照（同一 providerId: 'magpie'）。
 * @returns {Array<object>} 至少一个元素（拿不到数据时是一个 status 非 OK 的快照）
 */
export function magpieSnapshots(payload, providerId) {
  const pid = providerId || 'magpie';
  const data = Array.isArray(payload && payload.data) ? payload.data : [];
  const out = [];

  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    const label = entryLabel(entry);
    // 上游 provider 进快照字段：前端按当前模型前缀过滤/高亮，不依赖展示名
    const base = {
      providerId: pid,
      displayLabel: label,
      upstream: String(entry.provider || '').trim(),
      billingProviderId: billingProviderOf(entry),
    };

    if (entry.error) {
      // 有 error：仍按 kind 给出计费类型；状态给失败态（无套餐 / 查询失败），不伪造 0
      const isPlan = entry.kind !== 'balance';
      out.push({
        ...base,
        billingType: isPlan ? 'quota' : 'balance',
        status: STATUS.NO_PLAN,
        message: '未识别到有效套餐',
      });
      continue;
    }

    if (entry.kind === 'balance') {
      const b = parseBalance(entry.balance);
      if (!b) {
        out.push({ ...base, billingType: 'balance', status: STATUS.NO_DATA });
        continue;
      }
      out.push({
        ...base,
        billingType: 'balance',
        status: STATUS.OK,
        balance: { amount: b.amount, currency: b.currency },
      });
      continue;
    }

    // subscription / plan：把 windows 映射成 timeWindows
    const windows = [];
    for (const w of (entry.windows || [])) {
      if (!w || typeof w !== 'object') continue;
      const period = mapWindowName(w.name);
      if (!period) continue;
      const usedPct = typeof w.remaining === 'number' ? 100 - w.remaining
        : (typeof w.used === 'number' ? w.used : null);
      if (usedPct === null || usedPct < 0 || usedPct > 100) continue;
      const resetAt = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
      const win = { period, usedPct: Math.max(0, Math.min(100, usedPct)) };
      if (Number.isFinite(resetAt)) win.resetAt = resetAt;
      windows.push(win);
    }
    if (!windows.length) {
      out.push({ ...base, billingType: 'quota', status: STATUS.NO_DATA });
      continue;
    }
    out.push({
      ...base,
      billingType: 'quota',
      status: STATUS.OK,
      quota: { plan: entry.plan || undefined, timeWindows: windows },
    });
  }

  if (!out.length) {
    out.push({ providerId: pid, billingType: 'quota', status: STATUS.NO_DATA });
  }
  return out;
}

/**
 * 抓取：读网关根地址与凭证（来自 DSH 路由配置），请求 /v1/magpie/quotas?kept=1。
 */
async function fetchMagpie(ctx, config) {
  const providerId = (config && config.providerId) || 'magpie';
  const base = gatewayRoot(config && config.baseURL);
  const keyRef = (config && config.credentialRef) || GATEWAY_KEY_ENV;
  const key = await resolveCredential(ctx, keyRef);
  const headers = key ? { authorization: `Bearer ${key}` } : {};

  let res;
  try {
    res = await fetchJson(`${base}/v1/magpie/quotas?kept=1`, headers);
  } catch (error) {
    return { providerId, billingType: 'quota', status: STATUS.REQUEST_FAILED, message: errorText(error) };
  }
  if (res.status === 401 || res.status === 403) {
    return { providerId, billingType: 'quota', status: STATUS.UNAUTHORIZED };
  }
  if (res.status !== 200) {
    return { providerId, billingType: 'quota', status: STATUS.REQUEST_FAILED, message: `HTTP ${res.status}` };
  }

  const snapshots = magpieSnapshots(res.data, providerId);
  return snapshots;
}

export const magpie = {
  id: 'magpie',
  billingType: 'mixed',
  envKeys: [GATEWAY_KEY_ENV],
  fetch: fetchMagpie,
};
