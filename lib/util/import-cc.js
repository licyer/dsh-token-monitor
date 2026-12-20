/**
 * CC-switch 历史导入器：只读打开 cc-switch.db，把 proxy_request_logs 映射进
 * usage_requests（rollup 由 store.recordUsage 联动 upsert）。
 *
 * - app_type 白名单默认拒绝：未知类型（如 CC 将来支持 DSH）整行跳过，防双算。
 * - 输入口径归一：按 CC 的 input_token_semantics 规则（其 sql_helpers.rs 的
 *   fresh_input_sql）把 input_tokens 统一为"未缓存输入"。
 * - 幂等：record_id = CC 的 request_id，INSERT OR IGNORE；重复导入无副作用。
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { dayOf, getDatabaseSync } from './store.js';
import { APP_RULES, providerOfModel } from './mapping-registry.js';

/** 只接受这些 app_type；新类型（如 dsh）默认跳过。 */
const APP_WHITELIST = new Set(APP_RULES.whitelist);
/**
 * 显式排除的应用：CC 未来支持 DSH 请求统计后，DSH 的日志本插件已自扫入库（source='dsh-logs'），
 * 若 CC 导入也带入 dsh 记录会与自扫数据双算，因此无论白名单如何都排除。
 */
const EXCLUDED_APPS = new Set(APP_RULES.excluded);
/** input_tokens 含缓存的应用（CC sql_helpers.rs 的 CACHE_INCLUSIVE_APP_TYPES）。 */
const CACHE_INCLUSIVE_APPS = new Set(APP_RULES.cacheInclusive);

/** _session / _codex_session / _opencode_session 记录的真实供应商：映射登记表 → pi-ai 反查 → 'unknown'。
 *  反查失败不落 'cc-switch' 兜底（那会伪装成供应商名）；标"未知"让用户人工核对
 *  模型实际归属，核对后补进登记表（或重导）刷新即可。
 *  注：opencode 是客户端（app_type='opencode'），其 provider_id='_opencode_session'，
 *  供应商按模型反查归真实供应商（deepseek/kimi…），不当作独立供应商。 */
function resolveSessionProvider(pricing, model) {
  // 映射登记表优先（MODELS[].provider 是人工确认过的默认归属），
  // 其次 pi-ai 目录反查，最后 unknown（不落 cc-switch 伪装成供应商名）。
  return providerOfModel(model)
    || (pricing && pricing.providerOf && pricing.providerOf(model))
    || 'unknown';
}

/** CC 的 provider 实例 id（UUID 形态，如 0c1712c0-…，非 _session 会话日志标记）：
 *  本质是某供应商的配置实例，模型名可反查真实供应商（deepseek/kimi…），
 *  不能原样落库成 UUID（供应商维度会分裂脏值）。 */
