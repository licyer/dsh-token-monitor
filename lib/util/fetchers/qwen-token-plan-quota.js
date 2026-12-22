/**
 * 阿里云百炼 Token Plan 个人版额度抓取器。
 *
 * Token Plan 的套餐 API Key 只能调用模型，不能查额度。个人版用量在控制台网关后，
 * 需要先用阿里云 AccessKey 调 ModelStudio GenerateCLIAccessToken 换临时控制台 token，
 * 再用 token 调控制台网关的 personal usage 接口。OAuth 使用临时 STS；AccessKey 使用 auth/aliyun 账号库。
 */

import crypto from 'node:crypto';

import { STATUS } from '../quota-snapshot.js';
import { errorText, fetchJson } from '../http.js';
import { readStoredCredential } from '../credential-store.js';
import { AliyunOAuthError, getAliyunAccessCredential } from '../oauth/aliyun-oauth.js';

const USAGE_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage';
const MINT_PATH = '/modelstudio/cli/generateAccessToken';
const MINT_ACTION = 'GenerateCLIAccessToken';
const MINT_VERSION = '2026-02-10';
const TOKEN_TTL_MS = 20 * 60 * 1000;
const KEY_REFUSED_RE = /InvalidAccessKeyId|InvalidAccessKeySecret|SignatureDoesNotMatch|IncompleteSignature|Forbidden\.AccessKeyDisabled|InvalidSecurityToken/i;
const PERMISSION_REFUSED_RE = /NoPermission|Forbidden\.RAM|NotAuthorised|NotAuthorized|AccessDenied/i;

const SITES = {
  cn: {
    key: 'cn',
    providerId: 'qwen-token-plan-cn',
    region: 'cn-beijing',
    mintHost: 'modelstudio.cn-beijing.aliyuncs.com',
    gatewayHost: 'bailian-cs.console.aliyun.com',
    action: 'BroadScopeAspnGateway',
  },
  intl: {
    key: 'intl',
    providerId: 'qwen-token-plan',
    region: 'ap-southeast-1',
    mintHost: 'modelstudio.ap-southeast-1.aliyuncs.com',
    gatewayHost: 'bailian-singapore-cs.alibabacloud.com',
    action: 'IntlBroadScopeAspnGateway',
  },
};

const tokenCache = new Map();

class TokenPlanError extends Error {
  constructor(status, message, retry = false) {
    super(message);
    this.status = status;
    this.retry = retry;
  }
}

function nonce() {
  return crypto.randomBytes(16).toString('hex');
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** ACS3-HMAC-SHA256 请求头；host 也参与签名，但实际请求不显式发送 host。 */
export function acs3Headers(options) {
  const method = String(options.method || 'POST').toUpperCase();
  const host = options.host;
  const path = options.path;
  const query = options.query || '';
  const body = options.body === undefined ? Buffer.alloc(0) : Buffer.from(options.body);
  const contentSha = sha256Hex(body);
  const date = (options.now || new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const headers = {
    host,
    'content-type': options.contentType || 'application/json',
    'x-acs-action': options.action,
    'x-acs-version': options.version,
    'x-acs-date': date,
    'x-acs-signature-nonce': options.nonce || nonce(),
    'x-acs-content-sha256': contentSha,
  };
  if (options.securityToken) headers['x-acs-security-token'] = options.securityToken;
  const keys = Object.keys(headers).sort();
  const canonicalHeaders = keys.map((key) => `${key}:${headers[key]}\n`).join('');
  const signedHeaders = keys.join(';');
  const canonical = [method, path, query, canonicalHeaders, signedHeaders, contentSha].join('\n');
  const stringToSign = `ACS3-HMAC-SHA256\n${sha256Hex(canonical)}`;
  const signature = crypto
    .createHmac('sha256', options.accessKeySecret)
    .update(stringToSign)
    .digest('hex');
  return {
    ...headers,
    authorization: `ACS3-HMAC-SHA256 Credential=${options.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`,
  };
}

function storedCredentialFields(providerId) {
  const read = (id) => {
    try {
      const entry = readStoredCredential(id);
      if (!entry || entry.kind !== 'accessKey' || !entry.fields) return null;
      const accessKeyId = typeof entry.fields.accessKeyId === 'string' ? entry.fields.accessKeyId.trim() : '';
      const accessKeySecret = typeof entry.fields.accessKeySecret === 'string' ? entry.fields.accessKeySecret.trim() : '';
      return accessKeyId && accessKeySecret ? { accessKeyId, accessKeySecret } : null;
    } catch {
      return null;
    }
  };
  // Token Plan 与百炼充值余额使用同一个账号级 AccessKey，允许直接复用已配置的那组。
  return read(providerId) || read('aliyun-bailian');
}

async function credentialFields(site) {
  const credential = await getAliyunAccessCredential(site.key);
  if (credential) return credential;
  return storedCredentialFields(site.providerId);
}

async function mintConsoleToken(site, accessKeyId, accessKeySecret, securityToken) {
  const headers = acs3Headers({
    accessKeyId,
    accessKeySecret,
    securityToken,
    host: site.mintHost,
    path: MINT_PATH,
    action: MINT_ACTION,
    version: MINT_VERSION,
  });
  const requestHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key !== 'host') requestHeaders[key] = value;
  }
  let res;
  try {
    res = await fetchJson(`https://${site.mintHost}${MINT_PATH}`, requestHeaders, {
      method: 'POST',
      body: '',
    });
  } catch (error) {
    throw new TokenPlanError(STATUS.REQUEST_FAILED, errorText(error));
  }
  const data = res.data || {};
  const token = typeof data.cliAccessToken === 'string' ? data.cliAccessToken.trim() : '';
  if (res.ok && token) return token;
  const code = String(data.Code || '');
  if (PERMISSION_REFUSED_RE.test(code) || (data.AccessDeniedDetail && data.AccessDeniedDetail.AuthAction)) {
    throw new TokenPlanError(STATUS.UNAUTHORIZED, '凭证被拒绝（HTTP 403）');
  }
  if (KEY_REFUSED_RE.test(code) || res.status === 401 || res.status === 403) {
    throw new TokenPlanError(STATUS.UNAUTHORIZED, '凭证无效');
  }
  if (res.ok && (code || data.Message)) {
    throw new TokenPlanError(STATUS.REQUEST_FAILED, 'HTTP 400');
  }
  throw new TokenPlanError(STATUS.REQUEST_FAILED, `HTTP ${res.status}`);
}

