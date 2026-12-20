import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  credentialFilePath, readStoredCredential, saveStoredCredential,
  deleteStoredCredential, describeStoredCredential,
} from '../lib/util/credential-store.js';

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tm-store-'));
  return { dir, file: path.join(dir, 'credentials.json') };
}

test('credential-store: 保存、读取、摘要、删除', () => {
  const { dir, file } = tempFile();
  try {
    assert.equal(readStoredCredential('bailian', file), null);
    const saved = saveStoredCredential('bailian', {
      kind: 'accessKey',
      fields: { accessKeyId: 'AKID', accessKeySecret: 'SECRET' },
    }, file);
    assert.equal(saved.kind, 'accessKey');
    assert.equal(saved.fields.accessKeySecret, 'SECRET');
    assert.equal(readStoredCredential('bailian', file).fields.accessKeyId, 'AKID');

    const described = describeStoredCredential('bailian', file);
    assert.deepEqual(Object.keys(described).sort(), ['configured', 'kind', 'updatedAt']);
    assert.equal(described.configured, true);
    assert.equal(JSON.stringify(described).includes('SECRET'), false);

    assert.equal(deleteStoredCredential('bailian', file), true);
    assert.equal(readStoredCredential('bailian', file), null);
    assert.equal(describeStoredCredential('bailian', file).configured, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('credential-store: 损坏文件不覆盖', () => {
  const { dir, file } = tempFile();
  try {
    fs.writeFileSync(file, '{ broken', 'utf8');
    assert.throws(() => saveStoredCredential('bailian', {
      kind: 'accessKey',
      fields: { accessKeyId: 'AKID', accessKeySecret: 'SECRET' },
    }, file), /凭证文件格式错误/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('credential-store: 默认路径位于插件存储目录', () => {
  const old = process.env.DSH_HOME;
  const home = path.join(os.tmpdir(), 'dsh-home-fixed');
  process.env.DSH_HOME = home;
  try {
    assert.equal(credentialFilePath(), path.join(home, 'storages', 'token-monitor', 'credentials.json'));
  } finally {
    if (old === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = old;
  }
});
