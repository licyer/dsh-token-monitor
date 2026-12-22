/**
 * WorkBuddy2API 本地网关适配。
 *
 * WorkBuddy2API 是本地 OpenAI 兼容代理，余额不在模型 API 里，而在它自己的
 * loopback-only 管理接口。它会聚合多个上游账号（WorkBuddy / Trae CN / Qoder /
 * DuMate / CodeArts / Loomy）；这里逐账号查询 credits，一个账号产出一份快照，
 * 弹层里一张账号卡。
 */

import { STATUS } from '../quota-snapshot.js';
import { fetchJson, errorText } from '../http.js';

const DEFAULT_BASE = 'http://127.0.0.1:8787';
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE = new Map();

const ACCOUNT_SOURCES = [
  {
    key: 'workbuddy', label: 'WorkBuddy',
    listPath: '/admin/api/accounts',
    creditPath: (id) => `/admin/api/accounts/${encodeURIComponent(id)}/credits`,
    checkinStatusPath: (id) => `/admin/api/accounts/${encodeURIComponent(id)}/checkin-status`,
    checkinPath: (id) => `/admin/api/accounts/${encodeURIComponent(id)}/checkin`,
  },
  {
    key: 'trae', label: 'Trae CN',
    listPath: '/admin/api/trae/accounts',
    creditPath: (id) => `/admin/api/trae/accounts/${encodeURIComponent(id)}/credits`,
    checkinStatusPath: (id) => `/admin/api/trae/accounts/${encodeURIComponent(id)}/checkin-status`,
    checkinPath: (id) => `/admin/api/trae/accounts/${encodeURIComponent(id)}/checkin`,
  },
  {
    key: 'qoder-cn', label: 'Qoder CN',
    listPath: '/admin/api/qoder/accounts',
    creditPath: (id) => `/admin/api/qoder/accounts/${encodeURIComponent(id)}/credits`,
    checkinStatusPath: (id) => `/admin/api/qoder/accounts/${encodeURIComponent(id)}/checkin-status`,
    checkinPath: (id) => `/admin/api/qoder/accounts/${encodeURIComponent(id)}/checkin`,
  },
  {
    key: 'qoder-global', label: 'Qoder Global',
    listPath: '/admin/api/qoder-global/accounts',
    creditPath: (id) => `/admin/api/qoder-global/accounts/${encodeURIComponent(id)}/credits`,
    checkinStatusPath: (id) => `/admin/api/qoder-global/accounts/${encodeURIComponent(id)}/checkin-status`,
    checkinPath: (id) => `/admin/api/qoder-global/accounts/${encodeURIComponent(id)}/checkin`,
  },
  {
    key: 'dumate', label: 'DuMate',
    listPath: '/admin/api/dumate/accounts',
    creditPath: (id) => `/admin/api/dumate/accounts/${encodeURIComponent(id)}/credits`,
    checkinStatusPath: (id) => `/admin/api/dumate/accounts/${encodeURIComponent(id)}/checkin-status`,
    checkinPath: (id) => `/admin/api/dumate/accounts/${encodeURIComponent(id)}/checkin`,
  },
  {
    key: 'codearts', label: 'CodeArts Agent',
    listPath: '/admin/api/codearts/accounts',
    creditPath: (id) => `/admin/api/codearts/accounts/${encodeURIComponent(id)}/credits`,
    checkinStatusPath: (id) => `/admin/api/codearts/accounts/${encodeURIComponent(id)}/checkin-status`,
    checkinPath: (id) => `/admin/api/codearts/accounts/${encodeURIComponent(id)}/checkin`,
  },
  {
    key: 'loomy', label: 'Loomy',
    listPath: '/admin/api/loomy/accounts',
    creditPath: (id) => `/admin/api/loomy/accounts/${encodeURIComponent(id)}/credits`,
    checkinStatusPath: (id) => `/admin/api/loomy/accounts/${encodeURIComponent(id)}/checkin-status`,
    checkinPath: (id) => `/admin/api/loomy/accounts/${encodeURIComponent(id)}/checkin`,
  },
];

