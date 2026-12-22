/**
 * 阿里云 OAuth 登录（浏览器授权码 + PKCE）与临时 STS 换取。
 *
 * 使用百炼官方 CLI 已内置的公开 OAuth 应用；不依赖本机安装 bl CLI。
 * 授权码回调只监听 127.0.0.1 的随机端口；token 只保存在插件账号库，不返回前端。
 */
import crypto from 'node:crypto';
import http from 'node:http';

import {
  deleteAuthAccount,
  listAuthAccounts,
  readAuthAccount,
  saveAuthAccount,
  summarizeAuthAccount,
} from '../auth-vault.js';
import {
  deleteStoredCredential, readStoredCredential, removeCredentialFileIfEmpty,
} from '../credential-store.js';

const CALLBACK_PATH = '/oauth/callback';
const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const EXPIRY_SKEW_MS = 60 * 1000;
const CLI_VERSION = '2.25.0';

const SITES = {
  cn: {
    key: 'cn',
    clientId: '4001958595402383681',
    authorizationUrl: 'https://signin.aliyun.com/oauth2/v1/auth',
    oauthBaseUrl: 'https://oauth.aliyun.com',
  },
  intl: {
    key: 'intl',
    clientId: '4102369295402391842',
    authorizationUrl: 'https://signin.alibabacloud.com/oauth2/v1/auth',
    oauthBaseUrl: 'https://oauth.alibabacloud.com',
  },
};

const SCOPE = 'openid /internal/bailian/cli';
const CN_PROVIDERS = new Set(['qwen-token-plan-cn', 'qwen-token-plan-individual-cn', 'aliyun-bailian']);
const INTL_PROVIDERS = new Set(['qwen-token-plan', 'qwen-token-plan-individual']);

export class AliyunOAuthError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'AliyunOAuthError';
    this.code = code;
  }
}

export function aliyunOAuthSiteForProvider(providerId) {
  if (CN_PROVIDERS.has(providerId)) return 'cn';
  if (INTL_PROVIDERS.has(providerId)) return 'intl';
  return null;
}

export function aliyunOAuthEnabledForProvider(providerId) {
  return aliyunOAuthSiteForProvider(providerId) !== null;
}

export function aliyunOAuthClientId(siteKey) {
  const site = SITES[siteKey];
  if (!site) throw new Error('不支持的阿里云区域');
  return site.clientId;
}

export const ALIYUN_OAUTH_SITE_KEYS = Object.freeze(['cn', 'intl']);

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

function oauthIdentityHeaders(site) {
  return {
    'x-dashscope-source-config': JSON.stringify({
      channel: 'bailian-cli',
      tags: { t1: 'public', t2: site.key === 'cn' ? 'bl' : 'bailian', t3: CLI_VERSION },
    }),
    'x-dashscope-openapisource': 'BailianCLI',
    'x-dashscope-service': 'bailian-cli',
  };
}

function htmlPage(title, message) {
  const escape = (text) => String(text).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escape(title)}</title>`
    + `<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:48px;color:#1f2937}`
    + `h1{font-size:20px}p{font-size:14px;line-height:1.6}</style></head><body>`
    + `<h1>${escape(title)}</h1><p>${escape(message)}</p></body></html>`;
}

