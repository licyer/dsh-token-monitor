/**
 * 时间窗解析（纯函数，无 DB / 网络依赖）。
 *
 * 用量页的时间窗有两种表述：
 *  1) days 语义：0=全部、-1=昨天、-2=当月、正整数=N 天——历史形态，服务端默认走它；
 *  2) 自定义区间：from/to 两个本地日期串（YYYY-MM-DD，含首尾）。
 *
 * 本模块只负责把 2) 的原始参数解析/校验成 { from, to }；1) 的日期换算留在 index.js
 * （windowStartDay 依赖"本地时区 + 当前时刻"，只有服务端查询用）。带了 from/to 却解析
 * 失败时由 rangeFromQuery 判为 invalid、路由回 400——非法参数绝不能回落成"全部"
 * （那会静默放大统计范围）。
 */

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 区间上限（天，含首尾）：与 days 语义的 3650 上限同口径，防手改 URL 拉全表。 */
export const MAX_RANGE_DAYS = 3650;

/** 'YYYY-MM-DD' → 规范串；格式不对 / 日期不存在（如 2026-02-31）返回 ''。 */
export function normDay(raw) {
  const m = DAY_RE.exec(String(raw == null ? '' : raw).trim());
  if (!m) return '';
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(y, mo - 1, d);
  // Date 会把 2026-02-31 静默进位成 3 月 3 日，回读三要素才算合法日期
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return '';
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** 两个日期串相差的天数（to - from）。只接受规范串，用 UTC 零点算避免夏令时干扰。 */
export function dayGap(from, to) {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

/**
 * 解析自定义区间参数（from/to）。
 * - 任一缺失 / 非法 / from > to → null（调用方：rangeFromQuery 据此判 400）
 * - 超过 MAX_RANGE_DAYS：把 from 夹到 to-(MAX-1)，保留用户的结束日期
 *   （与 days 的 3650 上限同口径；只有手改 URL 才会触发，前端另有校验）
 */
export function parseRange(fromRaw, toRaw) {
  const from = normDay(fromRaw);
  const to = normDay(toRaw);
  if (!from || !to || from > to) return null;
  if (dayGap(from, to) <= MAX_RANGE_DAYS - 1) return { from, to };
  const start = new Date(Date.parse(`${to}T00:00:00Z`) - (MAX_RANGE_DAYS - 1) * 86_400_000);
  const p = (x) => String(x).padStart(2, '0');
  return {
    from: `${start.getUTCFullYear()}-${p(start.getUTCMonth() + 1)}-${p(start.getUTCDate())}`,
    to,
  };
}

/**
 * 从查询参数取自定义区间（路由入口用）：
 * - 没带 from/to → { win: null }（走 days 语义）
 * - 带了且合法   → { win: { from, to } }
 * - 带了但非法   → { invalid: true }（路由回 400）。**不能回落 days**：前端只传 from/to 时
 *   days 缺省为 0，回落就成了"全部"，统计范围被悄悄放大。只带了一端也算非法。
 */
export function rangeFromQuery(searchParams) {
  if (!searchParams.has('from') && !searchParams.has('to')) return { win: null };
  const win = parseRange(searchParams.get('from'), searchParams.get('to'));
  return win ? { win } : { invalid: true };
}
