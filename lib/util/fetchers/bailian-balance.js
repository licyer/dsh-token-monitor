/**
 * 阿里云百炼（按量计费）余额抓取器。
 *
 * 百炼 API Key 只能调用模型，不能查询余额；这里使用阿里云 BSS OpenAPI 的
 * QueryAccountBalance（AccessKey RPC 签名）查询整个阿里云账号的可用额度。
 * 凭证从插件统一的 auth/aliyun 账号库读取（兼容存量 credentials.json 迁移；不读环境变量、不读 DSH 凭证）。
 */

import crypto from 'node:crypto';

import { STATUS } from '../quota-snapshot.js';
import { money } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';
import { readStoredCredential } from '../credential-store.js';
import { AliyunOAuthError, getAliyunAccessCredential } from '../oauth/aliyun-oauth.js';

const QUERY_ACCOUNT_BALANCE_ENDPOINT = 'https://business.aliyuncs.com/';

/** RFC 3986 编码：阿里云 RPC 签名要求空格为 %20、* ! ' ( ) 也必须转义。 */
export function encodeRpcParam(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * 生成 QueryAccountBalance 的 GET URL。
 * 导出供单测固定 nonce/timestamp 后校验签名格式。
 */
export function buildQueryAccountBalanceUrl(options = {}) {
  const accessKeyId = String(options.accessKeyId || '').trim();
  const accessKeySecret = String(options.accessKeySecret || '').trim();
  if (!accessKeyId || !accessKeySecret) throw new Error('缺少阿里云 AccessKey');
  const timestamp = options.timestamp || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const nonce = options.nonce || crypto.randomUUID();
  const params = {
    AccessKeyId: accessKeyId,
    Action: 'QueryAccountBalance',
    Format: 'JSON',
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: nonce,
    SignatureVersion: '1.0',
    Timestamp: timestamp,
    Version: '2017-12-14',
  };
  if (options.securityToken) params.SecurityToken = String(options.securityToken);
  const canonical = Object.keys(params)
    .sort()
    .map((key) => `${encodeRpcParam(key)}=${encodeRpcParam(params[key])}`)
    .join('&');
  const stringToSign = `GET&${encodeRpcParam('/')}&${encodeRpcParam(canonical)}`;
  const signature = crypto
    .createHmac('sha1', `${accessKeySecret}&`)
    .update(stringToSign)
    .digest('base64');
  return `${QUERY_ACCOUNT_BALANCE_ENDPOINT}?${canonical}&Signature=${encodeRpcParam(signature)}`;
}

function unauthorizedMessage(code) {
  return /NoPermission|NotAuthorized|Forbidden|AccessDenied/i.test(code)
    ? '凭证被拒绝（HTTP 403）'
    : '凭证无效';
}

function authErrorCode(payload) {
  const code = String(payload && payload.Code || '');
  return /InvalidAccessKeyId|SignatureDoesNotMatch|NoPermission|NotAuthorized|Forbidden|AccessDenied/i.test(code)
    ? code
    : '';
}

async function fetchBailian(ctx) {
  const base = { providerId: 'aliyun-bailian', billingType: 'balance' };
  let oauth = null;
  try {
    oauth = await getAliyunAccessCredential('cn');
  } catch (error) {
    if (error instanceof AliyunOAuthError) {
      const status = error.code === 'reauth' ? STATUS.UNAUTHORIZED : STATUS.REQUEST_FAILED;
      return { ...base, status, message: error.message };
    }
    return { ...base, status: STATUS.REQUEST_FAILED, message: '读取登录凭证失败' };
  }
  let fields = oauth;
  if (!fields) {
    let credential;
    try {
      credential = readStoredCredential('aliyun-bailian');
    } catch (error) {
      ctx.logger?.warn?.(`token-monitor: 读取百炼凭证失败：${errorText(error)}`);
    }
    fields = credential && credential.kind === 'accessKey' ? credential.fields : null;
  }
  const accessKeyId = fields && typeof fields.accessKeyId === 'string' ? fields.accessKeyId.trim() : '';
  const accessKeySecret = fields && typeof fields.accessKeySecret === 'string' ? fields.accessKeySecret.trim() : '';
  if (!accessKeyId || !accessKeySecret) {
    return { ...base, status: STATUS.NO_CREDENTIAL };
  }

  let res;
  try {
    const url = buildQueryAccountBalanceUrl({
      accessKeyId,
      accessKeySecret,
      securityToken: fields && fields.securityToken,
    });
    res = await fetchJson(url, { accept: 'application/json' }, { redactQuery: true });
  } catch (error) {
    return { ...base, status: STATUS.REQUEST_FAILED, message: errorText(error) };
  }

  const payload = res.data;
  // AccessKey 被删除/禁用时，阿里云可能返回 HTTP 404 + InvalidAccessKeyId.NotFound；
  // 先按错误码识别鉴权失败，不能把这种响应当成普通 HTTP 404。
  const payloadAuthCode = authErrorCode(payload);
  if (payloadAuthCode) {
    return { ...base, status: STATUS.UNAUTHORIZED, message: unauthorizedMessage(payloadAuthCode) };
  }
  if (res.status === 401) {
    return { ...base, status: STATUS.UNAUTHORIZED, message: '凭证无效' };
  }
  if (res.status === 403) {
    return { ...base, status: STATUS.UNAUTHORIZED, message: '凭证被拒绝（HTTP 403）' };
  }
  if (!res.ok || !payload) {
    return { ...base, status: STATUS.REQUEST_FAILED, message: `HTTP ${res.status}` };
  }
  if (payload.Success !== true) {
    const code = String(payload.Code || '');
    if (authErrorCode(payload)) {
      return { ...base, status: STATUS.UNAUTHORIZED, message: unauthorizedMessage(code) };
    }
    return { ...base, status: STATUS.REQUEST_FAILED, message: `HTTP ${res.status === 200 ? 400 : res.status}` };
  }

  const data = payload.Data;
  if (!data || data.AvailableAmount === undefined || data.AvailableAmount === null) {
    return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
  }
  const amount = Number(data.AvailableAmount);
  if (!Number.isFinite(amount)) {
    return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
  }
  const currency = typeof data.Currency === 'string' && data.Currency.trim()
    ? data.Currency.trim()
    : 'CNY';
  return {
    ...base,
    status: STATUS.OK,
    balance: { amount: money(amount), currency },
  };
}

export const aliyunBailian = {
  id: 'aliyun-bailian',
  billingType: 'balance',
  envKeys: [],
  fetch: fetchBailian,
};
