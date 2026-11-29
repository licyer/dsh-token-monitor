/**
 * deepseek-account 抓取器。
 * 从 fetch-quotas.js 原样搬出（逻辑未改）；契约见 ./fetcher-contract.js。
 */

import { STATUS, LINK_KEYS } from '../quota-snapshot.js';
import { money } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

/* -------------------- DeepSeek 账号渠道（deepseek-account）余额 --------------------
 * 桌面版账号登录渠道（DSH 0.1.7+ 桌面端登录后注册该路由）。数据走宿主
 * `deepseekAccount` 服务（dsh-deepseek-account-platform 提供）：
 *   - getState()   → { status, links:{ usageUrl, topUpUrl } }
 *   - getBalance(client) → { status:"ready", value: normal_wallets, bonusWallets }
 *     （normal_wallets = 充值钱包 [{currency, balance}]，bonusWallets = 赠送钱包）
 * 底层为 platform.deepseek.com 的 get_user_summary，grant token 不离开 Host。
 * web 端（命令行 dsh）三层天然隔离：未登录时路由不注册（fetcher 不会被调用）、
 * 无 deepseekAccount 服务（这里兜底 unsupported）、无 grant（getBalance 返回 null）。
 * client 参数是平台请求身份头（x-client-version/locale/timezone），仅元信息。
 *
 * 余额预警线（balance_alert）：用户账号设置里"余额不足提醒"的阈值。宿主的
 * getProfile 已把该字段裁剪掉（只留 id/头像/昵称），所以这里自己持 grant token
 * 调 /auth-api/v0/users/current 读取。失败不影响主流程（前端回退固定阈值）。
 */

const ACCOUNT_PLATFORM_ORIGIN = 'https://platform.deepseek.com';

/** 读账号 grant token（credentials 的 records 表，deepseek-account-platform/default）。 */
async function readAccountGrantToken(ctx) {
  try {
    const creds = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined;
    if (!creds || typeof creds.readRecord !== 'function') return null;
    const rec = await creds.readRecord('deepseek-account-platform/default');
    const token = rec && rec.kind === 'grant' && rec.payload && rec.payload.token;
    return typeof token === 'string' && token ? token : null;
  } catch { return null; }
}

/** 平台账号 API 请求头（与宿主 accountHeaders + platformClientHeaders 同构；仅元信息）。 */
function accountPlatformHeaders(token) {
  return {
    'x-dsh-auth-token': token,
    'x-client-bundle-id': '',
    'x-client-platform': 'desktop-win',
    'x-client-version': '0.1.7',
    'x-client-locale': 'zh_CN',
    'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
  };
}

/**
 * 读账号接口的 biz_data：平台响应包壳 { code, data: { biz_code, biz_data } }。
 * 401 → 哨兵 'unauthorized'（grant 失效/未登录）；网络/解析失败 → null。
 */
async function readAccountBiz(ctx, path) {
  const token = await readAccountGrantToken(ctx);
  if (!token) return null;
  try {
    const res = await fetchJson(`${ACCOUNT_PLATFORM_ORIGIN}${path}`, accountPlatformHeaders(token));
    if (res && res.status === 401) return 'unauthorized';
    if (!res || !res.ok || !res.data) return null;
    const biz = res.data.data && res.data.data.biz_data;
    return biz && typeof biz === 'object' ? biz : null;
  } catch { return null; }
}

/** 解析余额预警线：{ [currency]: { enabled, bound } }（如 CNY: {enabled:true, bound:5}）。 */
function parseBalanceAlert(biz) {
  const alert = biz && typeof biz.balance_alert === 'object' ? biz.balance_alert : null;
  if (!alert) return null;
  const out = {};
  for (const [cur, v] of Object.entries(alert)) {
    if (!v || typeof v !== 'object') continue;
    const bound = Number(v.alert_bound);
    out[cur] = { enabled: v.enabled === true, bound: Number.isFinite(bound) ? bound : null };
  }
  return Object.keys(out).length ? out : null;
}