function sendHtml(res, status, title, message) {
  const body = htmlPage(title, message);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function createPkce() {
  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { state, verifier, challenge };
}

function buildAuthorizationUrl(site, redirectUri, pkce) {
  const url = new URL(site.authorizationUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', site.clientId);
  url.searchParams.set('scope', SCOPE);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', pkce.state);
  url.searchParams.set('code_challenge', pkce.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

async function oauthPost(site, path, options = {}) {
  const headers = {
    accept: 'application/json',
    ...oauthIdentityHeaders(site),
    ...(options.headers || {}),
  };
  let res;
  try {
    res = await fetch(`${site.oauthBaseUrl}${path}`, {
      method: 'POST',
      headers,
      body: options.body,
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs || 20000),
    });
  } catch (error) {
    throw new AliyunOAuthError('network', '登录服务暂时不可用，请稍后重试');
  }
  let data = null;
  const text = await res.text();
  try { data = JSON.parse(text); } catch { /* 非 JSON 响应按失败处理 */ }
  if (!res.ok || !data || typeof data !== 'object' || Array.isArray(data) || data.error || data.Success === false) {
    const error = new AliyunOAuthError('oauth_failed', '登录服务返回错误');
    error.httpStatus = res.status;
    error.apiCode = data && (data.error || data.Code || '');
    throw error;
  }
  return data;
}

function normalizeToken(data, fallbackRefreshToken) {
  const accessToken = typeof data.access_token === 'string' ? data.access_token.trim() : '';
  const expiresIn = Number(data.expires_in);
  if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new AliyunOAuthError('oauth_failed', '登录授权返回缺少有效令牌');
  }
  if (data.token_type !== undefined && data.token_type !== 'Bearer') {
    throw new AliyunOAuthError('oauth_failed', '登录授权令牌类型异常');
  }
  const refreshToken = typeof data.refresh_token === 'string' && data.refresh_token.trim()
    ? data.refresh_token.trim()
    : fallbackRefreshToken;
  if (!refreshToken) throw new AliyunOAuthError('oauth_failed', '登录授权返回缺少刷新令牌');
  return {
    accessToken,
    refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

function decodeIdToken(data) {
  if (!data || typeof data.id_token !== 'string') return null;
  try {
    const part = data.id_token.split('.')[1];
    if (!part) return null;
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

function identityFromToken(data) {
  const payload = decodeIdToken(data);
  let subject = '';
  if (payload) {
    for (const key of ['sub', 'uid', 'user_id', 'userId', 'preferred_username']) {
      if (typeof payload[key] === 'string' && payload[key].trim()) {
        subject = payload[key].trim();
        break;
      }
    }
  }
  return {
    subject,
    displayName: payload && typeof payload.name === 'string'
      ? payload.name
      : (payload && typeof payload.preferred_username === 'string' ? payload.preferred_username : ''),
  };
}

function accountIdentity(siteKey, data) {
  const identity = identityFromToken(data);
  return {
    accountId: `${siteKey}-oauth`,
    displayName: identity.displayName || (siteKey === 'cn' ? '阿里云百炼' : 'Alibaba Cloud Bailian'),
  };
}

function parseExpiration(value) {
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function exchangeSts(site, accessToken) {
  const data = await oauthPost(site, '/v1/exchange', {
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
  });
  const hasUpper = Object.prototype.hasOwnProperty.call(data, 'AccessKeyId');
  const accessKeyId = String((hasUpper ? data.AccessKeyId : data.accessKeyId) || '').trim();
  const accessKeySecret = String((hasUpper ? data.AccessKeySecret : data.accessKeySecret) || '').trim();
  const securityToken = String((hasUpper ? data.SecurityToken : data.securityToken) || '').trim();
  const expiresAt = parseExpiration(hasUpper ? data.Expiration : data.expiration);
  if (!accessKeyId || !accessKeySecret || !securityToken || expiresAt <= Date.now()) {
    throw new AliyunOAuthError('oauth_failed', '登录授权换取临时凭证失败');
  }
  return { accessKeyId, accessKeySecret, securityToken, expiresAt };
}

async function exchangeCode(site, code, redirectUri, verifier) {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: site.clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  const data = await oauthPost(site, '/v1/token', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  return { data, token: normalizeToken(data) };
}

async function refreshTokenRequest(site, refreshToken) {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: site.clientId,
    refresh_token: refreshToken,
  });
  const data = await oauthPost(site, '/v1/token', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  return normalizeToken(data, refreshToken);
}

const flows = new Map();
const flowsByState = new Map();
const accountRefreshes = new Map();
const accountEnsures = new Map();

function cleanupFlow(flow) {
  if (!flow) return;
  if (flow.timer) clearTimeout(flow.timer);
  flow.timer = null;
  flows.delete(flow.id);
  flowsByState.delete(flow.state);
  try { flow.server.close(); } catch { /* 已关闭 */ }
  flow.server = null;
}

function finishFlow(flow, status, error, account) {
  if (!flow || flow.status === 'done' || flow.status === 'error' || flow.status === 'expired') return;
  flow.status = status;
  flow.error = error || null;
  flow.account = account || null;
  if (flow.timer) clearTimeout(flow.timer);
  flow.timer = null;
  if (flow.server) {
    try { flow.server.close(); } catch { /* 已关闭 */ }
    flow.server = null;
  }
}

async function completeFlow(flow, code) {
  const site = SITES[flow.site];
  try {
    const { data, token } = await exchangeCode(site, code, flow.redirectUri, flow.verifier);
    const sts = await exchangeSts(site, token.accessToken);
    if (flow.status !== 'exchanging') return;
    const identity = accountIdentity(flow.site, data);
    const saved = saveAuthAccount({
      authProvider: 'aliyun',
      accountId: identity.accountId,
      method: 'oauth',
      site: flow.site,
      displayName: identity.displayName,
      status: 'active',
      oauth: token,
      sts,
      updatedAt: Date.now(),
    });
    clearAliyunAccessKeyAccounts(flow.site);
    // 同一区域的 AccessKey / OAuth 是二选一：OAuth 登录成功后清掉该区域旧的 AccessKey。
    for (const providerId of (flow.site === 'cn' ? CN_PROVIDERS : INTL_PROVIDERS)) {
      try { deleteStoredCredential(providerId); } catch { /* 清理旧凭证失败不阻止 OAuth 登录成功 */ }
    }
    finishFlow(flow, 'done', null, summarizeAuthAccount(saved));
  } catch (error) {
    finishFlow(flow, 'error', error && error.code === 'oauth_failed' ? 'failed' : 'failed', null);
  }
}

export async function startAliyunOAuth(siteKey) {
  const site = SITES[siteKey];
  if (!site) throw new AliyunOAuthError('invalid_site', '不支持的阿里云区域');
  const pkce = createPkce();
  let flow = null;
  const server = http.createServer((req, res) => {
    if (!flow) {
      sendHtml(res, 404, '授权链接已失效', '请回到 DeepSeek Harness 重新发起登录。');
      return;
    }
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendHtml(res, 400, '授权回调无效', '请回到 DeepSeek Harness 重新发起登录。');
      return;
    }
    if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH) {
      sendHtml(res, 404, '未找到页面', '请回到 DeepSeek Harness 完成授权。');
      return;
    }
    const state = url.searchParams.get('state');
    if (!state || state !== flow.state) {
      sendHtml(res, 400, '授权状态无效', '请回到 DeepSeek Harness 重新发起登录。');
      return;
    }
    if (url.searchParams.has('error')) {
      const denied = url.searchParams.get('error') === 'access_denied';
      finishFlow(flow, 'error', denied ? 'denied' : 'failed', null);
      sendHtml(res, 400, denied ? '已取消授权' : '授权失败', '请回到 DeepSeek Harness 查看登录状态。');
      return;
    }
    const code = url.searchParams.get('code');
    if (!code) {
      finishFlow(flow, 'error', 'failed', null);
      sendHtml(res, 400, '授权回调缺少授权码', '请回到 DeepSeek Harness 重新发起登录。');
      return;
    }
    if (flow.status !== 'pending') {
      sendHtml(res, 400, '授权回调已处理', '请回到 DeepSeek Harness。');
      return;
    }
    flow.status = 'exchanging';
    sendHtml(res, 200, '授权完成', '可以关闭此页面，返回 DeepSeek Harness。');
    if (flow.timer) clearTimeout(flow.timer);
    flow.timer = null;
    try { flow.server.close(); } catch { /* 已关闭 */ }
    flow.server = null;
    void completeFlow(flow, code);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref?.();
  const address = server.address();
  flow = {
    id: crypto.randomUUID(),
    site: siteKey,
    state: pkce.state,
    verifier: pkce.verifier,
    redirectUri: `http://127.0.0.1:${address.port}${CALLBACK_PATH}`,
    server,
    status: 'pending',
    error: null,
    account: null,
    createdAt: Date.now(),
    timer: null,
  };
  flow.timer = setTimeout(() => {
    if (flow.status === 'pending' || flow.status === 'exchanging') {
      finishFlow(flow, 'expired', 'expired', null);
    }
  }, LOGIN_TIMEOUT_MS);
  flow.timer.unref?.();
  flows.set(flow.id, flow);
  flowsByState.set(flow.state, flow);
  return {
    flowId: flow.id,
    authUrl: buildAuthorizationUrl(site, flow.redirectUri, pkce),
    expiresIn: Math.floor(LOGIN_TIMEOUT_MS / 1000),
  };
}

export function pollAliyunOAuth(flowId) {
  const flow = flows.get(flowId);
  if (!flow) return { status: 'expired' };
  if (flow.status === 'pending' || flow.status === 'exchanging') return { status: 'pending' };
  if (flow.status === 'done') {
    const account = flow.account;
    cleanupFlow(flow);
    return { status: 'done', account };
  }
  if (flow.status === 'expired') {
    cleanupFlow(flow);
    return { status: 'expired' };
  }
  const error = flow.error || 'failed';
  cleanupFlow(flow);
  return { status: 'error', error };
}

export function cancelAliyunOAuth(flowId) {
  const flow = flows.get(flowId);
  if (!flow) return false;
  finishFlow(flow, 'expired', 'cancelled', null);
  cleanupFlow(flow);
  return true;
}

export function disposeAliyunOAuth() {
  for (const flow of Array.from(flows.values())) {
    if (flow.timer) clearTimeout(flow.timer);
    flow.timer = null;
    try { flow.server.close(); } catch { /* 已关闭 */ }
    flow.server = null;
  }
  flows.clear();
  flowsByState.clear();
  accountRefreshes.clear();
  accountEnsures.clear();
}

function markReauth(account) {
  try {
    saveAuthAccount({ ...account, status: 'reauth', updatedAt: Date.now() });
  } catch { /* 标记失败不覆盖原始错误 */ }
}

async function refreshAccount(site, account) {
  const key = `${site.key}:${account.accountId}`;
  if (accountRefreshes.has(key)) return accountRefreshes.get(key);
  const task = (async () => {
    let current = account;
    try { current = readAuthAccount('aliyun', account.accountId) || account; } catch { /* 使用调用方传入的副本 */ }
    if (!current.oauth || !current.oauth.refreshToken) {
      markReauth(current);
      throw new AliyunOAuthError('reauth', '登录已失效，请重新登录');
    }
    try {
      const oauth = await refreshTokenRequest(site, current.oauth.refreshToken);
      return saveAuthAccount({
        ...current,
        oauth,
        status: 'active',
        updatedAt: Date.now(),
      });
    } catch (error) {
      if (error && (error.httpStatus === 400 || error.httpStatus === 401 || error.httpStatus === 403)) {
        markReauth(current);
        throw new AliyunOAuthError('reauth', '登录已失效，请重新登录');
      }
      throw new AliyunOAuthError('refresh_failed', '登录状态刷新失败，请稍后重试');
    }
  })();
  accountRefreshes.set(key, task);
  try {
    return await task;
  } finally {
    accountRefreshes.delete(key);
  }
}

async function ensureAccountCredentials(site, account) {
  let current = account;
  const now = Date.now();
  if (!current.oauth || !current.oauth.accessToken
    || !Number.isFinite(current.oauth.expiresAt) || current.oauth.expiresAt - now < EXPIRY_SKEW_MS) {
    current = await refreshAccount(site, current);
  }
  if (!current.sts || !current.sts.accessKeyId || !current.sts.accessKeySecret || !current.sts.securityToken
    || !Number.isFinite(current.sts.expiresAt) || current.sts.expiresAt - now < EXPIRY_SKEW_MS) {
    try {
      const sts = await exchangeSts(site, current.oauth.accessToken);
      current = saveAuthAccount({ ...current, sts, updatedAt: Date.now() });
    } catch (error) {
      if (error && error.httpStatus === 401) {
        current = await refreshAccount(site, current);
        try {
          const sts = await exchangeSts(site, current.oauth.accessToken);
          current = saveAuthAccount({ ...current, sts, updatedAt: Date.now() });
        } catch {
          throw new AliyunOAuthError('exchange_failed', '登录授权换取临时凭证失败，请重新登录');
        }
      } else {
        throw new AliyunOAuthError('exchange_failed', '登录授权换取临时凭证失败，请稍后重试');
      }
    }
  }
  return {
    accessKeyId: current.sts.accessKeyId,
    accessKeySecret: current.sts.accessKeySecret,
    securityToken: current.sts.securityToken,
  };
}

/**
 * 返回某个区域可用的 OAuth 临时凭证（STS）。没有 OAuth 账号时返回 null，让调用方回退 AccessKey。
 * OAuth 账号存在但失效/刷新失败时抛 AliyunOAuthError，由调用方显示对应提示。
 */
export async function getAliyunOAuthCredential(siteKey) {
  const site = SITES[siteKey];
  if (!site) return null;
  const accounts = listAuthAccounts('aliyun').filter((account) => (
    account.site === siteKey && account.method !== 'accessKey'
  ));
  if (!accounts.length) return null;
  const active = accounts.find((account) => account.status === 'active');
  if (!active) throw new AliyunOAuthError('reauth', '登录已失效，请重新登录');
  const key = `${siteKey}:${active.accountId}`;
  if (accountEnsures.has(key)) return accountEnsures.get(key);
  const task = ensureAccountCredentials(site, active);
  accountEnsures.set(key, task);
  try {
    return await task;
  } finally {
    accountEnsures.delete(key);
  }
}

function accessKeyAccountId(siteKey) {
  return `${siteKey}-access-key`;
}

/** 某区域当前的 AccessKey 凭证；没有时返回 null。 */
export function getAliyunAccessKeyCredential(siteKey) {
  if (!SITES[siteKey]) return null;
  const accounts = listAuthAccounts('aliyun').filter((account) => (
    account.site === siteKey && account.method === 'accessKey' && account.status === 'active'
  ));
  if (!accounts.length) return null;
  const fields = accounts[0].accessKey || {};
  const accessKeyId = typeof fields.accessKeyId === 'string' ? fields.accessKeyId.trim() : '';
  const accessKeySecret = typeof fields.accessKeySecret === 'string' ? fields.accessKeySecret.trim() : '';
  if (!accessKeyId || !accessKeySecret) return null;
  return {
    accessKeyId,
    accessKeySecret,
    ...(typeof fields.securityToken === 'string' && fields.securityToken ? { securityToken: fields.securityToken } : {}),
  };
}

/** 保存 AccessKey 到统一账号库；同一区域只保留一个 AccessKey 账号。 */
export function saveAliyunAccessKey(siteKey, fields, updatedAt = Date.now()) {
  if (!SITES[siteKey]) throw new Error('不支持的阿里云区域');
  const accessKeyId = fields && typeof fields.accessKeyId === 'string' ? fields.accessKeyId.trim() : '';
  const accessKeySecret = fields && typeof fields.accessKeySecret === 'string' ? fields.accessKeySecret.trim() : '';
  if (!accessKeyId || !accessKeySecret) throw new Error('缺少 AccessKey');
  const accountId = accessKeyAccountId(siteKey);
  let previous = null;
  try { previous = readAuthAccount('aliyun', accountId); } catch { /* 覆盖损坏文件 */ }
  const saved = saveAuthAccount({
    authProvider: 'aliyun',
    accountId,
    method: 'accessKey',
    site: siteKey,
    displayName: 'AccessKey',
    status: 'active',
    accessKey: { accessKeyId, accessKeySecret },
    createdAt: previous && previous.createdAt ? previous.createdAt : updatedAt,
    updatedAt,
  });
  for (const account of listAuthAccounts('aliyun')) {
    if (account.site === siteKey && account.method === 'accessKey' && account.accountId !== accountId) {
      deleteAuthAccount('aliyun', account.accountId);
    }
  }
  return saved;
}

/** 删除某区域旧 AccessKey 账号（用户改走 OAuth 时）。 */
export function clearAliyunAccessKeyAccounts(siteKey) {
  for (const account of listAuthAccounts('aliyun')) {
    if ((!siteKey || account.site === siteKey) && account.method === 'accessKey') {
      deleteAuthAccount('aliyun', account.accountId);
    }
  }
}

/** 用户改回 AccessKey 时，删除该区域已有的 OAuth 账号，保持二选一。 */
export function clearAliyunOAuthAccounts(siteKey) {
  for (const account of listAuthAccounts('aliyun')) {
    if ((!siteKey || account.site === siteKey) && account.method !== 'accessKey') {
      deleteAuthAccount('aliyun', account.accountId);
    }
  }
}

/**
 * 插件升级兼容：把旧 credentials.json 里阿里云的 AccessKey 迁到 auth/aliyun/，
 * 迁移成功的旧条目才删除；失败则保留旧条目，下次仍可重试。
 */
export function migrateLegacyAliyunCredentials() {
  let migrated = 0;
  for (const [siteKey, providerIds] of [['cn', CN_PROVIDERS], ['intl', INTL_PROVIDERS]]) {
    const legacy = [];
    for (const providerId of providerIds) {
      let entry;
      try { entry = readStoredCredential(providerId); } catch { continue; }
      if (!entry || entry.kind !== 'accessKey' || !entry.fields) continue;
      const accessKeyId = typeof entry.fields.accessKeyId === 'string' ? entry.fields.accessKeyId.trim() : '';
      const accessKeySecret = typeof entry.fields.accessKeySecret === 'string' ? entry.fields.accessKeySecret.trim() : '';
      if (!accessKeyId || !accessKeySecret) continue;
      legacy.push({
        providerId,
        fields: { accessKeyId, accessKeySecret },
        at: Date.parse(entry.updatedAt) || 0,
      });
    }
    legacy.sort((left, right) => left.at - right.at);
    for (const item of legacy) {
      try {
        saveAliyunAccessKey(siteKey, item.fields, item.at || Date.now());
        deleteStoredCredential(item.providerId);
        migrated += 1;
      } catch { /* 保留旧条目，下次启动或读取时再迁移 */ }
    }
  }
  if (migrated) {
    try { removeCredentialFileIfEmpty(); } catch { /* 清理旧空文件失败不影响迁移 */ }
  }
  return migrated;
}

/**
 * 阿里云统一取凭证入口：OAuth 账号存在时用临时 STS，否则用迁移后的 AccessKey。
 * OAuth 账号存在但失效/刷新失败时抛 AliyunOAuthError。
 */
export async function getAliyunAccessCredential(siteKey) {
  migrateLegacyAliyunCredentials();
  const oauth = await getAliyunOAuthCredential(siteKey);
  if (oauth) return oauth;
  return getAliyunAccessKeyCredential(siteKey);
}

/** 给 /credentials 路由的账号状态摘要：只返回是否已配置、类型和更新时间。 */
export function describeAliyunCredential(siteKey) {
  if (!SITES[siteKey]) return { configured: false, kind: null, updatedAt: null };
  const accounts = listAuthAccounts('aliyun').filter((account) => account.site === siteKey);
  const oauth = accounts.find((account) => account.method !== 'accessKey' && account.status === 'active');
  if (oauth) return { configured: true, kind: 'oauth', updatedAt: oauth.updatedAt || null };
  const accessKey = accounts.find((account) => account.method === 'accessKey' && account.status === 'active');
  if (accessKey) return { configured: true, kind: 'accessKey', updatedAt: accessKey.updatedAt || null };
  return { configured: false, kind: null, updatedAt: null };
}
