/**
 * SkyAPI 抓取器（第三方中转站，OpenAI 兼容 + `/v1/usage` 余额端点）。
 *
 * 与其他提供方同一套做法：**地址与凭证都写死**（这家站对外就是这个地址，
 * 只是没有域名）。响应形如：
 *   { isValid, status, unit, remaining,
 *     quota: { limit, used, remaining, unit },
 *     usage: { today: { cost }, total: { cost } } }
 * 取 `quota.remaining`（兜底顶层 `remaining`）作余额，`quota.used` 作已用，
 * 单位取 `quota.unit` / 顶层 `unit`（实测 USD）；`isValid:false` 视为凭证失效。
 *
 * 地址来源与 openrouter 同款：`config.url` 可覆盖，否则用内置常量。
 * 契约见 ./fetcher-contract.js。
 */

import { STATUS } from '../quota-snapshot.js';
import { num, resolveCredential, money } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

const SKYAPI_USAGE_URL = 'http://43.159.131.189:8080/v1/usage';
const SKYAPI_API_KEY_ENV = 'SKYAPI_API_KEY';

/** 按路径取嵌套值（缺失返回 undefined）。 */
function getPath(value, path) {
  let cur = value;
  for (const key of path) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}

/**
 * 解析 `/v1/usage` 响应。识别不出余额字段时返回 null（交给调用方判"无有效数据"）。
 *
 * 语义区分（站长确认）：
 *  - 顶层 `remaining` = **账户余额**（真正的可用余额）；
 *  - `quota.remaining` = **给这把 key 设的限制余额**（`mode: quota_limited` 时才有），
 *    与账户余额是两个量，展示成账户行右侧的「限制余额」；
 *  - `usage.total.actual_cost / cost` = 累计消费（不随额度周期重置）。
 *
 * @returns {{ remaining: number, limitRemaining: number|null, spent: number|null, unit: string,
 *             isValid: boolean, statusText: string|null }|null}
 */
export function parseSkyapiUsage(data) {
  if (!data || typeof data !== 'object') return null;
  const quota = data.quota && typeof data.quota === 'object' ? data.quota : {};
  // 余额优先顶层 remaining；quota.remaining 是「限制余额」，单独作为展示项
  const remaining = num(data.remaining) ?? num(quota.remaining);
  if (remaining === null) return null;
  const limitRemaining = num(quota.remaining);

  // 累计消费：实付 → 原价 → key 限额已用（最后这个会随周期重置，只作兜底）
  const spent = num(getPath(data, ['usage', 'total', 'actual_cost']))
    ?? num(getPath(data, ['usage', 'total', 'cost']))
    ?? num(quota.used);

  const unitRaw = data.unit !== undefined ? data.unit : quota.unit;
  const unit = typeof unitRaw === 'string' && unitRaw.trim() ? unitRaw.trim().toUpperCase() : 'USD';

  return {
    remaining,
    limitRemaining,
    spent,
    unit,
    // isValid 表示 key 本身是否有效；缺省视为有效，交给 HTTP 状态码判断
    isValid: data.isValid !== false,
    statusText: typeof data.status === 'string' ? data.status : null,
  };
}

/** 币种 → 中文名（拼成「美元账户」这种 label；不认识的币种用「账户余额」）。 */
const CURRENCY_LABEL = {
  CNY: '人民币', USD: '美元', EUR: '欧元', JPY: '日元', HKD: '港币',
  GBP: '英镑', KRW: '韩元', TWD: '新台币', SGD: '新加坡元', AUD: '澳元', CAD: '加元',
};

/** 账户行展示名：认识币种就用「X账户」，否则「账户余额」。 */
export function accountLabelOf(unit) {
  const name = CURRENCY_LABEL[unit];
  return name ? `${name}账户` : '账户余额';
}

/* ------------------------------ 抓取 ------------------------------ */

async function fetchSkyapi(ctx, config) {
  const base = { providerId: (config && config.providerId) || 'skyapi', billingType: 'balance' };
  // 路由被改名时，providerId 与凭证引用都由调用方传进来（见 ./host-routes.js）
  const keyRef = (config && config.credentialRef) || SKYAPI_API_KEY_ENV;
  const key = await resolveCredential(ctx, keyRef);
  if (!key) return { ...base, status: STATUS.NO_CREDENTIAL };

  const url = ((config && config.url) || SKYAPI_USAGE_URL).replace(/\/+$/, '');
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

  const parsed = parseSkyapiUsage(res.data);
  if (!parsed) return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
  if (!parsed.isValid) return { ...base, status: STATUS.UNAUTHORIZED, message: '凭证已失效' };

  // 与 DeepSeek（配置 key 的那种）同构：单账户 + 累计消费。
  //
  // 注意 DeepSeek 那半行「充值 X · 赠送 Y」不是"累计充值"，而是**当前余额的构成拆分**
  // （total_balance = topped_up_balance + granted_balance）。本站没有这种拆分，那半行
  // 改为显示 **限制余额**（这把 key 的额度还剩多少，来自 quota.remaining）。
  const amount = money(parsed.remaining);
  const account = {
    label: accountLabelOf(parsed.unit),
    amount,
    currency: parsed.unit,
  };
  if (parsed.spent !== null) account.spent = money(parsed.spent);
  if (parsed.limitRemaining !== null) {
    // parts 在卡片上渲染成账户行右侧的明细文案：`限制余额 9.93`
    account.parts = [{ label: '限制余额', amount: money(parsed.limitRemaining) }];
  }
  const balance = { amount, currency: parsed.unit, accounts: [account] };
  return { ...base, status: STATUS.OK, balance };
}

export const skyapi = {
  id: 'skyapi',
  billingType: 'balance',
  envKeys: [SKYAPI_API_KEY_ENV],
  fetch: fetchSkyapi,
};
