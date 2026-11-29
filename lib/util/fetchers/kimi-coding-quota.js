/**
 * kimi-coding 抓取器。
 * 从 fetch-quotas.js 原样搬出（逻辑未改）；契约见 ./fetcher-contract.js。
 */

import { STATUS } from '../quota-snapshot.js';
import { resolveCredential, money } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

/* --------------------- Kimi For Coding 订阅额度 --------------------- */

const KIMI_BASE = 'https://api.kimi.com/coding';
/**
 * 候选额度端点，按可能性排序；首个返回非 404 JSON 的获胜。
 * `/v1/usages` 是 2026-08 实测确认的真实端点（见 parseKimiUsages）；
 * 其余保留作兜底，端点变迁时仍有机会自愈。
 */
const KIMI_CANDIDATES = [
  '/v1/usages',
  '/v1/usage',
  '/v1/users/me/quota',
  '/v1/quota',
  '/v1/users/me/usage',
  '/v1/me',
  '/v1/subscription',
];
const KIMI_HEADERS = {
  'user-agent': 'KimiCLI/1.5',
};

/**
 * Kimi 套餐体系：新版 Go/Plus/Pro/Max/Ultra（无 7 天限制，30 天周期额度 + 加油包）；
 * 旧版 Andante/Moderato/Allegretto/Allegro（5h 滚动窗口 + 7 天用量）。
 * 判断以套餐名为主；名称不认识时按响应结构兜底（usages.limit_month_* 存在 → 新体系）。
 */
const KIMI_NEW_PLANS = new Set(['go', 'plus', 'pro', 'max', 'ultra']);
const KIMI_OLD_PLANS = new Set(['andante', 'moderato', 'allegretto', 'allegro']);

/**
 * 新会员体系解析（2026-09 实测结构）：`usages.limit_5h`（5 小时滚动窗口）/
 * `limit_month_total`（月度总额度），字段为 used_ratio（已用比例 0~1）+ reset_time；
 * `booster_wallet` 为加油包钱包（STATUS_ENABLED/ACTIVE 时才返回余额，禁用态不展示）。
 * 产出 quota 片段（plan / timeWindows / extraQuotas）；无任何有效内容时返回 null。
 */
function parseKimiNewPlan(data, extras = {}) {
  const usages = data.usages || {};
  const mkWindow = (period, u, scope) => {
    if (!u || typeof u !== 'object') return null;
    const ratio = Number(u.used_ratio);
    if (!isFinite(ratio)) return null;
    const win = { period, usedPct: Math.max(0, Math.min(100, Math.round(ratio * 100))) };
    if (scope) win.scope = scope;
    const resetAt = Date.parse(u.reset_time);
    if (isFinite(resetAt)) win.resetAt = resetAt;
    return win;
  };
  const timeWindows = [
    mkWindow('5h', usages.limit_5h),
    mkWindow('month', usages.limit_month_total),
    // 编程专项额度：与总额度并列的独立计量（scope=code），只进弹层明细，不参与徽标选窗
    mkWindow('month', usages.limit_month_code, 'code'),
  ].filter(Boolean);
  // 加油包：余额（priceInCents 为分）+ 消费进度（周期消费 / 月上限）
  const extraQuotas = [];
  const bw = data.booster_wallet;
  if (bw && (bw.status === 'STATUS_ENABLED' || bw.status === 'STATUS_ACTIVE')) {
    // balance 对象在 proto3 零值时会被省略金额字段：缺失按 ¥0 处理（与改造前一致）
    const balRaw = bw.balance && (bw.balance.amount || bw.balance.value || bw.balance.remaining);
    const balCents = balRaw && balRaw.priceInCents !== undefined ? Number(balRaw.priceInCents) : 0;
    const item = { label: '加油包', amount: money(isFinite(balCents) ? balCents / 100 : 0), currency: 'CNY' };
    // limit=null 表示"无限制"：关闭月消费上限时仍要显示已消费（与改造前一致）
    const limitCents = bw.monthlyChargeLimit && bw.monthlyChargeLimit.priceInCents !== undefined
      ? Number(bw.monthlyChargeLimit.priceInCents) : NaN;
    const usedCents = bw.monthlyUsed && bw.monthlyUsed.priceInCents !== undefined
      ? Number(bw.monthlyUsed.priceInCents) : 0;
    const unlimited = bw.monthlyChargeLimitEnabled !== true || !isFinite(limitCents) || limitCents <= 0;
    item.progress = {
      used: money(isFinite(usedCents) ? usedCents / 100 : 0),
      limit: unlimited ? null : money(limitCents / 100),
      currency: 'CNY',
    };
    extraQuotas.push(item);
  }
  const plan = extras.levelName || undefined;
  if (!timeWindows.length && !extraQuotas.length && !plan) return null;
  const quota = {};
  if (plan) quota.plan = plan;
  if (timeWindows.length) quota.timeWindows = timeWindows;
  if (extraQuotas.length) quota.extraQuotas = extraQuotas;
  return quota;
}