/** 去掉结尾斜杠与 /v1 路径，得到 WorkBuddy2API 网关根地址。 */
export function gatewayRoot(baseURL) {
  let base = String(baseURL || DEFAULT_BASE).trim().replace(/\/+$/, '');
  base = base.replace(/\/v1(?:\/.*)?$/i, '').replace(/\/+$/, '');
  return base || DEFAULT_BASE;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function fail(base, status, message) {
  const out = { ...base, status };
  if (message) out.message = message;
  return out;
}

function expirySeconds(item) {
  const value = item && (item.expire_at ?? item.expires_at);
  if (!isFiniteNumber(value) && !(typeof value === 'string' && value.trim())) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return number > 1e12 ? number / 1000 : number;
}

/**
 * 把 WorkBuddy2API 某账号的 credits 返回转成 balance 快照余额。
 * WorkBuddy / Trae 的 `remaining` 是服务端已算好的未过期总额；packages 作为明细。
 * Qoder 使用 `buckets` 而非 `packages`；没有 packages 时把 buckets 当明细。
 */
export function creditsBalance(credits) {
  if (!credits || typeof credits !== 'object' || !isFiniteNumber(credits.remaining)) return null;
  const balance = { amount: Math.max(0, credits.remaining), currency: '积分' };
  const accounts = [];
  const now = Date.now() / 1000;
  for (const item of (Array.isArray(credits.packages) ? credits.packages : [])) {
    if (!item || typeof item !== 'object' || item.expired === true) continue;
    if (!isFiniteNumber(item.remaining) || item.remaining <= 0) continue;
    const expires = expirySeconds(item);
    if (expires !== null && expires <= now) continue;
    const rawLabel = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '积分包';
    const account = {
      label: rawLabel.replace(/^Buddy\s*AI\s*/i, '').trim() || '积分包',
      amount: Math.max(0, item.remaining),
      currency: '积分',
    };
    if (expires !== null) account.expiresAt = Math.round(expires * 1000);
    accounts.push(account);
  }
  if (!accounts.length && Array.isArray(credits.buckets)) {
    for (const bucket of credits.buckets) {
      if (!bucket || !isFiniteNumber(bucket.remaining) || bucket.remaining <= 0) continue;
      accounts.push({
        label: bucket.kind === 'userQuota' ? '套餐额度' : '附加额度',
        amount: Math.max(0, bucket.remaining),
        currency: '积分',
      });
    }
  }
  if (accounts.length) balance.accounts = accounts;
  return balance;
}

function accountName(account) {
  for (const value of [account.nickname, account.uid]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return String(account.id).slice(-6) || '账号';
}

async function listGatewayAccounts(base, ctx) {
  const entries = [];
  let listErrors = 0;
  let firstListError = '';
  for (const source of ACCOUNT_SOURCES) {
    let res;
    try {
      res = await fetchJson(`${base}${source.listPath}`);
    } catch (error) {
      listErrors += 1;
      if (!firstListError) firstListError = errorText(error);
      ctx?.logger?.warn?.(`token-monitor: WorkBuddy2API ${source.label} 账号列表查询异常：${errorText(error)}`);
      continue;
    }
    // 旧版 WorkBuddy2API 没有某些上游路由；404 视为该上游未启用。
    if (res.status === 404) continue;
    if (res.status === 401 || res.status === 403) {
      listErrors += 1;
      if (!firstListError) firstListError = `HTTP ${res.status}`;
      continue;
    }
    if (!res.ok || !res.data || !Array.isArray(res.data.accounts)) {
      listErrors += 1;
      if (!firstListError) firstListError = `HTTP ${res.status}`;
      continue;
    }
    for (const account of res.data.accounts) {
      if (!account || typeof account.id !== 'string' || !account.id) continue;
      entries.push({ source, account });
    }
  }
  return { entries, listErrors, firstListError };
}

async function queryGateway(base, providerId, ctx) {
  const baseSnapshot = {
    providerId,
    billingProviderId: 'workbuddy2api',
    billingType: 'balance',
    badgeMode: 'sum',
  };
  const { entries, listErrors, firstListError } = await listGatewayAccounts(base, ctx);

  if (!entries.length) {
    return [fail(baseSnapshot, STATUS.REQUEST_FAILED,
      listErrors ? (firstListError || 'HTTP 502') : 'WorkBuddy2API 未添加账号')];
  }

  const labels = new Map();
  const snapshots = [];
  for (const { source, account } of entries) {
    let displayLabel = `${source.label} · ${accountName(account)}`;
    const n = (labels.get(displayLabel) || 0) + 1;
    labels.set(displayLabel, n);
    if (n > 1) displayLabel += ` #${n}`;
    const per = { ...baseSnapshot, displayLabel, upstream: source.key };

    // 平台账号列表自带 checkin，但可能不是最新状态；再查一次签到状态接口。
    // 状态查询失败时退回账号列表里的 checkin，不阻断余额展示。
    let checkin = account.checkin && typeof account.checkin === 'object' ? account.checkin : null;
    try {
      const checkinRes = await fetchJson(`${base}${source.checkinStatusPath(account.id)}`);
      if (checkinRes.ok && checkinRes.data && typeof checkinRes.data === 'object') {
        checkin = checkinRes.data;
      }
    } catch { /* 保留账号列表自带的状态 */ }
    if (checkin) per.checkin = checkin;

    let res;
    try {
      res = await fetchJson(`${base}${source.creditPath(account.id)}`);
    } catch (error) {
      snapshots.push(fail(per, STATUS.REQUEST_FAILED, errorText(error)));
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      snapshots.push(fail(per, STATUS.UNAUTHORIZED, `凭证被拒绝（HTTP ${res.status}）`));
      continue;
    }
    if (!res.ok || !res.data) {
      const code = res.data && res.data.error;
      if (code === 'authentication_error') {
        snapshots.push(fail(per, STATUS.REQUEST_FAILED, 'WorkBuddy2API 未登录'));
      } else {
        snapshots.push(fail(per, STATUS.REQUEST_FAILED, `HTTP ${res.status}`));
      }
      continue;
    }
    const credits = res.data;
    if (credits.partial === true || credits.status === 'partial') {
      snapshots.push(fail(per, STATUS.NO_DATA, 'WorkBuddy2API 额度数据不完整'));
      continue;
    }
    if (credits.status && credits.status !== 'ok' && credits.status !== 'partial') {
      snapshots.push(fail(per, STATUS.NO_DATA, '未识别到额度字段'));
      continue;
    }
    const balance = creditsBalance(credits);
    if (!balance) {
      snapshots.push(fail(per, STATUS.NO_DATA, '未识别到额度字段'));
      continue;
    }
    snapshots.push({ ...per, status: STATUS.OK, balance });
  }
  return snapshots;
}

function checkinStatusOf(checkin) {
  if (!checkin || typeof checkin !== 'object') return 'unknown';
  if (typeof checkin.status === 'string' && checkin.status) return checkin.status;
  if (checkin.checked === true) return 'checked';
  if (checkin.checked === false) return 'unchecked';
  return 'unknown';
}

/**
 * 一键签到：逐账号先查签到状态，只对当前明确为未签到的账号发 POST。
 * 请求都发给 WorkBuddy2API 本地管理接口，由平台再调用各上游签到入口。
 */
export async function checkinWorkBuddy2Api(ctx, config = {}) {
  const base = gatewayRoot(config.baseURL);
  const { entries, listErrors, firstListError } = await listGatewayAccounts(base, ctx);
  if (!entries.length) {
    return {
      ok: false,
      error: listErrors ? (firstListError || 'HTTP 502') : 'WorkBuddy2API 未添加账号',
      counts: { checked: 0, skipped: 0, failed: 0, pending: 0 },
      results: [],
    };
  }

  const results = [];
  const labels = new Map();
  let changed = false;
  for (const { source, account } of entries) {
    let displayLabel = `${source.label} · ${accountName(account)}`;
    const labelCount = (labels.get(displayLabel) || 0) + 1;
    labels.set(displayLabel, labelCount);
    if (labelCount > 1) displayLabel += ` #${labelCount}`;
    const resultBase = {
      displayLabel,
      upstream: source.key,
    };
    let checkin = account.checkin && typeof account.checkin === 'object' ? account.checkin : null;
    try {
      const statusRes = await fetchJson(`${base}${source.checkinStatusPath(account.id)}`);
      if (statusRes.ok && statusRes.data && typeof statusRes.data === 'object') {
        checkin = statusRes.data;
      }
    } catch { /* 状态查询失败时退回账号列表里的 checkin */ }

    const status = checkinStatusOf(checkin);
    if (status === 'checked' || status === 'device_checked' || (checkin && checkin.checked === true)) {
      results.push({ ...resultBase, action: 'skipped', status });
      continue;
    }
    if (status !== 'unchecked' && !(checkin && checkin.checked === false)) {
      results.push({ ...resultBase, action: 'skipped', status, message: (checkin && checkin.error) || '' });
      continue;
    }

    let res;
    try {
      res = await fetchJson(`${base}${source.checkinPath(account.id)}`, { 'X-Account-Manager': '1' }, {
        method: 'POST', attempts: 1, timeoutMs: 30000,
      });
    } catch (error) {
      results.push({ ...resultBase, action: 'failed', status, message: errorText(error) });
      continue;
    }
    if (!res.ok || !res.data || typeof res.data !== 'object') {
      results.push({
        ...resultBase, action: 'failed', status,
        message: res.data && (res.data.error || res.data.detail) ? String(res.data.error || res.data.detail) : `HTTP ${res.status}`,
      });
      continue;
    }
    const after = checkinStatusOf(res.data);
    if (res.data.error || after === 'error') {
      results.push({ ...resultBase, action: 'failed', status: after, message: String(res.data.error || '签到失败') });
      continue;
    }
    if (after === 'checked' || after === 'device_checked' || res.data.checked === true) {
      changed = true;
      results.push({ ...resultBase, action: 'checked', status: after });
      continue;
    }
    changed = true;
    results.push({ ...resultBase, action: 'pending', status: after });
  }

  const counts = { checked: 0, skipped: 0, failed: 0, pending: 0 };
  for (const result of results) counts[result.action] += 1;
  if (changed) clearWorkBuddy2ApiCache(base);
  return { ok: counts.failed === 0, counts, results };
}

/** 清掉该网关地址在抓取器内部缓存中的快照（签到后调用）。 */
export function clearWorkBuddy2ApiCache(baseURL) {
  if (!baseURL) {
    CACHE.clear();
    return;
  }
  const prefix = `${gatewayRoot(baseURL)}\u0000`;
  for (const key of CACHE.keys()) {
    if (key.startsWith(prefix)) CACHE.delete(key);
  }
}

async function fetchWorkBuddy2Api(ctx, config = {}, options = {}) {
  const providerId = typeof config.providerId === 'string' && config.providerId
    ? config.providerId
    : 'workbuddy2api';
  const base = gatewayRoot(config.baseURL);
  const cacheKey = `${base}\u0000${providerId}`;
  const hit = CACHE.get(cacheKey);
  if (!options.force && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.snapshot;

  const snapshots = await queryGateway(base, providerId, ctx);
  if (Array.isArray(snapshots) && snapshots.length
    && snapshots.every((snapshot) => snapshot && snapshot.status === STATUS.OK)) {
    CACHE.set(cacheKey, { at: Date.now(), snapshot: snapshots });
  } else {
    CACHE.delete(cacheKey);
  }
  return snapshots;
}

export const workbuddy2api = {
  id: 'workbuddy2api',
  billingType: 'balance',
  envKeys: [],
  fetch: fetchWorkBuddy2Api,
};
