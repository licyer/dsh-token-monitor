/**
 * 登录授权账号库：一个账号一个文件，不放 config，不返回 token。
 *
 * 路径：$DSH_HOME/storages/token-monitor/auth/<authProvider>/<accountId>.json
 */
import fs from 'node:fs';
import path from 'node:path';

import { dshHomeDir } from './credential-store.js';

export const AUTH_DIR_NAME = 'auth';
export const AUTH_SCHEMA_VERSION = 1;

const SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/;

export function authRootDir(dshHome = dshHomeDir()) {
  return path.join(dshHome, 'storages', 'token-monitor', AUTH_DIR_NAME);
}

export function authAccountDir(authProvider, dshHome = dshHomeDir()) {
  if (!SEGMENT_RE.test(String(authProvider || ''))) throw new Error('authProvider 无效');
  return path.join(authRootDir(dshHome), authProvider);
}

function safeAccountId(accountId) {
  return typeof accountId === 'string' && SEGMENT_RE.test(accountId);
}

function accountPath(authProvider, accountId, dshHome) {
  if (!safeAccountId(accountId)) throw new Error('accountId 无效');
  return path.join(authAccountDir(authProvider, dshHome), `${accountId}.json`);
}

function writeAccountFile(filePath, account) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try { fs.chmodSync(path.dirname(filePath), 0o700); } catch { /* Windows 下无此权限位，忽略 */ }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(account, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* 同上 */ }
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch { /* 同上 */ }
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清理失败不覆盖原始错误 */ }
    throw error;
  }
}

function normalizeAccount(raw, authProvider) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!safeAccountId(raw.accountId)) return null;
  if (raw.authProvider !== undefined && raw.authProvider !== authProvider) return null;
  const account = { ...raw, authProvider };
  if (!Number.isFinite(account.createdAt)) account.createdAt = account.updatedAt;
  if (!Number.isFinite(account.updatedAt)) account.updatedAt = Date.now();
  return account;
}

export function readAuthAccount(authProvider, accountId, dshHome = dshHomeDir()) {
  const filePath = accountPath(authProvider, accountId, dshHome);
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('授权文件格式错误');
  }
  const account = normalizeAccount(raw, authProvider);
  if (!account || account.accountId !== accountId) throw new Error('授权文件格式错误');
  return account;
}

export function listAuthAccounts(authProvider, dshHome = dshHomeDir()) {
  const dir = authAccountDir(authProvider, dshHome);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const accounts = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const accountId = name.slice(0, -5);
    if (!safeAccountId(accountId)) continue;
    try {
      const account = readAuthAccount(authProvider, accountId, dshHome);
      if (account) accounts.push(account);
    } catch {
      // 损坏的条目不影响其它账号；明确删除/重新登录时再处理它。
    }
  }
  accounts.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return accounts;
}

export function saveAuthAccount(account, dshHome = dshHomeDir()) {
  if (!account || typeof account !== 'object' || Array.isArray(account)) throw new Error('授权账号无效');
  const authProvider = String(account.authProvider || '');
  if (!SEGMENT_RE.test(authProvider)) throw new Error('authProvider 无效');
  if (!safeAccountId(account.accountId)) throw new Error('accountId 无效');
  const now = Date.now();
  let previous = null;
  try { previous = readAuthAccount(authProvider, account.accountId, dshHome); } catch { /* 覆盖损坏文件由新登录恢复 */ }
  const next = {
    ...account,
    authProvider,
    schemaVersion: AUTH_SCHEMA_VERSION,
    accountId: account.accountId,
    createdAt: Number.isFinite(account.createdAt)
      ? account.createdAt
      : (previous && previous.createdAt) || now,
    updatedAt: Number.isFinite(account.updatedAt) ? account.updatedAt : now,
  };
  writeAccountFile(accountPath(authProvider, account.accountId, dshHome), next);
  return next;
}

export function deleteAuthAccount(authProvider, accountId, dshHome = dshHomeDir()) {
  const filePath = accountPath(authProvider, accountId, dshHome);
  try {
    fs.rmSync(filePath, { force: true });
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
}

/** 返回给前端的账号摘要：绝不包含 token / secret / securityToken。 */
export function summarizeAuthAccount(account) {
  return {
    authProvider: account.authProvider,
    accountId: account.accountId,
    site: account.site || null,
    displayName: typeof account.displayName === 'string' ? account.displayName : '',
    status: typeof account.status === 'string' ? account.status : 'active',
    updatedAt: account.updatedAt || null,
    oauthExpiresAt: account.oauth && Number.isFinite(account.oauth.expiresAt) ? account.oauth.expiresAt : null,
  };
}
