/**
 * 存储模块：node:sqlite 打开/初始化 token-monitor.db，导出明细插入、
 * rollup upsert、水位读写助手。Schema 与 用量数据存储设计.md §4 一致：
 * usage_requests（事实）+ usage_daily_rollups（预聚合）+ fold_watermarks（水位）+ sync_logs（计划）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

/**
 * node:sqlite 在 Node 22 首次 require 时会向 stderr 打 ExperimentalWarning
 * （DSH 自身惰性加载 sqlite 就是为启动安静）。这里把 require 包进
 * emitWarning 过滤里，精准压掉这一条，不影响其他警告。
 */
let cachedDatabaseSync = null;

/** 价格版本"当前生效"的截止哨兵：9999-12-31T23:59:59.999Z（ms）；不用 NULL 表永续（查询免空值处理）。 */
export const VALID_UNTIL_OPEN = 253402300799000;

export function getDatabaseSync() {
  if (cachedDatabaseSync) return cachedDatabaseSync;
  const require = createRequire(import.meta.url);
  const original = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const message = typeof warning === 'string' ? warning : (warning && warning.message) || '';
    if (message.includes('SQLite is an experimental feature')) return;
    return original.call(process, warning, ...rest);
  };
  try {
    cachedDatabaseSync = require('node:sqlite').DatabaseSync;
  } finally {
    process.emitWarning = original;
  }
  return cachedDatabaseSync;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_requests (
  -- 主键
  record_id      TEXT PRIMARY KEY,
  -- 维度
  source         TEXT NOT NULL,
  client         TEXT NOT NULL,
  provider       TEXT NOT NULL,
  model          TEXT NOT NULL,
  session_id     TEXT,
  -- 用量
  input_tokens     INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  -- 派生指标
  cost_usd_nano  INTEGER,
  ttft_ms        INTEGER,
  -- 生成速度（issue #8 TPS）：duration = 消息完成 − 首个流块（不含 TTFT）；
  -- <50ms 视为无效不入库（单块流防 ∞）。reasoning_tokens 供"可见输出速度"口径备用（NULL = 接口未提供）
  duration_ms      INTEGER,
  reasoning_tokens INTEGER,
  -- 时间戳收尾
  day            TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_day        ON usage_requests (day);
CREATE INDEX IF NOT EXISTS idx_usage_created_at ON usage_requests (created_at);
CREATE INDEX IF NOT EXISTS idx_usage_model      ON usage_requests (model, day);

CREATE TABLE IF NOT EXISTS fold_watermarks (
  session_id    TEXT PRIMARY KEY,
  log_path      TEXT NOT NULL,
  last_seq      INTEGER NOT NULL,
  file_mtime_ms INTEGER NOT NULL,
  title         TEXT,
  last_offset   INTEGER NOT NULL DEFAULT 0,
  -- 1 = 本轮没读到文件末尾（分批上限），下轮必须无视 mtime 继续读
  pending       INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL
);

-- 主键含 session_id：DSH 折叠行存真实会话 id（弹层"用量详情"聚焦按会话聚合查询，
-- 明细被 60 天清理删除后，会话历史由此维度永久承载）；CC 行无会话概念，统一存 ''。
-- 不带 session 的查询按 (day, model) 等维度 GROUP BY 时自然跨会话聚合，SQL 无需变化。
CREATE TABLE IF NOT EXISTS usage_daily_rollups (
  day       TEXT NOT NULL,
  source    TEXT NOT NULL,
  client    TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  provider  TEXT NOT NULL,
  model     TEXT NOT NULL,
  requests         INTEGER NOT NULL DEFAULT 0,
  input_tokens     INTEGER NOT NULL DEFAULT 0,
  output_tokens    INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd_nano    INTEGER NOT NULL DEFAULT 0,
  unpriced_requests INTEGER NOT NULL DEFAULT 0,
  ttft_sum_ms      INTEGER NOT NULL DEFAULT 0,
  ttft_count       INTEGER NOT NULL DEFAULT 0,
  -- TPS 聚合三列：与明细 duration_ms 严格同集合（只累计有时长的行）。
  -- 分子必须单独累加（duration_output_tokens）——rollup 的 output_tokens 覆盖全量请求，
  -- 若直接当分子会与"只有部分行有时长"的分母不同集合，TPS 系统性偏高。
  duration_sum_ms        INTEGER NOT NULL DEFAULT 0,
  duration_count         INTEGER NOT NULL DEFAULT 0,
  duration_output_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, source, client, session_id, provider, model)
);

