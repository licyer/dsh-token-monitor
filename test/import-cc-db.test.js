/**
 * cc-switch 数据库导入的水位语义。
 *
 * 背景（2026-11-17）：汇总水位必须 **含边界日**（`date >= 上次最大日期`）——
 * 那一天的 request_count 是整天累计值，同步当时可能还没结束，只有重取整天才拿得到最新值；
 * 覆盖 upsert 保证重取不翻倍。另外"上传别的机器的 db"必须走 full 模式（不读也不写本机水位），
 * 否则本机水位会把对方早于水位的历史整段跳掉。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { importCcRollups, importCcSwitch, removeCcSwitchDshDuplicates } from '../lib/util/import-cc.js';

/** 造一个最小的 cc-switch 库文件。 */
function makeCcDb({ detail = [], rollups = [] } = {}) {
  const file = path.join(os.tmpdir(), `cc-db-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE proxy_request_logs (
      request_id TEXT PRIMARY KEY, app_type TEXT, provider_id TEXT, model TEXT, session_id TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
      input_token_semantics INTEGER, total_cost_usd TEXT, first_token_ms INTEGER, created_at INTEGER
    );
    CREATE TABLE usage_daily_rollups (
      date TEXT, app_type TEXT, provider_id TEXT, model TEXT, request_count INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
      total_cost_usd TEXT, avg_latency_ms REAL
    );
  `);
  const insDetail = db.prepare(`INSERT INTO proxy_request_logs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of detail) {
    insDetail.run(r.request_id, r.app_type || 'claude', r.provider_id || 'kimi-coding', r.model || 'k3', r.session_id || 's',
      r.input_tokens || 100, r.output_tokens || 50, r.cache_read_tokens || 0, r.cache_creation_tokens || 0, 0,
      r.total_cost_usd || '0.1', r.first_token_ms ?? 800, r.created_at);
  }
  const insRoll = db.prepare(`INSERT INTO usage_daily_rollups VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of rollups) {
    insRoll.run(r.date, r.app_type || 'claude', r.provider_id || '_session', r.model || 'k3',
      r.request_count || 10, r.input_tokens || 1000, r.output_tokens || 200, r.cache_read_tokens || 0,
      r.cache_creation_tokens || 0, r.total_cost_usd || '0.0', r.avg_latency_ms || 0);
  }
  db.close();
  return file;
}

/** 只实现导入路径用到的 store 面。 */
function stubStore(watermarks = {}) {
  const rollups = [];
  const usage = [];
  const logs = [];
  return {
    rollups, usage, logs,
    transaction(fn) { fn(); },
    recordUsage(row) { usage.push(row); return true; },
    putRollupReplace(row) { rollups.push(row); },
    recordSyncLog(row) { logs.push(row); },
    // 生产实现会跳过"空转轮"；stub 里照写，测试只关心是否登记了 kind/水位
    recordSyncLogIfProgress(row) { logs.push(row); return true; },
    getLastSyncWatermark(source, kind) { return watermarks[kind] ?? null; },
  };
}

test('汇总水位含边界日：>= 上次最大日期（不是严格 >）', () => {
  const dbFile = makeCcDb({
    rollups: [
      { date: '2026-08-16', request_count: 10 },
      { date: '2026-08-17', request_count: 20 }, // 边界日，可能还在增长
      { date: '2026-08-18', request_count: 30 },
    ],
  });
  const store = stubStore({ 'db-rollup': Date.parse('2026-08-17T00:00:00') });
  try {
    const cc = new DatabaseSync(dbFile, { readOnly: true });
    const result = importCcRollups(store, cc, null);
    cc.close();
    const days = store.rollups.map((r) => r.day).sort();
    assert.deepEqual(days, ['2026-08-17', '2026-08-18'], '边界日 08-17 必须重取');
    assert.equal(result.importedDays, 2);
  } finally { fs.unlinkSync(dbFile); }
});