async function getConsoleToken(site, accessKeyId, accessKeySecret, securityToken, force) {
  const key = `${accessKeyId}\u0000${site.region}`;
  const hit = tokenCache.get(key);
  if (!force && hit && Date.now() - hit.at < TOKEN_TTL_MS) return hit.token;
  const token = await mintConsoleToken(site, accessKeyId, accessKeySecret, securityToken);
  tokenCache.set(key, { token, at: Date.now() });
  return token;
}

function readGatewayData(response) {
  const top = response && typeof response === 'object' ? response : {};
  const envelope = top.data && typeof top.data === 'object' ? top.data : top;
  if (envelope.success === false && envelope.errorCode !== undefined) {
    const code = String(envelope.errorCode || '');
    if (code.includes('NotLogined')) {
      throw new TokenPlanError(STATUS.UNAUTHORIZED, '凭证无效', true);
    }
    if (code.includes('NotAuthorised') || code.includes('NotAuthorized') || PERMISSION_REFUSED_RE.test(code)) {
      throw new TokenPlanError(STATUS.UNAUTHORIZED, '凭证被拒绝（HTTP 403）');
    }
    throw new TokenPlanError(STATUS.REQUEST_FAILED, 'HTTP 403');
  }
  let node = envelope.DataV2 || envelope.data;
  for (let i = 0; i < 2; i += 1) {
    if (node && typeof node === 'object' && node.data && typeof node.data === 'object') {
      node = node.data;
    }
  }
  return node;
}

