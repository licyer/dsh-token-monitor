import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// openUsageStore 从 DSH_HOME 推库路径：先指到临时目录，再动态 import
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-synclog-'));
const { openUsageStore } = await import('../lib/util/store.js');

const store = openUsageStore({ info() {}, warn() {}, error() {} });
const countLogs = () => store.db.prepare('SELECT COUNT(*) AS n FROM sync_logs').get().n;

test.after(() => {
  store.close();
  try { fs.rmSync(process.env.DSH_HOME, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ }
});

test('空转轮（imported=0、无水位、无错误）不写审计行', () => {
  const before = countLogs();
  const wrote = store.recordSyncLogIfProgress({
    source: 'dsh-logs', kind: 'fold', startedAt: Date.now(), status: 'ok',
    imported: 0, skipped: 0, watermark: null, filesScanned: 5, errors: [],
  });
  assert.equal(wrote, false);
  assert.equal(countLogs(), before, 'sync_logs 行数不应增加');
});

test('有导入量时照写', () => {
  const before = countLogs();
  const wrote = store.recordSyncLogIfProgress({
    source: 'dsh-logs', kind: 'fold', startedAt: Date.now(), status: 'ok',
    imported: 3, skipped: 1, watermark: null, filesScanned: 5, errors: [],
  });
  assert.equal(wrote, true);
  assert.equal(countLogs(), before + 1);
});

test('失败轮照写（错误必须留痕）', () => {
  const before = countLogs();
  const wrote = store.recordSyncLogIfProgress({
    source: 'cc-switch', kind: 'db-scan', startedAt: Date.now(), status: 'failed',
    imported: 0, skipped: 0, watermark: null, filesScanned: 0, errors: ['boom'],
  });
  assert.equal(wrote, true);
  assert.equal(countLogs(), before + 1);
});

test('水位没推进的空转跳、水位推进的照写', () => {
  // 第一次：有导入 + 水位 1000 → 写
  store.recordSyncLogIfProgress({
    source: 'cc-switch', kind: 'db-scan', startedAt: Date.now(), status: 'ok',
    imported: 2, skipped: 0, watermark: 1000, filesScanned: 1, errors: [],
  });
  const afterFirst = countLogs();
  // 第二次：imported=0、水位与上次相同 → 跳过
  const skipped = store.recordSyncLogIfProgress({
    source: 'cc-switch', kind: 'db-scan', startedAt: Date.now(), status: 'ok',
    imported: 0, skipped: 2, watermark: 1000, filesScanned: 1, errors: [],
  });
  assert.equal(skipped, false, '水位没动的空转轮应跳过');
  assert.equal(countLogs(), afterFirst);
  // 第三次：imported=0 但水位推进到 2000 → 必须写（否则下次重复扫）
  const advanced = store.recordSyncLogIfProgress({
    source: 'cc-switch', kind: 'db-scan', startedAt: Date.now(), status: 'ok',
    imported: 0, skipped: 1, watermark: 2000, filesScanned: 1, errors: [],
  });
  assert.equal(advanced, true, '水位推进必须落库');
  assert.equal(store.getLastSyncWatermark('cc-switch', 'db-scan'), 2000);
});