test('full 模式：登记独立 kind，并按该 kind 写自己的水位', () => {
  const dbFile = makeCcDb({
    rollups: [
      { date: '2026-08-16', request_count: 10 },
      { date: '2026-08-17', request_count: 20 },
      { date: '2026-08-18', request_count: 30 },
    ],
  });
  const store = stubStore({ 'db-rollup': Date.parse('2026-08-17T00:00:00') });
  try {
    const cc = new DatabaseSync(dbFile, { readOnly: true });
    const result = importCcRollups(store, cc, null, { full: true });
    cc.close();
    // 本机 db-rollup 水位不能影响文件导入 → 3 天全进
    assert.equal(result.importedDays, 3, 'full 模式不受本机水位影响');
    const log = store.logs[store.logs.length - 1];
    assert.equal(log.kind, 'db-rollup-file', 'full 模式用独立 kind 记账（无指纹时）');
    assert.equal(log.watermark, Date.parse('2026-08-18T00:00:00'), '按该 kind 记自己的水位');
  } finally { fs.unlinkSync(dbFile); }
});

test('汇总导入跳过 cc-switch 的 dsh 行（避免与 dsh-logs 双算），水位照常推进', () => {
  const dbFile = makeCcDb({
    rollups: [
      { date: '2026-12-20', app_type: 'claude', provider_id: '_session', model: 'k3', request_count: 10 },
      { date: '2026-12-21', app_type: 'dsh', provider_id: '_dsh_account_session', model: 'deepseek-flash', request_count: 999 },
    ],
  });
  const store = stubStore();
  try {
    const cc = new DatabaseSync(dbFile, { readOnly: true });
    const result = importCcRollups(store, cc, null);
    cc.close();
    assert.equal(result.importedDays, 1);
    assert.equal(store.rollups.length, 1, 'dsh 汇总行不得写入');
    assert.equal(store.rollups[0].client, 'claude');
    assert.equal(store.rollups[0].requests, 10);
    const log = store.logs[store.logs.length - 1];
    assert.equal(log.watermark, Date.parse('2026-12-21T00:00:00'), '跳过行仍推进水位');
  } finally { fs.unlinkSync(dbFile); }
});

