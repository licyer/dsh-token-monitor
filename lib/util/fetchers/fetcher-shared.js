/**
 * 抓取器公共工具：**两家以上**实现都会用到的小函数才放这里。
 * 只被一家用到的（如 deepseek-account 的钱包聚合）留在那家自己的文件里。
 */

import { errorText } from '../http.js';

/** 数值解析：字符串/数字 → number 或 null。 */
export function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 百分比解析并夹取 0-100（字符串百分比常见于各家响应）。 */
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

/**
 * 金额 → 分精度数字。
 * 先用 "toFixed(10) + 截到 2 位小数" 规避二进制表示误差（与官方口径一致），
 * 非数字（缺失/占位符）一律返回 0，避免把 NaN 写进快照。
 */
export function money(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const fixed = Math.abs(n).toFixed(10);
  const cut = fixed.slice(0, fixed.indexOf('.') + 3);
  const rounded = Number((n < 0 ? '-' : '') + cut);
  return Number.isFinite(rounded) ? rounded : 0;
}