/**
 * 专用解析器：`GET /v1/usages`（+ `/v1/me` 附带权益等级名）的实测
 * 响应结构（2026-08 校准），展示口径对齐 Kimi 官方控制台：
 * 本周用量 / 频限明细（滚动窗口）/ 我的权益（会员名胶囊）。
 * 数值字段是字符串；`usage` 是周期总额度，`limits[]` 是滚动窗口
 * （如 300 分钟 = 5 小时窗）。headline 优先用 5 小时窗口用量百分比。
 */
function parseKimiUsages(data, extras = {}) {
  if (!data || typeof data !== 'object') return null;
  // 体系分流：套餐名（新版 Go/Plus/Pro/Max/Ultra）或结构特征（usages.limit_month_*）判定新体系
  const plan = String(extras.levelName || '').toLowerCase();
  const hasNewShape = !!(data.usages && (data.usages.limit_month_total || data.usages.limit_month_code));
  const isNew = KIMI_NEW_PLANS.has(plan) || (!KIMI_OLD_PLANS.has(plan) && hasNewShape);
  if (isNew && data.usages) return parseKimiNewPlan(data, extras);
  if (!data.usage && !Array.isArray(data.limits)) return null;

  /** detail（{limit, used, remaining, resetTime}）→ 时间窗；字段不全返回 null。
   *  兼容 2026-08 实测：5 小时窗口刚重置时可能只给 remaining 不给 used，用 limit - remaining 推算。 */
  const windowOf = (period, detail) => {
    if (!detail || typeof detail !== 'object') return null;
    const limit = Number(detail.limit);
    let used = Number(detail.used);
    if (!isFinite(used) && detail.remaining !== undefined) {
      const remaining = Number(detail.remaining);
      if (isFinite(remaining)) used = limit - remaining;
    }
    if (!isFinite(limit) || limit <= 0 || !isFinite(used)) return null;
    const win = { period, usedPct: Math.max(0, Math.round((used / limit) * 100)) };
    const resetAt = Date.parse(detail.resetTime);
    if (isFinite(resetAt)) win.resetAt = resetAt;
    return win;
  };

  const timeWindows = [];
  // limits[] = 滚动窗口（300 分钟 = 5 小时窗）：只取第一个可解析的作为 5h 窗口
  if (Array.isArray(data.limits)) {
    for (const entry of data.limits) {
      const win = windowOf('5h', entry && entry.detail);
      if (win) { timeWindows.push(win); break; }
    }
  }
  // usage = 7 天用量
  const weekly = windowOf('7d', data.usage);
  if (weekly) timeWindows.push(weekly);
  if (!timeWindows.length) return null;

  const planName = extras.levelName
    || (data.user && data.user.membership && String(data.user.membership.level || '').replace(/^LEVEL_/, ''))
    || undefined;
  const quota = { timeWindows };
  if (planName) quota.plan = planName;
  return quota;
}

async function fetchKimi(ctx, config) {
  const base = { providerId: 'kimi-coding', billingType: 'quota' };
  const key = await resolveCredential(ctx, 'KIMI_CODING_API_KEY');
  if (!key) return { ...base, status: STATUS.NO_CREDENTIAL };

  const baseUrl = (config.baseUrl || KIMI_BASE).replace(/\/+$/, '');
  const candidates = config.url ? [config.url] : KIMI_CANDIDATES.map((p) => `${baseUrl}${p}`);
  let lastError = '无可用端点';
  for (const url of candidates) {
    let res;
    try {
      res = await fetchJson(url, { ...KIMI_HEADERS, authorization: `Bearer ${key}` });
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
      lastError = `HTTP ${res.status} ${url}`;
      continue;
    }
    // 附属信息（我的权益等级名 /v1/me）：尽力而为，失败不影响主结果
    const me = await fetchJson(`${baseUrl}/v1/me`, { ...KIMI_HEADERS, authorization: `Bearer ${key}` }).catch(() => null);
    const extras = {
      levelName: me && me.ok && me.data && typeof me.data.user_level_name === 'string' ? me.data.user_level_name : undefined,
      // /v1/me 是否成功：用来区分"官方明确告知等级（Free 即未订阅套餐）"与"等级未知（/v1/me 挂了）"，
      // 后者不能贸然说人家没订阅，仍按"无有效额度数据"处理
      meOk: !!(me && me.ok),
    };
    const quota = parseKimiUsages(res.data, extras);
    if (quota && quota.timeWindows && quota.timeWindows.length) {
      return { ...base, status: STATUS.OK, quota };
    }
    // 无任何窗口：官方明确告知等级且为 Free（或等级为空）→ 没有生效的 Coding 套餐
    // （到期降级或从未订阅，插件无法区分，用"无订阅"这种两者都成立的说法）
    const levelName = String(extras.levelName || '').trim();
    if (extras.meOk && (!levelName || /^free$/i.test(levelName))) {
      return { ...base, status: STATUS.NO_PLAN };
    }
    return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
  }
  return { ...base, status: STATUS.REQUEST_FAILED, message: lastError };
}

export const kimiCoding = {
  id: 'kimi-coding',
  vendor: 'kimi',
  billingType: 'quota',
  envKeys: ["KIMI_CODING_API_KEY"],
  fetch: fetchKimi,
};