-- 一次性迁移标记：存在即整段跳过（启动路径上连重活都不做）；
-- 迁移数据与标记同一事务提交，崩溃即整体回滚、下次重跑（迁移内部再带幂等谓词双保险）。
CREATE TABLE IF NOT EXISTS schema_migrations (
  id         TEXT PRIMARY KEY,      -- 'backfill-duration-v1'（版本化：重算换新 id，不删旧记录）
  applied_at INTEGER NOT NULL
);

-- （已移除 provider_mappings 表：映射关系改为只维护 lib/util/mapping-registry.js 一份，
--  不再写库；旧库遗留的表启动时 DROP 清理）

CREATE TABLE IF NOT EXISTS sync_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source      TEXT NOT NULL,
  kind        TEXT NOT NULL,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  status      TEXT NOT NULL,
  imported    INTEGER NOT NULL DEFAULT 0,
  skipped     INTEGER NOT NULL DEFAULT 0,
  skipped_unknown_app INTEGER NOT NULL DEFAULT 0,
  watermark   INTEGER,               -- 本次同步扫到的最大 created_at（毫秒），增量探测的游标
  files_scanned INTEGER NOT NULL DEFAULT 0,
  errors      TEXT
);

-- 模型定价表（见 docs/模型定价表设计.md）：行 = 一个模型的一个价格版本。
-- 只由"空表首次初始化 + 后续封口/插入"写入；不参与既有表任何逻辑。
CREATE TABLE IF NOT EXISTS model_prices (
  id              INTEGER PRIMARY KEY,     -- 主键，自增
  model           TEXT NOT NULL,           -- 模型 id（计价键）：deepseek-v4-flash / deepseek-chat …；与代理/入口无关
  display_name    TEXT,                    -- 展示名（可选；对齐 cc-switch）
  mode            TEXT NOT NULL DEFAULT 'fixed'
                  CHECK (mode IN ('fixed', 'time')),  -- 计价方式：'fixed'=固定价（全天同价）；'time'=错峰价（按高峰窗口乘倍率，见 peak_windows）
  currency        TEXT NOT NULL DEFAULT 'USD'
                  CHECK (currency IN ('USD', 'CNY')), -- 价格币种：'USD' / 'CNY'（DeepSeek 官方）
  input_cache_hit_price INTEGER NOT NULL DEFAULT 0,  -- 输入（缓存命中）单价；P4 = 币种 ×1e-4 / 1M token
  input_price           INTEGER NOT NULL,            -- 输入（缓存未命中）单价；同上单位
  output_price          INTEGER NOT NULL,            -- 输出单价；同上单位
  cache_create_price    INTEGER NOT NULL DEFAULT 0,  -- 缓存创建/写入单价；同上单位；多数供应商不收（恒 0），Anthropic 等按需填写
  start_time      INTEGER NOT NULL,        -- 版本生效起点（ms）；调价 = 封口旧行 + 插入新行
  end_time     INTEGER NOT NULL DEFAULT ${VALID_UNTIL_OPEN}, -- 版本生效终点（ms）；当前生效版本 = 9999-12-31 哨兵值，不用 NULL（查询免空值处理）
  source          TEXT NOT NULL DEFAULT 'custom',     -- 价格来源：custom / cc-switch / pi-ai
  created_at      INTEGER NOT NULL,        -- 录入时间（ms，审计）
  peak_multiplier REAL,                    -- 高峰期间倍率（mode='time' 必填 > 0，如 2 = 高峰时段 ×2；'fixed' 为 NULL，不适用）
  peak_windows    TEXT,                    -- 高峰窗口规则 JSON（mode='time' 必填；'fixed' 为 NULL）；窗口只含 {days,start,end}，倍率见 peak_multiplier
  UNIQUE (model, start_time),
  CHECK (mode = 'fixed' OR peak_windows IS NOT NULL),
  CHECK (mode = 'fixed' OR peak_multiplier IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_model_prices_lookup ON model_prices (model, start_time);
`;

/** 毫秒时间戳 → 本地时区 'YYYY-MM-DD'。 */
export function dayOf(ms) {
  const d = new Date(ms);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function openUsageStore(logger) {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const dir = path.join(dshHome, 'storages', 'token-monitor');
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'token-monitor.db');
  const db = new (getDatabaseSync())(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  // 并发兜底：web 与桌面两端共用同一个库，同时启动迁移时让后到者短暂等待（5s）而非立刻 SQLITE_BUSY
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  // 增量迁移：usage_requests 补 duration_ms / reasoning_tokens（TPS 指标，issue #8）
  const urCols = db.prepare("SELECT name FROM pragma_table_info('usage_requests')").all().map((r) => r.name);
  if (!urCols.includes('duration_ms')) {
    db.exec('ALTER TABLE usage_requests ADD COLUMN duration_ms INTEGER');
  }
  if (!urCols.includes('reasoning_tokens')) {
    db.exec('ALTER TABLE usage_requests ADD COLUMN reasoning_tokens INTEGER');
  }
  // 增量迁移：rollup 补 TPS 聚合三列（累加语义，默认值 0 与新建表一致）
  const rollCols = db.prepare("SELECT name FROM pragma_table_info('usage_daily_rollups')").all().map((r) => r.name);
  if (!rollCols.includes('duration_sum_ms')) {
    db.exec('ALTER TABLE usage_daily_rollups ADD COLUMN duration_sum_ms INTEGER NOT NULL DEFAULT 0');
  }
  if (!rollCols.includes('duration_count')) {
    db.exec('ALTER TABLE usage_daily_rollups ADD COLUMN duration_count INTEGER NOT NULL DEFAULT 0');
  }
  if (!rollCols.includes('duration_output_tokens')) {
    db.exec('ALTER TABLE usage_daily_rollups ADD COLUMN duration_output_tokens INTEGER NOT NULL DEFAULT 0');
  }
  // 增量迁移：fold_watermarks 补 last_offset 列（字节级增量读取的水位）
  const wmCols = db.prepare("SELECT name FROM pragma_table_info('fold_watermarks')").all().map((r) => r.name);
  if (!wmCols.includes('last_offset')) {
    db.exec('ALTER TABLE fold_watermarks ADD COLUMN last_offset INTEGER NOT NULL DEFAULT 0');
  }
  // 增量迁移：fold_watermarks 补 pending 列（"本轮没读到文件末尾、下轮必须继续"）。
  // 为什么需要它：mtime 短路（mtime 没变就跳过）会把"因为分批上限而中途停下"的文件
  // 误判成"没变化"，导致尾部永远读不到。有 pending 标记后两者可区分：
  // pending=1 → 无视 mtime 继续读；pending=0 → 才允许 mtime 短路。
  if (!wmCols.includes('pending')) {
    db.exec('ALTER TABLE fold_watermarks ADD COLUMN pending INTEGER NOT NULL DEFAULT 0');
  }
  // 增量迁移：fold_watermarks 补 seed_cut_seq 列（fork 继承前缀的分界 seq）。
  // isSeeded:true 的会话（从父会话 fork 继续聊）会在日志里复制父会话历史；
  // 最后一条 data.inherited === true 的 session/end-seed 的 seq 是分界点，
  // seq <= seed_cut_seq 的 assistant/message 是继承历史，不能重复计费。
  // 取值 -1 表示"已扫描过、整份文件没有继承分界"（seq 恒 >= 0，永不命中闸），
  // 用于避免每轮重复预扫描。NULL 表示尚未扫描（非 fork 会话恒为 NULL）。
  if (!wmCols.includes('seed_cut_seq')) {
    db.exec('ALTER TABLE fold_watermarks ADD COLUMN seed_cut_seq INTEGER');
  }
  // 增量迁移：sync_logs 补 skipped_unknown_app（定稿统计口径）与 watermark（增量探测游标）列
  const slCols = db.prepare("SELECT name FROM pragma_table_info('sync_logs')").all().map((r) => r.name);
  if (!slCols.includes('skipped_unknown_app')) {
    db.exec('ALTER TABLE sync_logs ADD COLUMN skipped_unknown_app INTEGER NOT NULL DEFAULT 0');
  }
  if (!slCols.includes('watermark')) {
    db.exec('ALTER TABLE sync_logs ADD COLUMN watermark INTEGER');
  }
  // 清理遗留的 provider_mappings 表（映射改由 mapping-registry.js 单文件维护，不再写库）
  db.exec('DROP TABLE IF EXISTS provider_mappings');
  logger?.info?.(`token-monitor: 用量库已就绪 ${dbPath}`);

  const insertRequest = db.prepare(`
    INSERT OR IGNORE INTO usage_requests
      (record_id, source, client, provider, model, session_id,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       cost_usd_nano, ttft_ms, duration_ms, reasoning_tokens, day, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const upsertRollup = db.prepare(`
    INSERT INTO usage_daily_rollups
      (day, source, client, session_id, provider, model, requests,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       cost_usd_nano, unpriced_requests, ttft_sum_ms, ttft_count,
       duration_sum_ms, duration_count, duration_output_tokens)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(day, source, client, session_id, provider, model) DO UPDATE SET
      requests = requests + 1,
      input_tokens = input_tokens + excluded.input_tokens,
      output_tokens = output_tokens + excluded.output_tokens,
      cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
      cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
      cost_usd_nano = cost_usd_nano + COALESCE(excluded.cost_usd_nano, 0),
      unpriced_requests = unpriced_requests + excluded.unpriced_requests,
      ttft_sum_ms = ttft_sum_ms + excluded.ttft_sum_ms,
      ttft_count = ttft_count + excluded.ttft_count,
      duration_sum_ms = duration_sum_ms + excluded.duration_sum_ms,
      duration_count = duration_count + excluded.duration_count,
      duration_output_tokens = duration_output_tokens + excluded.duration_output_tokens
  `);

  /**
   * CC 历史聚合迁移用：覆盖语义 upsert（有则整体替换、无则新增）。
   * 与 upsertRollup（明细镜像的累加语义）并存、互不干扰——
   * CC 的 rollup 行是"那天已完成聚合"的定格值，重复同步/老化窗口下
   * 覆盖同值无副作用；累加会把同一天的聚合翻倍（必须避免）。
   * session_id 恒 ''（CC 无会话概念）。
   */
  const upsertRollupReplace = db.prepare(`
    INSERT INTO usage_daily_rollups
      (day, source, client, session_id, provider, model, requests,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       cost_usd_nano, unpriced_requests, ttft_sum_ms, ttft_count,
       duration_sum_ms, duration_count, duration_output_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(day, source, client, session_id, provider, model) DO UPDATE SET
      requests = excluded.requests,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      cache_read_tokens = excluded.cache_read_tokens,
      cache_write_tokens = excluded.cache_write_tokens,
      cost_usd_nano = excluded.cost_usd_nano,
      unpriced_requests = excluded.unpriced_requests,
      ttft_sum_ms = excluded.ttft_sum_ms,
      ttft_count = excluded.ttft_count,
      duration_sum_ms = excluded.duration_sum_ms,
      duration_count = excluded.duration_count,
      duration_output_tokens = excluded.duration_output_tokens
  `);

  /**
   * 写入一条 CC 聚合行（覆盖语义）。
   *
   * `sessionId`：CC 没有会话概念，默认 `''`；但**导入别的设备的 db 文件**时会传
   * `dev-<设备指纹>`——汇总行是按天累计值（不是增量），同一台设备重复导入/边界日重取
   * 必须覆盖自己那一行才不翻倍；而两台设备各自一行、读取时 SUM，就得到"跨设备叠加"。
   * 用 session_id 承载这个标识，是为了不动主键、不做迁移（它本来就在主键里）。
   */
  function putRollupReplace(row) {
    upsertRollupReplace.run(
      row.day, row.source, row.client, row.sessionId == null ? '' : String(row.sessionId), row.provider, row.model,
      row.requests,
      row.input, row.output, row.cacheRead, row.cacheWrite,
      row.costNano ?? 0, row.unpriced ?? 0,
      row.ttftSum ?? 0, row.ttftCount ?? 0,
      row.durationSum ?? 0, row.durationCount ?? 0, row.durationOutput ?? 0,
    );
  }

  const getWatermarkStmt = db.prepare('SELECT * FROM fold_watermarks WHERE session_id = ?');
  const putWatermarkStmt = db.prepare(`
    INSERT OR REPLACE INTO fold_watermarks (session_id, log_path, last_seq, file_mtime_ms, title, last_offset, pending, seed_cut_seq, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const removeWatermarkStmt = db.prepare('DELETE FROM fold_watermarks WHERE session_id = ?');

  /**
   * 一条用量事实入库：明细 INSERT 成功（非重复）才 upsert rollup（changes > 0 防双计）。
   * 调用方负责包事务。返回是否为新行。
   * rollup 的 session_id 维度：DSH 折叠行存真实会话 id（聚焦查询用）；
   * CC 行统一 ''（CC 无会话概念，不参与会话维度）。
   */
  function recordUsage(row) {
    const result = insertRequest.run(
      row.recordId, row.source, row.client, row.provider, row.model, row.sessionId ?? null,
      row.input, row.output, row.cacheRead, row.cacheWrite,
      row.costNano, row.ttftMs ?? null, row.durationMs ?? null, row.reasoningTokens ?? null,
      row.day, row.createdAt,
    );
    if (Number(result.changes) === 0) return false;
    const sessKey = row.source === 'dsh-logs' ? (row.sessionId || '') : '';
    upsertRollup.run(
      row.day, row.source, row.client, sessKey, row.provider, row.model,
      row.input, row.output, row.cacheRead, row.cacheWrite,
      row.costNano ?? 0, row.costNano === null ? 1 : 0,
      row.ttftMs ?? 0, row.ttftMs != null ? 1 : 0,
      // TPS 三列：只累计有时长的行（与明细 duration_ms 严格同集合）
      row.durationMs ?? 0, row.durationMs != null ? 1 : 0, row.durationMs != null ? row.output : 0,
    );
    return true;
  }

  function getWatermark(sessionId) {
    return getWatermarkStmt.get(sessionId) || null;
  }

  function putWatermark(w) {
    putWatermarkStmt.run(w.sessionId, w.logPath, w.lastSeq, w.fileMtimeMs, w.title ?? null, w.lastOffset ?? 0, w.pending ? 1 : 0, w.seedCutSeq ?? null, Date.now());
  }

  /**
   * 该会话已入库的最大事件时间（毫秒）；无记录返回 null。
   *
   * 这是折叠器的"全读闸"：换日志文件（日志版本升级会把整段历史重写进新文件）时，
   * 只用 `event.time > 闸` 的事件才可能入库，因此新文件里那份迁移过来的历史
   * 会被整体挡掉。刻意从明细表取而不是从水位表取——水位表只是读取游标，
   * 被清掉/丢失时明细表仍能给出真值，重复计数在校验层面就不可能发生。
   */
  function maxCreatedAt(sessionId) {
    const row = db.prepare('SELECT MAX(created_at) AS m FROM usage_requests WHERE session_id = ?').get(sessionId);
    return row && row.m ? row.m : null;
  }

  function removeWatermark(sessionId) {
    removeWatermarkStmt.run(sessionId);
  }

  /**
   * 记录一次同步动作（审计 + 水位）。source 为 SyncSource.id；
   * status: 'ok' | 'partial' | 'failed'；watermark 为本次扫到的最大 created_at（毫秒），
   * 下一次该源的增量探测以此为起点（无记录 = 全量）。
   */
  function recordSyncLog(entry) {
    db.prepare(`
      INSERT INTO sync_logs
        (source, kind, started_at, finished_at, status,
         imported, skipped, skipped_unknown_app, watermark, files_scanned, errors)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.source, entry.kind || 'manual', entry.startedAt ?? Date.now(),
      entry.finishedAt ?? Date.now(), entry.status || 'ok',
      entry.imported || 0, entry.skipped || 0, entry.skippedUnknownApp || 0,
      entry.watermark ?? null, entry.filesScanned || 0,
      entry.errors && entry.errors.length ? JSON.stringify(entry.errors) : null,
    );
  }

  /**
   * 只在"有实质进展"时记审计行：空转轮不落库。
   *
   * 为什么要这个：fold / db-scan / db-rollup 都是 5 分钟一轮的定时任务，
   * 绝大多数轮次什么都没扫到（用户实测：fold 93%、db-scan 100% 空转），
   * 每轮写一行会让 sync_logs 膨胀到上万行（连带 7MB 库、prune 变慢），
   * 而「最近更新 / 最近同步」只认 `imported > 0` 的行，这些空转行毫无用处。
   *
   * 判据：status='ok' 且 imported=0 且无错误，且**水位没有推进**
   * （水位会推进却被跳过 = 下次重复扫同一段，属于性能退步，所以此时照写）。
   * 失败/部分成功一律照写（错误必须留痕）。
   * @returns {boolean} 是否真的写入
   */
  function recordSyncLogIfProgress(entry) {
    const errors = entry.errors && entry.errors.length ? entry.errors : null;
    if (entry.status !== 'failed' && entry.status !== 'partial' && !errors
      && !entry.imported) {
      // 水位没变（或本来就没有水位）→ 空转，跳过
      if (entry.watermark == null) return false;
      const prev = getLastSyncWatermark(entry.source, entry.kind);
      if (prev === entry.watermark) return false;
    }
    recordSyncLog(entry);
    return true;
  }

  /**
   * 某源最近一次成功（ok/partial）同步的水位（毫秒）；没有成功记录返回 null（= 全量扫）。
   * kind 限定同步方式（'db-scan' 读本机 db / 'db-scan-file@<指纹>' 读上传的 db 文件 /
   * 'db-rollup' 与 'db-rollup-file@<指纹>' 是历史日汇总的水位）——各方式的水位只对
   * 各自的数据源有效，不能混用（上传文件可能是其他设备的快照，其水位不能当本机 db 的起点）。
   * 历史值 'sql-import' 已于 1.2.3 停止写入，旧库里的行仍在（只影响审计查询，不影响水位）。
   */
  function getLastSyncWatermark(source, kind) {
    const row = kind
      ? db.prepare(`
          SELECT watermark FROM sync_logs
          WHERE source = ? AND kind = ? AND status IN ('ok', 'partial') AND watermark IS NOT NULL
          ORDER BY id DESC LIMIT 1
        `).get(source, kind)
      : db.prepare(`
          SELECT watermark FROM sync_logs
          WHERE source = ? AND status IN ('ok', 'partial') AND watermark IS NOT NULL
          ORDER BY id DESC LIMIT 1
        `).get(source);
    return row ? row.watermark : null;
  }

  /**
   * 删除某来源的全部用量数据（明细 + 对应 rollup）；返回删除的明细行数。
   * 同时清空该源的 sync_logs（审计 + 水位）：否则删除后 checkCcPending 会
   * 认为记录全部"未同步"（imported 集合已空）→ 弹层又提示可同步 → 用户再点
   * 同步就把数据全导回来了，"删除"形同虚设。
   */
  function deleteBySource(source) {
    let deleted = 0;
    transaction(() => {
      const detail = db.prepare('DELETE FROM usage_requests WHERE source = ?').run(source);
      deleted = Number(detail.changes) || 0;
      db.prepare('DELETE FROM usage_daily_rollups WHERE source = ?').run(source);
      db.prepare('DELETE FROM sync_logs WHERE source = ?').run(source);
    });
    return deleted;
  }

  /**
   * sync_logs 保留期清理：删除 beforeMs 之前的审计行，但**每个 source 保留两行**：
   *   1. 最新一行（MAX(id)）——数据来源卡"最近更新"列要读它；
   *   2. 最近一条 `imported > 0` 的行——"最近同步"列要回溯到"上次真实同步了几条"。
   *
   * 为什么必须是两行：折叠/CC 扫描每 5 分钟一轮，绝大多数是空转（imported = 0）。
   * 若只留最新一行，最新那行一旦是空转 0，历史上所有"有数"的记录都会被删光，
   * 于是 14 天清理后"最近同步"列只能显示 0 条——回溯逻辑（服务端 ORDER BY
   * (imported > 0) DESC）就再也拿不到真值了。两行策略让回溯永远有效。
   *
   * 返回删除行数。
   */
  function pruneSyncLogs(beforeMs) {
    const result = db.prepare(`
      DELETE FROM sync_logs
      WHERE finished_at < ?
        AND id NOT IN (
          SELECT MAX(id) FROM sync_logs GROUP BY source
          UNION
          SELECT MAX(id) FROM sync_logs WHERE imported > 0 GROUP BY source
          UNION
          -- 明细类「有效同步」：每个源保留最近一条真的导入过数据的记录。
          -- 只保护全局 imported>0 的 MAX(id) 是不够的——cc-switch 的 db-rollup 行
          -- （imported = 迁移天数）id 更大，会把真正的 db-scan 导入记录挤掉，
          -- 导致「最近更新/最近同步」查不到"最近一次有数据的那次"（用户实测反馈）。
          SELECT MAX(id) FROM sync_logs
          WHERE imported > 0
            -- 'sql-import' 仅为兼容旧库里的历史审计行而保留（1.2.3 起不再写入）
            AND kind IN ('fold', 'db-scan', 'file-import', 'sql-import')
          GROUP BY source
          UNION
          -- **每个 kind 至少留一条**（按 source+kind 分组）：水位行必须活着。
          -- 水位（getLastSyncWatermark 按 source+kind 精确匹配）一旦被清，下次导入
          -- 就退化成全量；跨设备导入的 kind（db-scan-file@<指纹>）是低频操作，
          -- 更容易 14 天内没有新行而被整段清掉。
          SELECT MAX(id) FROM sync_logs GROUP BY source, kind
        )
    `).run(beforeMs);
    return Number(result.changes) || 0;
  }

  /**
   * 明细定期清理（prune）：删除 day < cutoffDay 的全部明细行，返回删除行数。
   * 只删 usage_requests，不碰 usage_daily_rollups——rollup 是实时增量镜像，
   * 历史统计由它继续承载（清理是"删除"而非 CC 式"归档迁移"）。
   * 逐天删除：每天一次 DELETE（走 day 索引），单次事务体积天然受控，不依赖 DELETE LIMIT。
   */
  function pruneOldRows(cutoffDay) {
    const first = db.prepare('SELECT MIN(day) AS d FROM usage_requests').get().d;
    if (!first || first >= cutoffDay) return 0;
    const stmt = db.prepare('DELETE FROM usage_requests WHERE day = ?');
    const pad = (x) => String(x).padStart(2, '0');
    let day = first;
    let deleted = 0;
    while (day < cutoffDay) {
      deleted += Number(stmt.run(day).changes) || 0;
      const dt = new Date(`${day}T00:00:00`);
      dt.setDate(dt.getDate() + 1);
      day = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
    }
    return deleted;
  }

  /**
   * 最近一次成功清理（kind='prune'）的完成时间（毫秒）；无记录返回 null。
   * 作为 prune 的内存时间闸的持久化源：进程重启后从 sync_logs 恢复，
   * 与 CC 导入的 watermark 同表不同 kind，互不干扰。
   */
  function getLastPruneAt() {
    const row = db.prepare(`
      SELECT finished_at FROM sync_logs
      WHERE kind = 'prune' AND status IN ('ok', 'partial')
      ORDER BY id DESC LIMIT 1
    `).get();
    return row ? row.finished_at : null;
  }

  /** 事务包装：fn 内所有写要么全部提交要么全部回滚。
   *  支持嵌套：已在外层事务内（如 migrateOnce 的 BEGIN IMMEDIATE）时不再 BEGIN，
   *  直接执行 fn——原子性由外层事务保证（SQLite 不支持嵌套 BEGIN）。 */
  let txDepth = 0;
  function transaction(fn) {
    if (txDepth > 0) return fn();
    txDepth += 1;
    db.exec('BEGIN');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      txDepth -= 1;
    }
  }

  /** 事务包装（BEGIN IMMEDIATE 版）：与 transaction() 共用深度计数、支持嵌套。
   *  抢写锁语义：双端同时启动迁移时，后到一方在 BEGIN IMMEDIATE 处等待 busy_timeout（5s）
   *  后抛 BUSY，由调用方 catch 下次重试。 */
  function transactionImmediate(fn) {
    if (txDepth > 0) return fn();
    txDepth += 1;
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      throw error;
    } finally {
      txDepth -= 1;
    }
  }

  /**
   * 一次性迁移执行器（"只执行一次"的硬保证 + 崩溃兜底）：
   *  - 标记存在 → 整段跳过（启动路径上连重活都不做）；
   *  - 外层 BEGIN IMMEDIATE 抢写锁：双端并发只有一个真的跑，另一方双检后跳过；
   *    抢锁失败抛 BUSY——调用方 catch 后下轮再试；
   *  - run() 的数据与标记同一事务提交：崩溃即整体回滚，下次启动重跑；
   *  - run() 内部仍应自带幂等谓词（IS NULL + changes 判定），双保险；
   *  - id 版本化：口径变了要重算时换 'xxx-v2'，不删旧记录（历史可审计）。
   * @returns {{skipped:boolean}} | {{applied:boolean}} & (run() 的返回)
   */
  function migrateOnce(id, run, logger) {
    const seen = () => !!db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(id);
    if (seen()) {
      // 每次启动都会走到这里：一条索引查询（微秒级）即返回，绝不碰日志/明细
      logger?.info?.(`token-monitor: 迁移 ${id} 已执行过，跳过`);
      return { skipped: true };
    }
    return transactionImmediate(() => {
      if (seen()) return { skipped: true }; // 双检：抢锁等待期间对方可能已完成
      const stat = run() || {};
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(id, Date.now());
      logger?.info?.(`token-monitor: 迁移 ${id} 完成`);
      return { applied: true, ...stat };
    });
  }

  return {
    db, dbPath,
    recordUsage, getWatermark, putWatermark, removeWatermark, maxCreatedAt, deleteBySource, transaction,
    migrateOnce,
    recordSyncLog, recordSyncLogIfProgress, getLastSyncWatermark,
    putRollupReplace,
    pruneOldRows, pruneSyncLogs, getLastPruneAt,
    close: () => db.close(),
  };
}
