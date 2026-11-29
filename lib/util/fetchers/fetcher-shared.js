/**
 * 抓取器公共工具：多家实现都会用到的小函数。
 * 从 fetch-quotas.js 原样搬出（逻辑未改），谁用谁 import。
 */

import { errorText } from '../http.js';

export function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function pctNum(v) {
  const n = num(v);
  return n === null ? null : Math.max(0, Math.min(100, n));
}

/**
 * 按引用解析凭证（与 dsh-llm-pi-ai 的 apiKeyEnv 语义一致）：先走
 * ctx.credentials  seam（~/.dsh/.credentials.yaml 等托管来源），
 * 再退回进程环境变量。拿不到返回 undefined。
 */
export async function resolveCredential(ctx, ref) {
  const credentials = ctx.get('credentials');
  if (credentials && typeof credentials.resolve === 'function') {
    try {
      const hit = await credentials.resolve(ref);
      if (hit && typeof hit.value === 'string' && hit.value.trim()) return hit.value.trim();
    } catch (error) {
      ctx.logger.warn(`token-monitor: credentials.resolve(${ref}) 失败：${errorText(error)}`);
    }
  }
  const ambient = process.env[ref];
  return ambient && ambient.trim() ? ambient.trim() : undefined;
}

export function fmtMoney(s) {
  const n = Number(s);
  if (!Number.isFinite(n)) return String(s ?? '—');
  const fixed = Math.abs(n).toFixed(10);       // 足够位数，规避二进制表示误差
  const cut = fixed.slice(0, fixed.indexOf('.') + 3);
  return (n < 0 ? '-' : '') + cut;
}

/**
 * 金额 → 分精度数字（走 fmtMoney 的字符串截断，与官方口径一致）。
 * 非数字（缺失/占位符）一律返回 0，避免把 NaN 写进快照。
 */

export function money(v) {
  const n = Number(fmtMoney(v));
  return Number.isFinite(n) ? n : 0;
}

/**
 * 钱包数组 → balance 容器。
 * 按币种聚合 充值(normal) + 赠送(bonus)：amount = 两者之和，recharged/granted 分别保留，
 * costs 提供时附 spent（累计消费）；alert 提供时取 CNY 优先的预警线。
 * 没有任何币种时返回 null（由调用方判定为"无有效额度数据"）。
 */

export function buildBalanceFromWallets(normal, bonus, costs, alert) {
  const currencies = [];
  for (const w of [...(normal || []), ...(bonus || [])]) {
    if (w && typeof w.currency === 'string' && w.currency && !currencies.includes(w.currency)) {
      currencies.push(w.currency);
    }
  }
  if (!currencies.length) return null;
  // CNY 排最前（人民币账户优先）
  currencies.sort((a, b) => (a === 'CNY' ? -1 : b === 'CNY' ? 1 : 0));
  const accounts = currencies.map((cur) => {
    const n = (normal || []).find((w) => w && w.currency === cur);
    const b = (bonus || []).find((w) => w && w.currency === cur);
    const c = (costs || []).find((w) => w && w.currency === cur);
    const recharged = money(n ? n.balance : 0);
    const granted = money(b ? b.balance : 0);
    return {
      label: cur === 'CNY' ? '人民币账户' : `${cur} 账户`,
      amount: money(recharged + granted),
      currency: cur,
      recharged,
      granted,
      spent: c ? money(c.amount) : undefined,
    };
  });
  const primary = accounts.find((a) => a.currency === 'CNY') || accounts[0];
  const balance = { amount: primary.amount, currency: primary.currency, accounts };
  if (alert) {
    const pick = alert.CNY || alert[Object.keys(alert)[0]];
    if (pick && pick.enabled === true && typeof pick.bound === 'number') {
      balance.alertThreshold = pick.bound;
    }
  }
  return balance;
}

/**
 * 读宿主账号服务下发的官方操作链接（getState().links）。
 * 桌面与 web 端（0.2.2 起 web 也支持账号登录）都由宿主提供，用于「充值」按钮跳转；
 * 拿不到时前端回退内置地址（PROVIDER_URL_SEED）。失败不影响余额主流程。
 */