test('清理旧版 cc-switch DSH 重复行，只删除对应来源和客户端', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE usage_requests (source TEXT, client TEXT, request_id TEXT);
    CREATE TABLE usage_daily_rollups (source TEXT, client TEXT, day TEXT);
  `);
  db.exec(`
    INSERT INTO usage_requests VALUES ('cc-switch', 'dsh', 'old-dsh');
    INSERT INTO usage_requests VALUES ('dsh-logs', 'dsh', 'keep-log');
    INSERT INTO usage_daily_rollups VALUES ('cc-switch', 'dsh', '2026-11-20');
    INSERT INTO usage_daily_rollups VALUES ('cc-switch', 'claude', '2026-11-20');
    INSERT INTO usage_daily_rollups VALUES ('dsh-logs', 'dsh', '2026-11-20');
  `);
  const removed = removeCcSwitchDshDuplicates({ db });
  assert.deepEqual(removed, { requests: 1, rollups: 1 });
  assert.deepEqual(db.prepare('SELECT request_id FROM usage_requests').all().map((r) => r.request_id), ['keep-log']);
  assert.deepEqual(
    db.prepare('SELECT source, client FROM usage_daily_rollups ORDER BY source, client').all()
      .map((r) => `${r.source}/${r.client}`),
    ['cc-switch/claude', 'dsh-logs/dsh'],
  );
  db.close();
});

test('导入 db 文件：明细走独立 kind，且按该 kind 自己的水位增量', () => {
  const dbFile = makeCcDb({
    detail: [
      { request_id: 'r1', created_at: 1785000000 }, // 早于本机水位
      { request_id: 'r2', created_at: 1785000100 },
    ],
  });
  // 本机水位远晚于文件里的数据：本机 db-scan 会 0 条，文件导入必须全收
  const wm = Date.parse('2026-09-01T00:00:00');
  try {
    const normal = stubStore({ 'db-scan': wm });
    importCcSwitch(normal, dbFile, null, null);
    assert.equal(normal.usage.length, 0, '普通模式受本机水位限制（本机同步语义）');

    const full = stubStore({ 'db-scan': wm });
    const result = importCcSwitch(full, dbFile, null, null, { full: true });
    assert.equal(full.usage.length, 2, '文件导入不受本机水位限制');
    assert.equal(result.imported, 2);
    const log = full.logs.find((l) => String(l.kind).startsWith('db-scan-file'));
    assert.ok(log, '用 db-scan-file* 记账');
    assert.ok(log.watermark > 0, '写自己的水位');
  } finally { fs.unlinkSync(dbFile); }
});

test('设备指纹：从 session_log_sync 的路径前缀提取，不同机器分不同水位', () => {
  // 两个"设备"的库：用户目录不同
  const mk = (user) => {
    const file = path.join(os.tmpdir(), `cc-dev-${user}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE session_log_sync (file_path TEXT, last_synced_at INTEGER);
      CREATE TABLE proxy_request_logs (
        request_id TEXT PRIMARY KEY, app_type TEXT, provider_id TEXT, model TEXT, session_id TEXT,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
        input_token_semantics INTEGER, total_cost_usd TEXT, first_token_ms INTEGER, created_at INTEGER
      );
      CREATE TABLE usage_daily_rollups (
        date TEXT, app_type TEXT, provider_id TEXT, model TEXT, request_count INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
        total_cost_usd TEXT, avg_latency_ms REAL
      );
    `);
    for (let i = 0; i < 3; i += 1) {
      db.prepare('INSERT INTO session_log_sync VALUES (?, ?)').run(`C:\\Users\\${user}\\.claude\\projects\\p${i}.jsonl`, 1);
    }
    db.prepare('INSERT INTO proxy_request_logs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('req-' + user, 'claude', 'kimi-coding', 'k3', 's', 100, 50, 0, 0, 0, '0.1', 800, 1785000000);
    db.close();
    return file;
  };

  const fileA = mk('licy');
  const fileB = mk('18336');
  const store = stubStore({});
  try {
    importCcSwitch(store, fileA, null, null, { full: true });
    importCcSwitch(store, fileB, null, null, { full: true });
    const kinds = store.logs.map((l) => l.kind).filter((k) => String(k).startsWith('db-scan-file'));
    assert.equal(kinds.length, 2);
    assert.notEqual(kinds[0], kinds[1], '两台设备必须是不同水位线');
    assert.ok(/^db-scan-file@[0-9a-f]{8}$/.test(kinds[0]), '指纹是 8 位 hash，不落用户名');
    assert.ok(!kinds.join(',').includes('licy'), '不能把用户名写进审计表');
  } finally {
    fs.unlinkSync(fileA);
    fs.unlinkSync(fileB);
  }
});

/* ------------------------- 跨设备汇总：并存而非覆盖 ------------------------- */

/**
 * stubStore 只收集调用，不做主键去重；这里按真实表的 ON CONFLICT 语义转成"最终行"，
 * 主键 = (day, source, client, sessionId, provider, model)，后写覆盖前写。
 */
function materializeRollups(calls) {
  const map = new Map();
  for (const r of calls) {
    const key = [r.day, r.source, r.client, r.sessionId ?? '', r.provider, r.model].join('\u0000');
    map.set(key, r);
  }
  return [...map.values()];
}

function makeRollupCcDb(user, { date = '2026-06-15', count = 10, input = 1000 } = {}) {
  const file = path.join(os.tmpdir(), `cc-rb-${user}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE session_log_sync (file_path TEXT, last_synced_at INTEGER);
    -- importCcSwitch 会先读明细表：表可以空，但必须存在（否则整个导入提前报错）
    CREATE TABLE proxy_request_logs (
      request_id TEXT PRIMARY KEY, app_type TEXT, provider_id TEXT, model TEXT, session_id TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
      input_token_semantics INTEGER, total_cost_usd TEXT, first_token_ms INTEGER, created_at INTEGER
    );
    CREATE TABLE usage_daily_rollups (
      date TEXT, app_type TEXT, provider_id TEXT, model TEXT, request_count INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
      total_cost_usd TEXT, avg_latency_ms REAL
    );
  `);
  db.prepare('INSERT INTO session_log_sync VALUES (?, ?)').run(`C:\\Users\\${user}\\.claude\\projects\\a.jsonl`, 1);
  db.prepare('INSERT INTO usage_daily_rollups VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(date, 'claude', 'kimi-coding', 'k3', count, input, 200, 0, 0, '0.0', 0);
  db.close();
  return file;
}

test('跨设备汇总并存：同一天两台设备各一行，读取 SUM 即叠加', () => {
  const fileA = makeRollupCcDb('licy', { count: 10, input: 1000 });
  const fileB = makeRollupCcDb('18336', { count: 6, input: 600 });
  const store = stubStore({});
  try {
    importCcSwitch(store, fileA, null, null, { full: true });
    importCcSwitch(store, fileB, null, null, { full: true });
    const rows = materializeRollups(store.rollups.filter((r) => r.source === 'cc-switch'));
    // 两台设备的指纹不同 → 两个不同的 session_id → 两行并存
    assert.equal(rows.length, 2, '同一天两台设备必须是两行');
    const sessions = rows.map((r) => r.sessionId).sort();
    assert.match(sessions[0], /^dev-[0-9a-f]{8}$/);
    assert.match(sessions[1], /^dev-[0-9a-f]{8}$/);
    assert.notEqual(sessions[0], sessions[1], '两台设备的指纹必须不同，否则仍会互相覆盖');
    // 叠加：请求数 / token 相加
    const totalReq = rows.reduce((s, r) => s + r.requests, 0);
    const totalIn = rows.reduce((s, r) => s + r.input, 0);
    assert.equal(totalReq, 16);
    assert.equal(totalIn, 1600);
  } finally {
    fs.unlinkSync(fileA);
    fs.unlinkSync(fileB);
  }
});

test('同一台设备重复导入：只覆盖自己那行，不翻倍', () => {
  const fileB = makeRollupCcDb('18336', { count: 6, input: 600 });
  const store = stubStore({});
  try {
    importCcSwitch(store, fileB, null, null, { full: true });
    importCcSwitch(store, fileB, null, null, { full: true });
    const rows = materializeRollups(store.rollups.filter((r) => r.source === 'cc-switch'));
    assert.equal(rows.length, 1, '同一设备同一天只能一行（同 key 覆盖）');
    assert.equal(rows[0].requests, 6, '重复导入不累加');
    assert.equal(rows[0].input, 600);
  } finally {
    fs.unlinkSync(fileB);
  }
});

test('本机自动同步（非 full）不带设备前缀，保持 session_id 为空', () => {
  const fileA = makeRollupCcDb('licy', { count: 3 });
  const store = stubStore({});
  try {
    importCcSwitch(store, fileA, null, null); // 不传 full
    const rows = store.rollups.filter((r) => r.source === 'cc-switch');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sessionId, '', '本机行必须仍为空，保证升级前后单机数据不变');
  } finally {
    fs.unlinkSync(fileA);
  }
});

test('上传本机自己的文件：指纹相同 → 直接跳过，不产生任何数据', () => {
  const fileA = makeRollupCcDb('licy', { count: 10 });
  const store = stubStore({});
  try {
    // 上传的文件与本机库是同一个人目录 → 指纹一致
    const result = importCcSwitch(store, fileA, null, null, { full: true, localCcPath: fileA });
    assert.equal(result.sameDevice, true, '应识别为本机文件');
    assert.equal(result.imported, 0);
    assert.equal(result.rollupDays, 0);
    assert.equal(store.rollups.length, 0, '不得写入任何汇总行（否则同一天会被算两遍）');
    assert.equal(store.usage.length, 0, '明细也不写');
  } finally {
    fs.unlinkSync(fileA);
  }
});

test('上传别的设备的文件：指纹不同 → 正常导入（不被误判为本机）', () => {
  const fileLocal = makeRollupCcDb('licy', { count: 10 });
  const fileOther = makeRollupCcDb('18336', { count: 6 });
  const store = stubStore({});
  try {
    const result = importCcSwitch(store, fileOther, null, null, { full: true, localCcPath: fileLocal });
    assert.notEqual(result.sameDevice, true, '不是本机文件，不能跳过');
    assert.equal(result.rollupDays, 1);
    const rows = store.rollups.filter((r) => r.source === 'cc-switch');
    assert.equal(rows.length, 1);
    assert.match(rows[0].sessionId, /^dev-[0-9a-f]{8}$/);
  } finally {
    fs.unlinkSync(fileLocal);
    fs.unlinkSync(fileOther);
  }
});

test('本机库不存在时不算本机文件，按普通导入处理', () => {
  const fileOther = makeRollupCcDb('18336', { count: 6 });
  const store = stubStore({});
  try {
    const result = importCcSwitch(store, fileOther, null, null, { full: true, localCcPath: path.join(os.tmpdir(), 'no-such-cc-db.db') });
    assert.notEqual(result.sameDevice, true);
    assert.equal(result.rollupDays, 1);
  } finally {
    fs.unlinkSync(fileOther);
  }
});