function isUuidProvider(id) {
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

const SEMANTICS_LEGACY = 0;
const SEMANTICS_TOTAL = 1;
const SEMANTICS_FRESH = 2;

/** 十进制字符串（如 '0.000817162'）→ 纳美元整数；9 位小数内精确。 */
export function decimalToNano(text) {
  const s = String(text ?? '').trim();
  if (!s) return 0;
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const [intPart, fracPart = ''] = body.split('.');
  if (!/^\d*$/.test(intPart) || !/^\d*$/.test(fracPart)) return 0;
  const intNano = Number(intPart || '0') * 1e9;
  const fracNano = Number((fracPart + '000000000').slice(0, 9) || '0');
  return (neg ? -1 : 1) * (intNano + fracNano);
}

/** CC 的 input_tokens → 未缓存输入（fresh 语义），对应 fresh_input_sql。 */
function freshInput(row) {
  const input = row.input_tokens || 0;
  const cacheRead = row.cache_read_tokens || 0;
  const cacheWrite = row.cache_creation_tokens || 0;
  const semantics = row.input_token_semantics ?? SEMANTICS_LEGACY;
  if (semantics === SEMANTICS_FRESH) return input;
  if (CACHE_INCLUSIVE_APPS.has(row.app_type)) {
    if (semantics === SEMANTICS_TOTAL && input >= cacheRead + cacheWrite) return input - cacheRead - cacheWrite;
    if (semantics === SEMANTICS_LEGACY && input >= cacheRead) return input - cacheRead;
  }
  return input;
}

/**
 * 轻量探测 CC-switch 是否有未同步记录（DESIGN §11.3 check()）：不读全量、不导入。
 * 增量探测：以 sync_logs 中该源最近一次成功同步的 watermark（created_at 毫秒）为起点，
 * 只统计该时间点之后的记录；无水位记录则全量。已导入集合用 record_id 比对（幂等双保险）。
 * @returns {Array} SyncSource 形状：[]（无 pending）或 [{ source, label, pending }]；库打不开时带 error。
 */
export function checkCcPending(store, ccDbPath) {
  if (!fs.existsSync(ccDbPath)) return [];
  const watermark = store.getLastSyncWatermark('cc-switch', 'db-scan');
  const imported = new Set(
    store.db.prepare("SELECT record_id FROM usage_requests WHERE source = 'cc-switch'").all()
      .map((r) => r.record_id),
  );
  let cc;
  try {
    cc = new (getDatabaseSync())(ccDbPath, { readOnly: true });
  } catch (error) {
    return [{ source: 'cc-switch', label: 'cc-switch', pending: null, error: `无法打开 cc-switch 数据库：${error.message}` }];
  }
  try {
    // 装了但从未使用：库是新的，无 proxy_request_logs 表 → 视为无数据可同步，不报错
    const hasTable = cc.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'proxy_request_logs'").get();
    if (!hasTable) {
      cc.close();
      return [];
    }
    // 只取水位之后的行（毫秒比较；CC created_at 秒级 ×1000 后与水位同单位）
    const rows = watermark
      ? cc.prepare('SELECT request_id FROM proxy_request_logs WHERE created_at * 1000 > ?').all(watermark)
      : cc.prepare('SELECT request_id FROM proxy_request_logs').all();
    cc.close();
    const pending = rows.filter((r) => !imported.has(r.request_id)).length;
    return pending > 0 ? [{ source: 'cc-switch', label: 'cc-switch', pending }] : [];
  } catch (error) {
    cc.close();
    return [{ source: 'cc-switch', label: 'cc-switch', pending: null, error: error.message }];
  }
}

/**
 * 公共行导入（CC 库查询行 → 白名单过滤、口径归一、入库）：白名单过滤、供应商反查、口径归一、入库。
 * rows: [{ request_id, app_type, provider_id, model, session_id, input_tokens,
 *          output_tokens, cache_read_tokens, cache_creation_tokens,
 *          input_token_semantics, total_cost_usd, first_token_ms, created_at }]
 * 就地累加 result.imported / skipped / skippedUnknownApp。
 */
function importRows(store, rows, result, pricing) {
  store.transaction(() => {
    for (const row of rows) {
      if (EXCLUDED_APPS.has(row.app_type)) {
        result.skippedUnknownApp += 1;
        continue;
      }
      if (!APP_WHITELIST.has(row.app_type)) {
        result.skippedUnknownApp += 1;
        continue;
      }
      const createdAt = (Number(row.created_at) || 0) * 1000; // 秒 → 毫秒
      let provider;
      if (row.provider_id === '_session' || row.provider_id === '_codex_session'
        || row.provider_id === '_opencode_session' || isUuidProvider(row.provider_id)) {
        // 源里没有真实 provider（只有会话标记或 UUID 实例）：按模型**补归属**
        // （登记表里 MODELS[].provider 的默认值；查不到就落 unknown）。
        // 这是"补缺"，不是改名——改名只发生在读取期投影。
        provider = resolveSessionProvider(pricing, row.model);
      } else {
        // 真实 provider_id 原样入库（`deepseek-official` 这类旧写法也照存），
        // 读取期由映射登记表投影成规范 id，不在这里改名。
        provider = String(row.provider_id || 'unknown');
      }
      const isNew = store.recordUsage({
        recordId: row.request_id,
        source: 'cc-switch',
        client: row.app_type,
        provider,
        model: row.model || 'unknown',
        sessionId: row.session_id ?? null,
        input: freshInput(row),
        output: Number(row.output_tokens) || 0,
        cacheRead: Number(row.cache_read_tokens) || 0,
        cacheWrite: Number(row.cache_creation_tokens) || 0,
        costNano: decimalToNano(row.total_cost_usd),
        ttftMs: row.first_token_ms === null || row.first_token_ms === undefined ? null : Number(row.first_token_ms),
        day: dayOf(createdAt),
        createdAt,
      });
      // 统计口径（2026-08-20）：只报 imported 与 skippedUnknownApp；
      // 已导入的重复行（主键冲突）静默跳过，不进 skipped（前端不展示，避免误导）
      if (isNew) result.imported += 1;
      else result.skipped += 1;
    }
  });
}


/**
 * CC 历史聚合（usage_daily_rollups）迁移：把 CC 的按天聚合行以"覆盖"语义
 * upsert 进我们的 usage_daily_rollups（source='cc-switch'）。
 *
 * - 增量：kind='db-rollup' 独立水位（date > 上次 MAX(date)），首次无水位 = 全量。
 *   与 db-scan（明细 created_at 毫秒水位）同源不同 kind，互不污染。
 * - 覆盖而非累加：CC rollup 行是"那天已完成聚合"的定格值；同 key 有则覆盖、
 *   无则新增——重复同步 / 明细老化窗口均无副作用（对比明细镜像的累加 upsert）。
 * - 先聚合再写：CC 主键含 provider_id/request_model/pricing_model，我们的主键是
 *   (day, source, client, provider, model)——同一目标 key 可能来自 CC 多行
 *   （如 (date, claude, _session, k3) 与 (date, claude, kimi-coding, k3) 都映射到
 *   (day, claude, kimi-coding, k3)），先按目标 key SUM 合并再写入，防覆盖丢数据。
 * - provider 反查：provider_id 为 _session / _codex_session（CC 会话日志来源标记）
 *   或 UUID 实例时，按模型**补归属**（映射登记表 MODELS[].provider → pi-ai 目录）；
 *   其余 provider_id 原样入库，读取期由映射登记表投影（不在入库阶段改名）。
 * - client = CC 的 app_type 原样搬（2026-08-20 起 rollup 主键纳入 client 维度）。
 * - 口径直搬（接受 CC 语义）：request_count 为 CC 全量计数（含失败请求）；
 *   total_cost_usd 搬值不重算；input_tokens 已是 CC fresh 口径（聚合时归一）；
 *   avg_latency_ms 是总延迟均值（≠我们的 TTFT），>0 时折算进 ttft 累加器，=0 不迁。
 *
 * @returns {{ importedDays: number, errors: string[] }}
 */
/**
 * CC 数据库里的"设备指纹"（上传别的机器的 db 时用来分开水位）。
 *
 * CC 没有 device/install id，但 `session_log_sync.file_path` 记录的是该机
 * 同步过的会话日志绝对路径，天然带「盘符 + 用户目录」：
 *   C:\Users\licy\...   → 本机
 *   C:\Users\18336\...  → 另一台
 * 取出现次数最多的前缀，归一化后 **hash 前 8 位** 作为指纹——
 * 不把用户名落进审计表，改名/换目录也只是换一条水位线，不影响数据。
 * macOS `/Users/x`、Linux `/home/x` 同样覆盖。
 * @returns {string|null} 8 位十六进制；取不到（空表/全是相对路径）返回 null
 */
export function deviceKeyOf(cc) {
  try {
    const rows = cc.prepare('SELECT file_path FROM session_log_sync LIMIT 500').all();
    const counts = new Map();
    for (const r of rows) {
      const m = String(r.file_path || '').match(/^([A-Za-z]:\\Users\\[^\\]+|\/Users\/[^/]+|\/home\/[^/]+)/i);
      if (!m) continue;
      const key = m[1].toLowerCase().replace(/\\/g, '/');
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let best = null;
    let bestN = 0;
    for (const [k, n] of counts) {
      if (n > bestN) { best = k; bestN = n; }
    }
    if (!best) return null;
    return crypto.createHash('sha256').update(best).digest('hex').slice(0, 8);
  } catch {
    return null; // 老版本没有这张表：当作无指纹，退回共享水位
  }
}

/**
 * CC 按天聚合（usage_daily_rollups）迁移。
 *
 * 水位语义（2026-11-17 修正）：**边界日要重取**，即 `date >= 上次最大日期`。
 * 原因：那一天的 `request_count` 是整天的累计值，同步当时可能还没结束——当天之后
 * 又产生的请求只有重取整天才拿得到；写入是覆盖语义（同 key 以本次为准），
 * 所以重取边界日不会翻倍。
 *
 * @param {object} [opts] `{ full: true, deviceKey }`：上传 db 文件时用。
 *   - 水位键换成 **按设备分开** 的 kind：`db-rollup-file@<指纹>`（无指纹则 `db-rollup-file`）；
 *     本机的 `db-rollup` 水位完全不受影响，对方的历史也不会被本机水位截断。
 *   - 仍然写水位：同一台设备下次再导入 = 增量；不同设备各走各的线。
 *   - 数据行也按设备分开：导入别的设备时 `session_id = 'dev-<指纹>'`（见下）；
 *     本机同步仍是 `''`。读取时 SUM 即"跨设备叠加"，且同设备重复导入只覆盖自己那行。
 */
export function importCcRollups(store, cc, pricing, opts) {
  const full = !!(opts && opts.full);
  const deviceKey = (opts && opts.deviceKey) || null;
  const kind = full ? (deviceKey ? `db-rollup-file@${deviceKey}` : 'db-rollup-file') : 'db-rollup';
  // 汇总行的设备标识：**只有导入别的设备的 db 文件才带**（本机同步保持 ''，
  // 这样升级前后单机数据完全一致）。用 session_id 承载是因为它本来就在主键里，
  // 不需要改表；CC 没有会话概念，'dev-' 前缀避免与真实 session_id 混淆。
  const rollupSession = full && deviceKey ? `dev-${deviceKey}` : '';
  const result = { importedDays: 0, errors: [] };
  const wm = store.getLastSyncWatermark('cc-switch', kind);
  const dateFrom = wm ? dayOf(wm) : null; // 水位毫秒 → 本地日期；null = 全量
  const baseSql = `
    SELECT date, app_type, provider_id, model, request_count,
           input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
           total_cost_usd, avg_latency_ms
    FROM usage_daily_rollups
  `;
  const rows = dateFrom
    ? cc.prepare(`${baseSql} WHERE date >= ?`).all(dateFrom)
    : cc.prepare(baseSql).all();

  if (!rows.length) return result;
  // 水位推进覆盖所有源行（包括稍后跳过的行），避免只含 DSH 行的日期被反复重扫。
  let maxDate = null;
  for (const r of rows) {
    if (!maxDate || r.date > maxDate) maxDate = r.date;
  }

  // 先按目标 key (day, client, provider, model) 聚合：CC 的 provider_id /
  // request_model / pricing_model 维度比我们的主键多，同一目标 key 可能来自多行
  const groups = new Map();
  const keyOf = (day, client, provider, model) => `${day}\u0000${client}\u0000${provider}\u0000${model}`;
  for (const r of rows) {
    // cc-switch 也采集 DSH 流量；DSH 已由本插件自扫 dsh-logs，汇总导入必须排除，防双算。
    if (EXCLUDED_APPS.has(r.app_type)) continue;
    let provider;
    if (r.provider_id === '_session' || r.provider_id === '_codex_session'
      || r.provider_id === '_opencode_session' || isUuidProvider(r.provider_id)) {
      // 源里没有真实 provider：按模型补归属（补缺，不改名）
      provider = resolveSessionProvider(pricing, r.model);
    } else {
      // 真实 provider_id 原样入库，读取期投影
      provider = String(r.provider_id || 'unknown');
    }
    const client = r.app_type || 'unknown';
    const model = r.model || 'unknown';
    const rc = Number(r.request_count) || 0;
    const avg = Number(r.avg_latency_ms) || 0;
    const key = keyOf(r.date, client, provider, model);
    let g = groups.get(key);
    if (!g) {
      g = {
        day: r.date, client, provider, model,
        requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
        costNano: 0, ttftSum: 0, ttftCount: 0,
      };
      groups.set(key, g);
    }
    g.requests += rc;
    g.input += Number(r.input_tokens) || 0;
    g.output += Number(r.output_tokens) || 0;
    g.cacheRead += Number(r.cache_read_tokens) || 0;
    g.cacheWrite += Number(r.cache_creation_tokens) || 0;
    g.costNano += decimalToNano(r.total_cost_usd);
    if (avg > 0) {
      // 加权合并（不同 provider_id 变体可能各自有延迟均值）
      g.ttftSum += Math.round(avg * rc);
      g.ttftCount += rc;
    }
  }

  store.transaction(() => {
    for (const g of groups.values()) {
      store.putRollupReplace({
        day: g.day,
        source: 'cc-switch',
        client: g.client,
        provider: g.provider,
        model: g.model,
        // 本机 = ''，导入别的设备 = 'dev-<指纹>'：两行并存，读取 SUM 即叠加
        sessionId: rollupSession,
        requests: g.requests,
        input: g.input,
        output: g.output,
        cacheRead: g.cacheRead,
        cacheWrite: g.cacheWrite,
        costNano: g.costNano,
        unpriced: 0, // CC 行均有 total_cost_usd，视为已定价
        ttftSum: g.ttftSum,
        ttftCount: g.ttftCount,
      });
      result.importedDays += 1;
    }
  });

  // 审计 + 水位推进（watermark = 本次最大 date 的本地午夜毫秒，getLastSyncWatermark 按 kind 过滤）。
  // full 模式用**按设备分开**的 kind（db-rollup-file@指纹），所以水位可以照写：
  // 同一台设备下次导入走增量，不同设备互不干扰；本机 db-rollup 水位不受影响。
  const startedAt = Date.now();
  store.recordSyncLogIfProgress({
    source: 'cc-switch', kind, startedAt,
    finishedAt: Date.now(), status: result.errors.length ? 'partial' : 'ok',
    imported: result.importedDays, // 语义为"迁移的天数"，审计用
    skipped: 0, skippedUnknownApp: 0,
    watermark: maxDate ? Date.parse(`${maxDate}T00:00:00`) : null,
    filesScanned: full ? 1 : 0, errors: result.errors,
  });
  return result;
}

/** 清掉旧版 cc-switch 汇总导入误收的 DSH 行（与 dsh-logs 自扫双算）。 */
export function removeCcSwitchDshDuplicates(store) {
  const requests = store.db.prepare(
    "DELETE FROM usage_requests WHERE source = 'cc-switch' AND client = 'dsh'",
  ).run();
  const rollups = store.db.prepare(
    "DELETE FROM usage_daily_rollups WHERE source = 'cc-switch' AND client = 'dsh'",
  ).run();
  return { requests: Number(requests.changes) || 0, rollups: Number(rollups.changes) || 0 };
}

/**
 * 取**本机** CC 库的设备指纹（只读打开；不存在/读不到返回 null）。
 * 用来判断"用户上传的是不是自己这台机器的文件"——是的话直接跳过，
 * 否则汇总行会多出一条 `dev-<自己>`，与本机 '' 行同时被 SUM，等于算两遍。
 * @param {string} [localCcPath] 本机 cc-switch.db 路径
 * @returns {string|null}
 */
function deviceKeyOfLocal(localCcPath) {
  if (!localCcPath || !fs.existsSync(localCcPath)) return null;
  let db;
  try {
    db = new (getDatabaseSync())(localCcPath, { readOnly: true });
    return deviceKeyOf(db);
  } catch {
    return null;
  } finally {
    try { if (db) db.close(); } catch { /* 关闭失败无影响 */ }
  }
}

/**
 * 导入一个 cc-switch 数据库（本机自动同步，或用户上传别的机器的 db 文件）。
 *
 * @param {object} [opts] `{ full: true, localCcPath }`：上传文件模式。
 *   数据侧忽略本机水位（文件是别人机器的快照，用本机水位过滤会把它的历史整段跳掉），
 *   但会按**设备指纹**分出一条独立水位线（kind 后缀 `@<指纹>`）：
 *   同一台设备再次导入是增量，不同设备各走各线。
 *   明细按 record_id 幂等、汇总按 key（含设备标识）覆盖，重复导入安全。
 *   `localCcPath` 用于识别"上传的是本机自己的库"，命中则整体跳过（避免汇总算两遍）。
 */
export function importCcSwitch(store, ccDbPath, logger, pricing, opts) {
  const full = !!(opts && opts.full);
  if (!fs.existsSync(ccDbPath)) {
    return { error: `未找到 cc-switch 数据库：${ccDbPath}` };
  }
  const result = { imported: 0, skipped: 0, skippedUnknownApp: 0, filesScanned: 1, errors: [] };
  const startedAt = Date.now();

  let cc;
  try {
    cc = new (getDatabaseSync())(ccDbPath, { readOnly: true });
  } catch (error) {
    return { error: `打开 cc-switch 数据库失败：${error.message}` };
  }

  // 上传文件模式：按该库的"用户目录指纹"分水位（kind 后缀 @<指纹>），
  // 本机 db-scan 水位不受影响；同一台设备再导 = 增量，不同设备互不干扰。
  const deviceKey = full ? deviceKeyOf(cc) : null;

  // 上传的其实是**本机自己的** db 文件（指纹与本机 CC 库一致）：
  // 明细按 record_id 幂等不会重复，但汇总行会多出一条 `dev-<自己>`（本机行是 ''），
  // 读取 SUM 时等于把同一天算两遍。这种情况直接跳过，返回 sameDevice 由前端提示。
  if (full && deviceKey) {
    const localKey = deviceKeyOfLocal(opts && opts.localCcPath);
    if (localKey && localKey === deviceKey) {
      cc.close();
      return {
        sameDevice: true,
        imported: 0, skipped: 0, skippedUnknownApp: 0, rollupDays: 0, filesScanned: 1, errors: [],
      };
    }
  }

  const scanKind = full ? (deviceKey ? `db-scan-file@${deviceKey}` : 'db-scan-file') : 'db-scan';
  // 增量起点：该 kind 上次同步的水位（毫秒）；无记录 = 全量
  const watermark = store.getLastSyncWatermark('cc-switch', scanKind);

  try {
    const baseSql = `
      SELECT request_id, app_type, provider_id, model, session_id,
             input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
             input_token_semantics, total_cost_usd, first_token_ms, created_at
      FROM proxy_request_logs
    `;
    const rows = watermark
      ? cc.prepare(baseSql + ' WHERE created_at * 1000 > ?').all(watermark)
      : cc.prepare(baseSql).all();

    importRows(store, rows, result, pricing);
    // 水位 = 本次读取行中的最大 created_at（毫秒）；有增量读取才推进，避免空跑覆盖水位
    let nextWatermark = watermark;
    for (const row of rows) {
      const ms = (Number(row.created_at) || 0) * 1000;
      if (nextWatermark === null || ms > nextWatermark) nextWatermark = ms;
    }
    if (nextWatermark === null && rows.length > 0) nextWatermark = 0;
    store.recordSyncLogIfProgress({
      source: 'cc-switch',
      kind: scanKind,
      startedAt,
      finishedAt: Date.now(),
      status: result.errors.length ? 'partial' : 'ok',
      imported: result.imported,
      skipped: result.skipped,
      skippedUnknownApp: result.skippedUnknownApp,
      watermark: nextWatermark,
      filesScanned: result.filesScanned,
      errors: result.errors,
    });

    // CC 历史聚合（usage_daily_rollups）迁移：独立失败不影响明细结果
    // （聚合行走 db-rollup 水位 + 覆盖 upsert，见 importCcRollups）
    try {
      const rollup = importCcRollups(store, cc, pricing, { full, deviceKey });
      result.rollupDays = rollup.importedDays;
      if (rollup.errors.length > 0) {
        result.errors.push(...rollup.errors.map((e) => `rollup 迁移：${e}`));
      }
    } catch (error) {
      result.rollupDays = 0;
      result.errors.push(`rollup 迁移失败：${error.message}`);
      store.recordSyncLog({
        source: 'cc-switch',
        kind: full ? (deviceKey ? `db-rollup-file@${deviceKey}` : 'db-rollup-file') : 'db-rollup',
        startedAt: Date.now(),
        finishedAt: Date.now(), status: 'failed',
        imported: 0, skipped: 0, skippedUnknownApp: 0,
        watermark: null, filesScanned: 0, errors: [error.message],
      });
    }
  } catch (error) {
    result.errors.push(error.message);
    store.recordSyncLog({
      source: 'cc-switch', kind: 'db-scan', startedAt,
      finishedAt: Date.now(), status: 'failed',
      imported: result.imported, skipped: result.skipped,
      skippedUnknownApp: result.skippedUnknownApp,
      watermark: null, filesScanned: result.filesScanned, errors: [error.message],
    });
    logger?.warn?.(`token-monitor: CC 导入失败：${error.message}`);
  } finally {
    cc.close();
  }

  return result;
}