async function fetchUsage(site, accessKeyId, accessKeySecret, securityToken) {
  let token = await getConsoleToken(site, accessKeyId, accessKeySecret, securityToken, false);
  const endpoint = `https://${site.gatewayHost}/cli/api.json`
    + `?action=${site.action}&product=sfm_bailian&api=${encodeURIComponent(USAGE_API)}`;
  const params = JSON.stringify({
    Api: USAGE_API,
    V: '1.0',
    Data: {
      cornerstoneParam: {
        protocol: 'V2',
        console: 'ONE_CONSOLE',
        productCode: 'p_efm',
        switchUserType: 3,
        consoleSite: 'BAILIAN_ALIYUN',
      },
    },
  });
  const form = new URLSearchParams({ params, region: site.region }).toString();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let res;
    try {
      res = await fetchJson(endpoint, {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Bearer ${token}`,
        accept: '*/*',
      }, { method: 'POST', body: form });
    } catch (error) {
      throw new TokenPlanError(STATUS.REQUEST_FAILED, errorText(error));
    }
    if (res.status === 401 || res.status === 403) {
      throw new TokenPlanError(STATUS.UNAUTHORIZED, res.status === 403 ? '凭证被拒绝（HTTP 403）' : '凭证无效');
    }
    if (!res.ok || !res.data) {
      throw new TokenPlanError(STATUS.REQUEST_FAILED, `HTTP ${res.status}`);
    }
    try {
      return readGatewayData(res.data);
    } catch (error) {
      if (error instanceof TokenPlanError && error.retry && attempt === 0) {
        token = await getConsoleToken(site, accessKeyId, accessKeySecret, securityToken, true);
        continue;
      }
      throw error;
    }
  }
  throw new TokenPlanError(STATUS.REQUEST_FAILED, 'HTTP 401');
}

function parseResetAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function readWindows(node) {
  if (!node || typeof node !== 'object') return [];
  const windows = new Map();
  for (const [key, value] of Object.entries(node)) {
    const match = /^per(\d+)(Hour|Day|Week|Month)(Percentage|ResetTime|UsedCredits|TotalCredits)$/.exec(key);
    if (!match) continue;
    const id = `${match[1]}${match[2]}`;
    if (!windows.has(id)) windows.set(id, { count: Number(match[1]), unit: match[2] });
    const win = windows.get(id);
    if (match[3] === 'Percentage') {
      const n = Number(value);
      if (Number.isFinite(n)) win.percentage = n;
    } else if (match[3] === 'ResetTime') {
      win.resetAt = parseResetAt(value);
      } else if (match[3] === 'UsedCredits') {
        const n = Number(value);
        if (Number.isFinite(n)) {
          win.used = n;
          win.hasCredits = true;
        }
      } else if (match[3] === 'TotalCredits') {
        const n = Number(value);
        if (Number.isFinite(n)) {
          win.total = n;
          win.hasCredits = true;
        }
    }
  }
  const periodOf = (win) => {
    if (win.count === 5 && win.unit === 'Hour') return '5h';
    if (win.count === 1 && win.unit === 'Week') return '7d';
    if (win.count === 30 && win.unit === 'Day') return '30d';
    if (win.count === 1 && win.unit === 'Month') return 'month';
    return null;
  };
  const result = [];
  for (const win of windows.values()) {
    const period = periodOf(win);
    if (!period || typeof win.percentage !== 'number') continue;
    let usedPct = win.percentage <= 1 ? win.percentage * 100 : win.percentage;
    usedPct = round2(Math.max(0, Math.min(100, usedPct)));
    const item = { period, usedPct };
    if (typeof win.resetAt === 'number') item.resetAt = win.resetAt;
      if (win.hasCredits) {
        if (typeof win.used === 'number') item.used = round2(win.used);
        if (typeof win.total === 'number') item.total = round2(win.total);
        if (typeof win.used === 'number' && typeof win.total === 'number') {
          item.remaining = round2(Math.max(0, win.total - win.used));
        }
        item.unit = 'Credits';
      }
    result.push(item);
  }
  const order = { '5h': 0, '7d': 1, '30d': 2, month: 3 };
  result.sort((a, b) => order[a.period] - order[b.period]);
  return result;
}

function createTokenPlanFetcher(site) {
  return {
    id: site.providerId,
    billingType: 'quota',
    envKeys: [],
      fetch: async (ctx, config = {}) => {
        const providerId = typeof config.providerId === 'string' && config.providerId
          ? config.providerId
          : site.providerId;
        const base = { providerId, billingProviderId: site.providerId, billingType: 'quota' };
      let fields;
      try {
        fields = await credentialFields(site);
      } catch (error) {
        if (error instanceof AliyunOAuthError) {
          const status = error.code === 'reauth' ? STATUS.UNAUTHORIZED : STATUS.REQUEST_FAILED;
          return { ...base, status, message: error.message };
        }
        return { ...base, status: STATUS.REQUEST_FAILED, message: '读取登录凭证失败' };
      }
      if (!fields) return { ...base, status: STATUS.NO_CREDENTIAL };
      try {
        const data = await fetchUsage(site, fields.accessKeyId, fields.accessKeySecret, fields.securityToken);
        const timeWindows = readWindows(data);
        if (!timeWindows.length) {
          return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
        }
        return { ...base, status: STATUS.OK, quota: { timeWindows } };
      } catch (error) {
        if (error instanceof TokenPlanError) {
          return { ...base, status: error.status, message: error.message };
        }
        ctx.logger?.warn?.(`token-monitor: Token Plan 额度查询异常：${errorText(error)}`);
        return { ...base, status: STATUS.REQUEST_FAILED, message: errorText(error) };
      }
    },
  };
}

export const qwenTokenPlanCn = createTokenPlanFetcher(SITES.cn);
export const qwenTokenPlan = createTokenPlanFetcher(SITES.intl);
export { readWindows };
