/**
 * commandcode 抓取器。
 * 从 fetch-quotas.js 原样搬出（逻辑未改）；契约见 ./fetcher-contract.js。
 */

import { STATUS } from '../quota-snapshot.js';
import { num, resolveCredential, money } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

/* --------------------- Command Code 订阅额度 ---------------------
 * commandcode.ai（LLM 订阅平台，provider id = 'commandcode'，凭证 COMMANDCODE_API_KEY）：
 * 月额度 + 5 小时 / 7 天滚动窗口（与 Kimi / OpenCode 同构的窗口语义）。
 * 抓取链（Bearer 鉴权，base 可被 config.baseUrl 覆盖）：
 *   GET {base}/alpha/whoami            → { user, org: { id }? }（组织账号后续接口需带 orgId）
 *   GET {base}/alpha/billing/credits   → { credits: { monthlyCredits, purchasedCredits, freeCredits,
 *                                                     monthlyResetAt? },
 *                                          windowLimits: { limited, fiveHour: { used, cap, resetAt },
 *                                                          weekly: { used, cap, resetAt } } }
 *   GET {base}/alpha/usage/summary     → { totalCost, periodBasis: 'billing-period', periodStart, ... }
 * 语义（2026-09 真实个人账号响应校准；org 组织账号与 Provider 按量账号未实测）：
 *   - windowLimits 的 used/cap 是窗口内额度值（浮点）：used/cap = 窗口已用百分比；
 *     个人账号无 org，resetAt 是 epoch 毫秒（未使用的窗口返回 0，按无效处理）；
 *     Provider 按量账号 limited:false 无窗口（自动降级）。
 *   - credits.monthlyCredits = 本月剩余额度；purchased/free 为可结转的额外额度；
 *     summary.totalCost = 本账单周期已消耗（periodBasis=billing-period）。
 *   - summary.periodStart = 当前账单周期起点（2026-10-14 实测，新周期刚开始时值≈now；
 *     ISO 串）。月度重置没有直接字段（credits.monthlyResetAt 可选、实测不出现），
 *     用 periodStart 逐月 +1 推到未来推算（= 套餐周期的重置日，见 fetchCommandCode）。
 * 端点与参考实现同源：Anhydrite/pi-quota-monitoring。
 */

const COMMANDCODE_BASE = 'https://api.commandcode.ai';

/** 把 epoch 秒 / 毫秒或 ISO 时间统一成插件口径的毫秒（resetAt 语义与 OpenCode 一致）。
 *  0 视为无效：Command Code 窗口未使用时 resetAt 返回 0（不是有效重置时刻），
 *  避免未使用的窗口显示"0min后重置"。 */
function toResetMs(v) {
  if (v === null || v === undefined) return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return n > 1e12 ? n : (n > 0 ? n * 1000 : undefined);
  const ms = Date.parse(String(v));
  return Number.isNaN(ms) ? undefined : ms;
}

/** 估算下个自然月 1 日（最后的兜底：无 monthlyResetAt 且 summary 无有效 periodStart 时才用）。
 *  注意这是"日历月"不是"套餐周期"——能走账单周期锚点就不要用它（见 fetchCommandCode）。 */
function nextMonthStartMs() {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
}

/**
 * 从锚点日加 n 个月，并**夹紧到目标月最后一天**（月末夹紧）。
 *
 * 为什么不能直接 `setMonth(+1)`：目标月没有该日号时会溢出到下下个月
 * （1/31 + 1 月 → JS 得到 3/3，而不是 2/28），且逐月累加会让日期永久降级
 * （一旦变成 28 号就回不到 31 号）。这里每次都按锚点的原始日号重算，只把超出部分夹到月末。
 *
 * @param {number} anchorMs 锚点时间戳（账单周期起点）
 * @param {number} n 要加几个月（≥1）
 * @returns {number} 加完后的时间戳
 */
function addMonthsClamped(anchorMs, n) {
  const src = new Date(anchorMs);
  const day = src.getDate();
  // 先落到目标月的 1 号，避免 Date 构造时溢出
  const target = new Date(src.getFullYear(), src.getMonth() + n, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(day, lastDay));
  return target.getTime();
}

