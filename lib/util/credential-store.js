/**
 * 插件自建凭证存储（$DSH_HOME/storages/token-monitor/credentials.json）。
 *
 * 与 config.json 分开：config.json 会下发给前端，凭证绝不能进入响应。
 * 结构预留 entries 数组，第一版每个提供方只使用一条 id=default 的记录。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

export function credentialFilePath(dshHome = dshHomeDir()) {
  return path.join(dshHome, 'storages', 'token-monitor', 'credentials.json');
}

function emptyDoc() {
  return { version: 1, providers: {} };
}

function readDoc(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyDoc();
    throw error;
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('凭证文件格式错误');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('凭证文件格式错误');
  }
  if (!raw.providers || typeof raw.providers !== 'object' || Array.isArray(raw.providers)) {
    raw.providers = {};
  }
  if (!Number.isInteger(raw.version)) raw.version = 1;
  return raw;
}

function writeDoc(filePath, doc) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* Windows 下无此权限位，忽略 */ }
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch { /* 同上 */ }
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清理失败不影响原报错 */ }
    throw error;
  }
}

function findEntry(doc, providerId) {
  const provider = doc.providers[providerId];
  if (!provider || typeof provider !== 'object') return null;
  const entries = Array.isArray(provider.entries) ? provider.entries : [];
  const entry = entries.find((item) => item && item.id === 'default') || entries[0];
  if (!entry || typeof entry !== 'object') return null;
  if (!entry.fields || typeof entry.fields !== 'object' || Array.isArray(entry.fields)) return null;
  return entry;
}

/** 取某提供方的默认凭证；文件不存在返回 null，文件损坏抛错由调用方处理。 */
export function readStoredCredential(providerId, filePath = credentialFilePath()) {
  const doc = readDoc(filePath);
  const entry = findEntry(doc, providerId);
  if (!entry) return null;
  const fields = {};
  for (const [key, value] of Object.entries(entry.fields)) {
    if (typeof value === 'string') fields[key] = value;
  }
  return {
    id: entry.id || 'default',
    label: typeof entry.label === 'string' ? entry.label : '',
    kind: typeof entry.kind === 'string' ? entry.kind : '',
    fields,
    meta: entry.meta && typeof entry.meta === 'object' && !Array.isArray(entry.meta) ? entry.meta : {},
    updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
  };
}

/** 保存默认凭证（第一版每家一条）。损坏的现有文件不会被覆盖，直接抛错。 */
export function saveStoredCredential(providerId, credential, filePath = credentialFilePath()) {
  if (typeof providerId !== 'string' || !providerId.trim()) throw new Error('providerId 无效');
  if (!credential || typeof credential !== 'object') throw new Error('凭证无效');
  const kind = typeof credential.kind === 'string' ? credential.kind.trim() : '';
  if (!kind) throw new Error('凭证类型无效');
  const fields = {};
  const rawFields = credential.fields && typeof credential.fields === 'object' && !Array.isArray(credential.fields)
    ? credential.fields
    : {};
  for (const [key, value] of Object.entries(rawFields)) {
    if (typeof value !== 'string') throw new Error(`凭证字段 ${key} 必须是字符串`);
    if (value.length > 8192) throw new Error(`凭证字段 ${key} 过长`);
    fields[key] = value;
  }

  const doc = readDoc(filePath);
  const prev = findEntry(doc, providerId);
  const entry = {
    id: 'default',
    label: typeof credential.label === 'string' ? credential.label : '',
    kind,
    fields,
    meta: prev && prev.meta && typeof prev.meta === 'object' && !Array.isArray(prev.meta) ? prev.meta : {},
    updatedAt: new Date().toISOString(),
  };
  doc.providers[providerId] = { entries: [entry] };
  writeDoc(filePath, doc);
  return readStoredCredential(providerId, filePath);
}

export function deleteStoredCredential(providerId, filePath = credentialFilePath()) {
  const doc = readDoc(filePath);
  if (!Object.prototype.hasOwnProperty.call(doc.providers, providerId)) return false;
  delete doc.providers[providerId];
  writeDoc(filePath, doc);
  return true;
}

/** 给接口返回的安全摘要：只有是否已配置、类型、更新时间，绝不包含字段值。 */
export function describeStoredCredential(providerId, filePath = credentialFilePath()) {
  try {
    const entry = readStoredCredential(providerId, filePath);
    if (!entry) return { configured: false, kind: null, updatedAt: null };
    return {
      configured: true,
      kind: entry.kind || null,
      updatedAt: entry.updatedAt || null,
    };
  } catch (error) {
    return { configured: false, kind: null, updatedAt: null, error: error.message };
  }
}

/** 迁移完旧凭证后，如果没有其它记录，移除空的 credentials.json。 */
export function removeCredentialFileIfEmpty(filePath = credentialFilePath()) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const providers = raw && typeof raw === 'object' && raw.providers && typeof raw.providers === 'object'
      ? raw.providers
      : {};
    if (Object.keys(providers).length) return false;
    fs.rmSync(filePath, { force: true });
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    return false;
  }
}