/**
 * 金额格式化：平台返回高精度字符串（如 7.1464502000000000），按分取 2 位。
 *
 * 两条硬约束：
 *  1. 用**截断**而非 toFixed（四舍五入）——这是 DeepSeek 官方口径：官方 API
 *     （api.deepseek.com/user/balance）对该余额返回 "7.14"，正好等于截断值；
 *     toFixed 会得到 "7.15"，于是账号渠道与 API key 渠道显示不一致（同一账户两个数）。
 *     累计消费同理（509.8535498 → 官方 509.85）。
 *  2. 必须**走字符串截断**，不能用 n*100 取整：二进制浮点下 7.14*100 = 713.9999…，
 *     Math.floor 会把它截成 7.13（本来是整数分却被削掉一分）。
 */

async function readAccountLinks(account) {
  if (!account || typeof account.getState !== 'function') return null;
  try {
    const state = await account.getState();
    const links = state && state.links;
    if (!links || typeof links !== 'object') return null;
    const out = {};
    for (const key of LINK_KEYS) {
      const v = links[key];
      if (typeof v === 'string' && /^https?:\/\//i.test(v)) out[key] = v;
    }
    return Object.keys(out).length ? out : null;
  } catch { return null; }
}

async function fetchDeepSeekAccount(ctx) {
  const base = { providerId: 'deepseek-account', billingType: 'balance' };
  // 宿主账号服务仅作"桌面版已登录环境"的存在性检测（web 端无此服务 → 未适配）
  const account = typeof ctx.get === 'function' ? ctx.get('deepseekAccount') : undefined;
  if (!account || typeof account.getBalance !== 'function') {
    return { ...base, status: STATUS.UNSUPPORTED };
  }
  const links = await readAccountLinks(account);

  // 首选：自调平台接口（全量：钱包 + 累计消费 + 余额预警线）。
  // 预防措施：拿不到认证 token（升级导致 credentials 结构变化等）或网络失败时，
  // 回退官方封装的 getBalance（宿主管 token/401）——基础余额照常渲染，
  // 只是没有累计消费与动态预警线。
  const token = await readAccountGrantToken(ctx);
  if (token) {
    const [summary, current] = await Promise.all([
      readAccountBiz(ctx, '/api/v0/users/get_user_summary'),
      readAccountBiz(ctx, '/auth-api/v0/users/current'),
    ]);
    if (summary === 'unauthorized' || current === 'unauthorized') {
      // token 失效：官方通道读同一凭证同样失效，无需再试
      return { ...base, status: STATUS.NO_CREDENTIAL, message: '账号未登录或凭证失效' };
    }
    if (summary) {
      const balance = buildBalanceFromWallets(
        summary.normal_wallets, summary.bonus_wallets, summary.total_costs, parseBalanceAlert(current),
      );
      if (balance) return { ...base, status: STATUS.OK, balance, ...(links ? { links } : {}) };
    }
    // summary 为 null 或钱包为空：继续走下方官方通道兜底
  }

  // 回退：官方 getBalance（宿主封装 token 管理）——只有钱包数据（无累计消费/预警线）
  const client = {
    version: '0.1.7',
    locale: 'zh-CN',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  };
  let result;
  try {
    result = await account.getBalance(client);
  } catch (error) {
    return { ...base, status: STATUS.REQUEST_FAILED, message: errorText(error) };
  }
  if (!result || result.status !== 'ready') {
    return { ...base, status: STATUS.NO_CREDENTIAL, message: '账号未登录或凭证失效' };
  }
  const balance = buildBalanceFromWallets(result.value, result.bonusWallets, null, null);
  if (!balance) return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
  return { ...base, status: STATUS.OK, balance, ...(links ? { links } : {}) };
}

/**
 * 钱包数组 → balance 容器（只有本文件用的聚合逻辑，故不放进 shared）。
 * 按币种聚合 充值(normal) + 赠送(bonus)：amount = 两者之和，recharged/granted 分别保留，
 * costs 提供时附 spent（累计消费）；alert 提供时取 CNY 优先的预警线。
 * 没有任何币种时返回 null（由调用方判定为"无有效额度数据"）。
 */

function buildBalanceFromWallets(normal, bonus, costs, alert) {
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

export const deepseekAccount = {
  id: 'deepseek-account',
  billingType: 'balance',
  envKeys: [],
  fetch: fetchDeepSeekAccount,
};