async function fetchCommandCode(ctx, config) {
  const base = { providerId: 'commandcode', billingType: 'quota' };
  const key = await resolveCredential(ctx, 'COMMANDCODE_API_KEY');
  if (!key) return { ...base, status: STATUS.NO_CREDENTIAL };

  const baseUrl = (config.baseUrl || COMMANDCODE_BASE).replace(/\/+$/, '');
  const headers = { authorization: `Bearer ${key}` };
  const endpointOf = (p) => `${baseUrl}${p}`;

  // Command Code 的 401 = API 密钥无效（实测 error.code=UNAUTHORIZED，message 要求
  // `cmd login` 或去 Studio 重新生成）。各平台状态码语义并不统一（有的 401 是未授权、
  // 有的用它表示 key 失效），故这里只给本平台单独判定，不做全局统一映射。
  const expiredError = 'API 密钥无效';

  // 1) whoami：组织账号的额度接口需带 orgId；个人账号 org=null 不带查询串。
  let whoami;
  try {
    whoami = await fetchJson(endpointOf('/alpha/whoami'), headers);
  } catch (error) {
    return { ...base, status: STATUS.REQUEST_FAILED, message: errorText(error) };
  }
  if (!whoami.ok) {
    return whoami.status === 401
      ? { ...base, status: STATUS.UNAUTHORIZED, message: expiredError }
      : { ...base, status: STATUS.REQUEST_FAILED, message: `HTTP ${whoami.status}` };
  }
  const orgId = whoami.data && whoami.data.org && whoami.data.org.id ? String(whoami.data.org.id) : '';
  const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : '';

  // 2) 额度 + 用量并行（互不依赖，耗时取慢的一家；失败按整体接口失败处理）
  const creditsPath = `/alpha/billing/credits${qs}`;
  const summaryPath = `/alpha/usage/summary${qs}`;
  const [creditsRes, summaryRes] = await Promise.all([
    fetchJson(endpointOf(creditsPath), headers),
    fetchJson(endpointOf(summaryPath), headers),
  ]);
  const failed = [creditsRes, summaryRes].find((r) => !r.ok);
  if (failed) {
    return failed.status === 401
      ? { ...base, status: STATUS.UNAUTHORIZED, message: expiredError }
      : { ...base, status: STATUS.REQUEST_FAILED, message: `HTTP ${failed.status}` };
  }

  // 3) 解析（字段缺失即缺省 0；无任何窗口且无结转额度视为无额度数据）
  const cbody = creditsRes.data && typeof creditsRes.data === 'object' ? creditsRes.data : {};
  const cred = (cbody.credits && typeof cbody.credits === 'object') ? cbody.credits : {};
  const win = (cbody.windowLimits && typeof cbody.windowLimits === 'object') ? cbody.windowLimits : {};
  const num0 = (v) => { const n = num(v); return n === null ? 0 : n; };
  const monthlyRemain = num0(cred.monthlyCredits);
  const purchased = num0(cred.purchasedCredits);
  const free = num0(cred.freeCredits);
  const sbody = summaryRes.data && typeof summaryRes.data === 'object' ? summaryRes.data : {};
  const spent = num0(sbody.totalCost);
  const balance = monthlyRemain + purchased + free;

  /** 窗口 → 时间窗项：已用% = used/cap；字段不全或 cap 非正返回 null。 */
  const windowOf = (period, w) => {
    if (!w || typeof w !== 'object') return null;
    const used = num(w.used);
    const cap = num(w.cap);
    if (used === null || cap === null || cap <= 0) return null;
    const out = { period, usedPct: Math.max(0, Math.min(100, Math.round((used / cap) * 100))) };
    const resetAt = toResetMs(w.resetAt);
    if (resetAt !== undefined) out.resetAt = resetAt;
    return out;
  };
  const w5 = windowOf('5h', win.fiveHour);
  const w7 = windowOf('7d', win.weekly);

  // 账单周期锚点：usage/summary 的 periodStart（periodBasis=billing-period，实测语义=当前周期起点）。
  // 月度重置日 = 从锚点逐月 +1 推到未来（套餐按订阅周期滚动，如 10-14 订则每月 14 号重置）。
  const billingAnchor = toResetMs(sbody.periodStart);
  let billingResetAt;
  if (billingAnchor !== undefined) {
    let target = billingAnchor;
    let n = 1;
    // 每次都用锚点的**原始日号**重算并夹紧到目标月最后一天：
    //   1/31 → 2/28（而不是 JS setMonth 溢出的 3/3）
    //   3/31 → 4/30
    // 逐月累加会让"夹紧一次"永久降级成 28 号，所以不能直接 setMonth 自增。
    while (target <= Date.now() && n <= 24) {
      target = addMonthsClamped(billingAnchor, n);
      n += 1;
    }
    billingResetAt = target;
  }

  // 月度窗：spent / (剩余 + spent)。purchased/free 结转额度与月度桶同池计算（参考 pi-quota 口径），
  // 结转部分另用 extraQuotas 单独展示，避免"总余额"被低估。
  let monthWin = null;
  if (balance + spent > 0) {
    const pct = Math.max(0, Math.min(100, Math.round((spent / (balance + spent)) * 100)));
    // 重置优先级：monthlyResetAt（接口若直接给）→ 账单周期推算 → 自然月兜底
    const resetAt = toResetMs(cred.monthlyResetAt) ?? billingResetAt ?? nextMonthStartMs();
    monthWin = { period: 'month', usedPct: pct };
    if (resetAt !== undefined) monthWin.resetAt = resetAt;
  }

  const timeWindows = [w5, w7, monthWin].filter(Boolean);
  const extraQuotas = [];
  if (purchased > 0 || free > 0) {
    // 结转额度：金额 + 拆分说明（"已购/赠送"是该数值的唯一语义来源，随额度一起给出）
    extraQuotas.push({
      label: '额外额度（结转）',
      amount: money(purchased + free),
      currency: 'CNY',
      detail: `已购 ${money(purchased)} · 赠送 ${money(free)}`,
    });
  }
  if (!timeWindows.length && !extraQuotas.length) {
    return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
  }
  const quota = { timeWindows };
  if (extraQuotas.length) quota.extraQuotas = extraQuotas;
  return { ...base, status: STATUS.OK, quota };
}

export const commandcode = {
  id: 'commandcode',
  vendor: 'commandcode',
  billingType: 'quota',
  envKeys: ["COMMANDCODE_API_KEY"],
  fetch: fetchCommandCode,
};
