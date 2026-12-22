/**
 * dsh-token-monitor — 服务端。
 *
 * 在 ctx.webServer 上注册一个精确路由 `GET /token-monitor/overview`，
 * 聚合各大模型供应商的余量信息（账户余额 / 订阅额度），客户端的头部
 * 组件周期性拉取。抓取在 Host 进程内进行：凭证不离开 Host，浏览器也无
 * 跨域问题。
 *
 * 供应商抓取器是配置驱动的：cordis.yml 里本行的 config 可以覆盖
 * `cacheMs`、`kimi.url`、`deepseek.url`，无需改代码即可校准端点。
 * 每个供应商返回统一形状：
 *   { id, label, kind, ok, headline?, metrics?, error?, endpoint?, raw? }
 * raw 是截断后的原始响应（至多 4KB），用于在线校准解析规则。
 */

export const name = 'token-monitor';
export const inject = ['webServer'];

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadPricing, seedModelPrices, syncBuiltinPrices, backfillCosts, p4ToYuan, yuanToP4 } from './util/pricing.js';
import { versionInfo, upgradePlugin, upgradeProgressSnapshot } from './util/market-upgrade.js';
import { VALID_UNTIL_OPEN } from './util/store.js';
import { openUsageStore, dayOf } from './util/store.js';
import { rangeFromQuery } from './util/window.js';
import { foldAllSessions, backfillDuration } from './util/fold.js';
/** 插件版本（package.json）：随 usage/sources 下发，用量页底部显示。 */
let PLUGIN_VERSION = '';
try {
  PLUGIN_VERSION = JSON.parse(
    fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
  ).version || '';
} catch { /* package.json 缺失/损坏：空版本号，前端不显示版本，不影响插件加载 */ }
import { importCcSwitch, checkCcPending, removeCcSwitchDshDuplicates } from './util/import-cc.js';
import { exportDshUsage, importDshUsage, exportFileName } from './util/import-dsh.js';
import { fetchJson, errorText, setHttpDiagnosticLogger } from './util/http.js';
import { isTrustedRequest, readBody, BODY_TOO_LARGE, resolveTrustedHosts } from './util/http-guard.js';
import {
  credentialFilePath, readStoredCredential,
  saveStoredCredential, deleteStoredCredential, describeStoredCredential,
} from './util/credential-store.js';
import {
  aliyunOAuthEnabledForProvider, aliyunOAuthSiteForProvider,
  cancelAliyunOAuth, clearAliyunAccessKeyAccounts, clearAliyunOAuthAccounts,
  describeAliyunCredential, disposeAliyunOAuth, migrateLegacyAliyunCredentials,
  pollAliyunOAuth, saveAliyunAccessKey, startAliyunOAuth,
} from './util/oauth/aliyun-oauth.js';
import { FETCHERS } from './util/fetchers/fetcher-registry.js';
import { checkinWorkBuddy2Api, clearWorkBuddy2ApiCache } from './util/fetchers/workbuddy2api-quota.js';
import { resolveHostRoutes, usageProviderId } from './util/fetchers/host-routes.js';
import {
  canonicalProvider, canonicalModel, vendorOfProvider, vendorOfModel,
  labelOfProvider, labelOfVendor, labelOfModel, labelOfClient, resolveLabel,
  vendorSortRank,
  VENDORS, PROVIDERS, CLIENTS, MODELS,
} from './util/mapping-registry.js';

const ROUTE_PATH = '/token-monitor/overview';
const DEFAULT_CACHE_MS = 60_000;
const MIN_CACHE_MS = 5_000;
/** 失败结果的最短缓存：网络瞬时故障只影响几秒，而不是整个 cacheMs（默认 60s）。 */
const FAILED_CACHE_MS = 5_000;
const FOLD_INTERVAL_MS = 300_000; // 用量采集折叠周期（毫秒）；固定内置 5 分钟，不再作为 config 暴露
/** 已用真实响应验证过的提供方（设置页"是否验证"列数据源；其余为待真实 key 校准）。
 *  收录门槛 = 有真实 key 的实测证据（维护者长期运行观测，或贡献者跑通完整解析链路）：
 *  - deepseek-account：DSH 桌面端账号渠道，长期实测余额正常（2026-10-16 复核 5.86 CNY）；
 *  - glm-code-plan：一条覆盖两种接入（DSH 原生路由与 pi-ai 渠道 zai-coding-cn，
 *    后者已归一到它），PR #11 以真实 key 实测通过（success:true + code:200 + 毫秒 nextResetTime）；
 *  - aliyun-bailian：真实阿里云 AccessKey 实测 QueryAccountBalance 成功（2026-12-20）；
 *  - qwen-token-plan*：真实阿里云 AccessKey 实测个人版 Credits 额度成功（2026-12-20）；团队版未单独验证；
 *  - magpie：真实本地 Magpie 网关响应实测通过（2026-12-19）；
 *  - workbuddy2api：真实本地 WorkBuddy2API 管理接口实测 credits 成功（2026-12-20，remaining=2100）；
 *  - zai（国际站 api.z.ai）仍无真实 key 证据，保持待验证。 */
const VERIFIED_PROVIDERS = new Set([
  'kimi-coding', 'moonshotai-cn', 'deepseek', 'deepseek-account',
  'opencode-go', 'commandcode', 'openrouter', 'glm-code-plan', 'chatgpt-codex',
  // skyapi：以真实中转站 key 实测通过（quota.remaining / usage.total 均可用）
  'skyapi',
  'aliyun-bailian',
  'qwen-token-plan-cn', 'qwen-token-plan',
  'qwen-token-plan-individual-cn', 'qwen-token-plan-individual',
  'magpie',
  'workbuddy2api',
]);

/** 展示排序的置顶权重：DeepSeek Account（存在时）→ DeepSeek → 其余按 id 首字母。
 *  用于 overview"全部提供方"与设置页适配表，保证两处顺序一致。 */
const pinRank = (id) => (id === 'deepseek-account' ? 0 : id === 'deepseek' ? 1 : 2);



/* ---------------------------- 插件本体 ---------------------------- */

export function apply(ctx, config = {}) {
  const cacheMs = typeof config.cacheMs === 'number' && config.cacheMs >= MIN_CACHE_MS
    ? config.cacheMs
    : DEFAULT_CACHE_MS;
  const providerConfig = (config.providers && typeof config.providers === 'object') ? config.providers : {};

  // 抓取器不再把原始响应下发给前端，排障统一走服务端日志：非 2xx / 非 JSON 的响应体
  // 由 http.js 截断后写入宿主日志（不记请求头，凭证不会落盘）。
  setHttpDiagnosticLogger(ctx.logger);

  const cache = new Map(); // id -> { at, payload }
  const inflight = new Map(); // id -> Promise<payload>
  let workbuddyCheckinBusy = false;

  /* ---------- 路由来源校验（Host / Origin，见 util/http-guard.js） ----------
   * 本插件的路由由 DSH 的 webServer 直接分发，宿主不做任何来源校验，而这些接口
   * 会执行命令（/upgrade）、读写本地数据（/import、/export）。所以每个 handler 进来
   * 先过一道：Host 必须是 loopback 或宿主给的 trustedHosts，非只读方法再校验 Origin。
   * trustedHosts 来自 DSH 0.3+ 的 webStartup（显式 --trusted-host + 监听器绑定 IP），
   * 旧版 DSH 回退 webRuntime；服务缺失时只信 loopback——启动早期拿不到就下次再取，
   * 不做永久缓存。 */
  let trustedHostsCache = [];
  function pluginTrustedHosts() {
    if (trustedHostsCache.length) return trustedHostsCache;
    trustedHostsCache = resolveTrustedHosts(ctx);
    return trustedHostsCache;
  }
  /** 未通过来源校验时的统一拒绝（403，不区分原因，避免给探测者提供信息）。 */
  function denyUntrusted(req, res) {
    // 降级开关：宿主没给 trustedHosts（老版本无 webRuntime）且绑的是 0.0.0.0（LAN 模式）
    // → 只信 IP 字面量 Host，避免把局域网访问整体挡死（详见 util/http-guard.js）。
    let allowIpLiteralHost = false;
    if (!pluginTrustedHosts().length) {
      try {
        const ws = ctx.get('webServer');
        allowIpLiteralHost = !!(ws && ws.host === '0.0.0.0');
      } catch { allowIpLiteralHost = false; }
    }
    if (isTrustedRequest(req, pluginTrustedHosts(), { allowIpLiteralHost })) return false;
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return true;
  }

  /* ---------- USD→CNY 汇率（启动拉取 + 每天 8 点更新，内存缓存不入库） ----------
   * 实时源：open.er-api.com（免费、无 key、约每小时更新）；失败用默认 7.2 兜底。
   * 时间闸：成功闸 24h（距上次成功不足 24h 不重拉；到点且本地时间 ≥ 8:00 才更新）；
   * 失败闸 1h（距上次失败不足 1h 不重试——断网时后台不白耗请求）。
   * 调用方不 await（fire-and-forget）：请求路径永远秒回，汇率用内存现值。 */
  const DEFAULT_USD_CNY = 7.2;
  const RATE_UPDATE_MS = 86_400_000; // 成功闸：24h
  const RATE_FAIL_MS = 3_600_000;    // 失败闸：1h（断网时抑制重试）
  const RATE_URL = 'https://open.er-api.com/v6/latest/USD';
  let usdCnyRate = DEFAULT_USD_CNY;
  let rateFetchedAt = 0;
  let lastRateAt = 0;     // 上次成功更新时刻
  let rateFailedAt = 0;   // 上次失败时刻

  async function refreshUsdCnyRate() {
    const now = Date.now();
    if (lastRateAt && now - lastRateAt < RATE_UPDATE_MS) return;   // 成功闸
    if (rateFailedAt && now - rateFailedAt < RATE_FAIL_MS) return; // 失败闸
    // 每天 8 点后更新：距上次 ≥24h 且本地时间 ≥ 8:00（或从未拉过）
    const h = new Date(now).getHours();
    if (lastRateAt && h < 8) return;
    try {
      const res = await fetchJson(RATE_URL);
      const cny = res && res.ok && res.data && res.data.rates && Number(res.data.rates.CNY);
      if (isFinite(cny) && cny > 0) {
        usdCnyRate = cny;
        lastRateAt = now;
        rateFailedAt = 0; // 成功清失败闸
        rateFetchedAt = now;
        ctx.logger.info(`token-monitor: 汇率已更新 USD/CNY=${cny}`);
      } else {
        rateFailedAt = now;
        ctx.logger.warn('token-monitor: 汇率接口返回异常，保留现值');
      }
    } catch (error) {
      rateFailedAt = now; // 失败推进失败闸：1h 内不再重试
      ctx.logger.warn(`token-monitor: 汇率拉取失败：${errorText(error)}，保留现值 ${usdCnyRate}`);
    }
  }

  /**
   * 统一分发：路由 id → 抓取器。
   *  - 已登记在 FETCHERS 的（官方提供方）：直接用；
   *  - 未登记的（用户自定义命名的中转站）：按 baseURL 的 host 投影到规范 id（见 host-routes.js）。
   * 返回 null 表示"确实未适配"。
   */
const TOKEN_PLAN_ROUTE_FETCHERS = {
  'qwen-token-plan-cn': 'qwen-token-plan-cn',
  'qwen-token-plan-individual-cn': 'qwen-token-plan-cn',
  'qwen-token-plan': 'qwen-token-plan',
  'qwen-token-plan-individual': 'qwen-token-plan',
};

function dispatchFor(rawId, hostRoutes) {
  // Token Plan 按 DSH 的每条模型配置分别展示，不把个人版/团队版/自定义路由归并。
  // 展示用的 providerId 保留路由原 ID，抓取器仍按站点复用。
  const tokenPlanFetcherId = TOKEN_PLAN_ROUTE_FETCHERS[rawId];
  if (tokenPlanFetcherId && FETCHERS[tokenPlanFetcherId]) {
    return {
      id: rawId,
      override: {
        fetcher: FETCHERS[tokenPlanFetcherId],
        config: { providerId: rawId },
      },
    };
  }
  const pid = canonicalProvider(rawId);
  if (pid && FETCHERS[pid]) {
    if (pid === 'workbuddy2api') {
      const routeCfg = routeConfigFor(rawId);
      return {
        id: pid,
        override: routeCfg.baseURL ? { config: { baseURL: routeCfg.baseURL } } : {},
      };
    }
    return { id: pid, override: {} };
  }
  const byHost = hostRoutes.get(rawId);
  if (byHost && FETCHERS[byHost.canonical]) {
    return {
      id: rawId,
      override: {
        fetcher: FETCHERS[byHost.canonical],
        config: { providerId: rawId, credentialRef: byHost.credentialRef || undefined },
      },
    };
  }
  // Magpie 本地网关：路由 id 固定为 magpie / magpie-responses / magpie-anthropic，
  // 或 apiKeyEnv 为 MAGPIE_GATEWAY_KEY（用户改了配置由用户负责）。
  // 归并到规范 providerId 'magpie'，地址取该路由的 baseURL。
  const routeCfg = routeConfigFor(rawId);
  if (isMagpieRoute(rawId, routeCfg)) {
    return {
      id: 'magpie',
      override: {
        fetcher: FETCHERS.magpie,
        config: {
          providerId: 'magpie',
          baseURL: routeCfg.baseURL,
          credentialRef: routeCfg.apiKeyEnv || 'MAGPIE_GATEWAY_KEY',
        },
      },
    };
  }
  return null;
}

/** DSH 内置 Provider 的默认 Base URL（配置里没写 baseURL 时使用）。 */
function defaultProviderBaseURL(rawId) {
  try {
    const llm = ctx.get('llm');
    if (llm && typeof llm.listConfigurableProviders === 'function') {
      const entries = llm.listConfigurableProviders();
      if (Array.isArray(entries)) {
        const entry = entries.find((item) => item && item.provider === rawId);
        if (entry && typeof entry.defaultBaseURL === 'string' && entry.defaultBaseURL.trim()) {
          return entry.defaultBaseURL.trim();
        }
      }
    }
  } catch { /* 宿主没有 provider 目录：回退到空 */ }
  return '';
}

/** 读 DSH llm-pi-ai 里某条路由的配置（baseURL / apiKeyEnv）。 */
function routeConfigFor(rawId) {
  try {
    const loader = ctx.get('loader') || ctx.loader;
    if (!loader || typeof loader.entries !== 'function') return {};
    for (const entry of loader.entries()) {
      const options = entry && entry.options;
      if (!options || options.disabled) continue;
      if (typeof options.name !== 'string' || !/dsh-llm-pi-ai$/.test(options.name)) continue;
      const providers = options.config && options.config.providers;
      if (!providers || typeof providers !== 'object') continue;
      const profile = providers[rawId];
      if (!profile || typeof profile !== 'object') continue;
      const configuredBaseURL = typeof profile.baseURL === 'string' ? profile.baseURL.trim() : '';
      return {
        baseURL: configuredBaseURL || defaultProviderBaseURL(rawId),
        apiKeyEnv: typeof profile.apiKeyEnv === 'string' ? profile.apiKeyEnv.trim() : '',
      };
    }
  } catch { /* 配置读不到：按未适配处理 */ }
  const fallbackBaseURL = defaultProviderBaseURL(rawId);
  return fallbackBaseURL ? { baseURL: fallbackBaseURL, apiKeyEnv: '' } : {};
}

/** 是否 Magpie 网关路由：默认 id 或默认 key 环境变量名（用户改名由用户负责）。 */
function isMagpieRoute(rawId, routeCfg) {
  // 官方 internal/agent/dsh.go 的 dshKinds / dshByPrefix / dshGroupsKey：
  // 默认协议路由（含 gemini）、magpie-by-<provider>[--<protocol>]、routing-groups。
  const MAGPIE_ROUTE_IDS = new Set(['magpie', 'magpie-responses', 'magpie-anthropic', 'magpie-gemini', 'routing-groups']);
  if (MAGPIE_ROUTE_IDS.has(rawId) || (typeof rawId === 'string' && rawId.startsWith('magpie-by-'))) return true;
  return routeCfg.apiKeyEnv === 'MAGPIE_GATEWAY_KEY';
}

  /**
   * 展示名：**以用户自己的命名为准**（不归并到规范名）。
   * 顺序：DSH 里该路由的 displayName → 映射登记表里的名字（官方提供方） → 路由 id。
   */
  function labelFor(providerId, hostRoutes) {
    const byHost = hostRoutes.get(providerId);
    if (byHost && byHost.displayName) return byHost.displayName;
    if (byHost && ['qwen-token-plan-cn', 'qwen-token-plan', 'glm-code-plan', 'zai'].includes(byHost.canonical)) {
      const canonicalMeta = providerMap[byHost.canonical];
      if (canonicalMeta && canonicalMeta.provider_name) return canonicalMeta.provider_name;
    }
    const m = providerMap[providerId];
    return (m && m.provider_name) || providerId;
  }

async function providerOverview(id, force, override = {}) {
    const cached = cache.get(id);
    // 成功（以及"未配置凭证/未适配"这类稳定态）照旧按 cacheMs 缓存；其余失败态
    // （凭证被拒/请求失败/无有效数据）只按 FAILED_CACHE_MS 缓存：一次网络抖动不再把
    // 「查询失败」钉在界面上整整一分钟，下一轮轮询就能自愈。
    // force=true（手动刷新）跳过缓存直接抓：否则点刷新按钮拿到的还是缓存里的旧数据
  const stable = (p) => {
    if (Array.isArray(p)) return p.length > 0 && p.every((x) => x && (x.status === 1 || x.status === 2 || x.status === 3));
    return p && (p.status === 1 || p.status === 2 || p.status === 3);
  };
    const ttl = cached && cached.payload && !stable(cached.payload)
      ? Math.min(cacheMs, FAILED_CACHE_MS)
      : cacheMs;
    if (!force && cached && Date.now() - cached.at < ttl) return cached.payload;
    if (inflight.has(id)) return inflight.get(id);
    const task = (async () => {
    try {
      const fetcher = override.fetcher || FETCHERS[id];
      const payload = await fetcher(ctx, { ...(providerConfig[id] || {}), ...(override.config || {}) }, { force });
      cache.set(id, { at: Date.now(), payload });
      return payload;
    } catch (error) {
      // 抓取器抛错：按"请求失败"兜底，不伪造数据
      return { providerId: id, billingType: 'quota', status: 5, message: errorText(error) };
    } finally {
      inflight.delete(id);
    }
  })();
  inflight.set(id, task);
  return task;
}

/** 把一次抓取的结果规范成"快照数组"：普通抓取器返回单个对象 → [对象]；mixed 已返回数组。 */
function toSnapshotList(payload) {
  if (Array.isArray(payload)) return payload.filter((p) => p && typeof p === 'object');
  return payload && typeof payload === 'object' ? [payload] : [];
}

  async function overview(force) {
    // 提供方列表以「用户配置并激活的提供方」为准（ctx.llm.listProviders）：
    // llm-pi-ai 只为配置里存在的 provider 注册 adapter，与 key 无关、与抓取器注册表无关。
    // 配置几个显示几个；已适配的抓余量（key 缺失仍显示"未配置"文案），未适配的占位提示。
    const llm = ctx.get('llm');
    const routes = (llm && typeof llm.listProviders === 'function') ? llm.listProviders() : [];
    // DeepSeek 账号渠道（deepseek-account）只在桌面端展示：桌面宿主是 Electron
    // （主进程带 process.versions.electron，官方 dsh-tool-fs-search 等同样以此判别）；
    // web 宿主是纯 Node，该渠道余额/充值入口只在桌面版有意义，web 端屏蔽。
    const isDesktopHost = !!(process.versions && process.versions.electron);
    // 中转站这类路由 id 由用户自己起名（每人不同），不能按 id 匹配：
    // 读 DSH loader 里 llm-pi-ai 的 providers，按 baseURL 的 host 投影到规范 providerId
    // （映射表见 mapping-registry 的 PROVIDER_HOSTS，支持多家）。
    const hostRoutes = resolveHostRoutes(ctx);
    // 并行抓取所有已适配提供方：刷新时间 = 最慢一家，而非串行总和（配置多了才不拖慢徽标）。
    // providerOverview 内部有 60s 缓存 + 单飞，本身不抛异常；这里再包一层兜底防意外 throw。
    const settled = await Promise.all(routes.map(async (route) => {
      const rawId = route && route.id;
      if (!rawId) return null;
      if (rawId === 'deepseek-account' && !isDesktopHost) return null;
      // 统一分发：官方提供方按 id（含别名），自定义命名的中转站按 baseURL 的 host
      const dispatch = dispatchFor(rawId, hostRoutes);
      if (dispatch) {
        try {
          return await providerOverview(dispatch.id, force, dispatch.override);
        } catch (error) {
          return { providerId: dispatch.id, billingType: 'quota', status: 5, message: errorText(error) };
        }
      }
      // 已配置但未适配：status 3（前端显示"插件未适配，敬请期待"）
      const unadaptedConfig = routeConfigFor(rawId);
      return {
        providerId: rawId, billingType: 'quota', status: 3,
        ...(unadaptedConfig.baseURL ? { baseURL: unadaptedConfig.baseURL } : {}),
      };
    }));
    // 抓取器结果统一成快照列表：单个快照 → [快照]；mixed（如 Magpie）本来返回多条。
    const providers = settled.flatMap((x) => toSnapshotList(x));
    // 同一提供方的多条 DSH 路由归一后可能撞 id（如 zai-coding-cn 与 glm-code-plan 同打
    // 一个官方端点、已归一为一条）：按 providerId 去重，优先保留抓到数据的那条，避免重复卡片。
    // 例外：同一 providerId 下带不同 displayLabel 的多条快照（如 Magpie 的订阅/余额条目）
    // 要全部保留，按「providerId + displayLabel」区分。
    const byId = new Map();
    for (const p of providers) {
      const dedupKey = p.displayLabel ? p.providerId + '\u0000' + p.displayLabel : p.providerId;
      const prev = byId.get(dedupKey);
      if (!prev) { byId.set(dedupKey, p); continue; }
      // 1 = 成功；2/3 为稳定态（未配置/未适配），其余为失败态
      const rank = (x) => (x.status === 1 ? 0 : x.status === 2 || x.status === 3 ? 1 : 2);
      if (rank(p) < rank(prev)) byId.set(dedupKey, p);
    }
    // 不做跨路由合并：用户给路由起什么名，就是一个独立的提供方
    // （想让两个名字合成一家，由用户自己删掉多余的路由配置）。
    const uniq = Array.from(byId.values());
    // 注入展示元数据（快照只带数据，名称来自 provider_mappings）：
    // label = 映射表里的提供方名，缺省回退到 providerId。
    for (const p of uniq) {
      p.label = p.displayLabel || labelFor(p.providerId, hostRoutes);
    }
    // 多条快照（同 providerId 不同 displayLabel，如 Magpie 的订阅/余额/错误条目）
    // 合并成一条「provider 条目」：base 取第一条，snapshots 带全量，前端据此渲染同一张卡。
    const grouped = new Map();
    for (const p of uniq) {
      const g = grouped.get(p.providerId);
      if (!g) { grouped.set(p.providerId, [p]); continue; }
      g.push(p);
    }
    // 展示排序：DeepSeek Account（存在时）置顶 → DeepSeek → 其余按提供方 id 首字母排序
    uniq.sort((a, b) => {
      const ra = pinRank(a.providerId);
      const rb = pinRank(b.providerId);
      if (ra !== rb) return ra - rb;
      return String(a.providerId).localeCompare(String(b.providerId), 'zh');
    });
    const merged = [];
    for (const p of uniq) {
      const list = grouped.get(p.providerId);
      if (list.length === 1) merged.push(list[0]);
      else if (!merged.some((m) => m.providerId === p.providerId)) {
        merged.push(Object.assign({}, list[0], { snapshots: list }));
      }
    }
    providers.length = 0;
    providers.push(...merged);
    // 汇率：后台触发拉取（fire-and-forget，不阻塞响应；失败有 1h 闸，断网不白耗）
    refreshUsdCnyRate();
    // 插件可配置项下发（自建 config.json，随 overview 常拉通道带给前端，defaultDays/pollMs 生效）
    return {
      ok: true, fetchedAt: Date.now(), cacheMs, providers: merged, usdCnyRate, rateFetchedAt,
      version: PLUGIN_VERSION,
      pluginSettings: {
        defaultDays: pluginConfig.defaultDays,
        pollMs: pluginConfig.pollMs,
        retentionDays: pluginConfig.retentionDays,
      },
    };
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET' });
          res.end();
          return;
        }
        try {
          const u = new URL(req.url, 'http://dsh');
          const force = u.searchParams.get('force') === '1';
          const body = JSON.stringify(await overview(force));
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(body);
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: errorText(error) }));
        }
      },
    });
    ctx.logger.info(`token-monitor: 余量概览路由已注册 GET ${ROUTE_PATH}`);
    // 当前提供方快速通道：徽标只关心当前会话所用提供方，独立轻量请求（全量走 overview）。
    // 只抓单个 provider，60s 缓存/单飞与全量共用；数据未就绪时返回占位，不阻塞。
    const currentDispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/overview/current',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET' });
          res.end();
          return;
        }
        try {
          const u = new URL(req.url, 'http://dsh');
          const raw = u.searchParams.get('provider');
          const force = u.searchParams.get('force') === '1';
          const hostRoutes = resolveHostRoutes(ctx);
          const dispatch = raw ? dispatchFor(raw, hostRoutes) : null;
        let provider = null;
          if (dispatch) {
            try {
              provider = await providerOverview(dispatch.id, force, dispatch.override);
            } catch (error) {
              provider = { providerId: dispatch.id, billingType: 'quota', status: 5, message: errorText(error) };
            }
          } else if (raw) {
            const unadaptedConfig = routeConfigFor(raw);
            provider = {
              providerId: raw, billingType: 'quota', status: 3,
              ...(unadaptedConfig.baseURL ? { baseURL: unadaptedConfig.baseURL } : {}),
            };
          }
        // 抓取器可能返回多条快照（Magpie 这类网关）：统一成 provider 对象（单条时保持原状，
        // 多条时 providers 数组 + 取第一条作为 provider 兼容旧字段）
        const providerList = toSnapshotList(provider);
        for (const p of providerList) {
          // 展示名来自 provider_mappings（快照本身不带 label）
          p.label = p.displayLabel || labelFor(p.providerId, hostRoutes);
        }
        provider = providerList.length === 1 ? providerList[0]
          : (providerList.length ? Object.assign({}, providerList[0], { snapshots: providerList }) : null);
        sendJson(res, 200, {
          ok: true, fetchedAt: Date.now(), provider, providers: providerList, usdCnyRate, rateFetchedAt,
            pluginSettings: {
              defaultDays: pluginConfig.defaultDays,
              pollMs: pluginConfig.pollMs,
              retentionDays: pluginConfig.retentionDays,
            },
          });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        }
      },
    });
    ctx.logger.info('token-monitor: 当前提供方快速路由已注册 GET /token-monitor/overview/current');
    // 已适配供应商清单（设置页展示）：FETCHERS 注册表 × provider_mappings 名称/供应商 × 验证状态。
    const adaptersDispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/adapters',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET' });
          res.end();
          return;
        }
        try {
          const map = PROVIDER_MAP;
          const adapters = [];
          const seenAdapter = new Map();
          for (const pid of Object.keys(FETCHERS)) {
            const m = map[pid];
            const provider = m ? m.provider_name : pid;
            const vendorId = m ? m.vendor : '';
            const key = `${vendorId}\u0000${provider}`;
            const hit = seenAdapter.get(key);
            if (hit) {
              // 同一平台的多站点抓取器（如百炼 Token Plan CN/国际）在设置页只列一条能力。
              hit.verified = hit.verified || VERIFIED_PROVIDERS.has(pid);
              continue;
            }
            const item = {
              id: pid,
              provider,
              vendor: vendorId ? labelOfVendor(vendorId) : '',
              adapted: true,
              verified: VERIFIED_PROVIDERS.has(pid),
            };
            seenAdapter.set(key, item);
            adapters.push(item);
          }
          // 与 overview 同款排序：DeepSeek Account → DeepSeek → 其余按 id 字母序
          adapters.sort((a, b) => {
            const ra = pinRank(a.id);
            const rb = pinRank(b.id);
            if (ra !== rb) return ra - rb;
            return String(a.id).localeCompare(String(b.id), 'zh');
          });
          // 后端按供应商分组：前端直接两层渲染，无需自己算 rowSpan
          const groups = [];
          const groupIdx = {};
          for (const item of adapters) {
            const m = map[item.id];
            const vendorId = m ? m.vendor : '';
            const v = item.vendor || '—';
            if (groupIdx[v] === undefined) {
              groupIdx[v] = groups.length;
              groups.push({ vendor: v, vendorId, providers: [] });
            }
            groups[groupIdx[v]].providers.push({
              id: item.id, provider: item.provider, adapted: item.adapted, verified: item.verified,
            });
          }
          sendJson(res, 200, { ok: true, groups });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        }
      },
    });
    ctx.logger.info('token-monitor: 已适配供应商清单路由已注册 GET /token-monitor/adapters');
    // 映射登记表下发：客户端展示名/厂商/颜色的唯一权威源。
    // 客户端不再维护自己的表（拉不到就降级显示原始 id，不崩溃）。
    const registryDispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/mappings',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET' });
          res.end();
          return;
        }
        try {
          const label = (v) => (v === undefined || v === null ? '' : v);
          // 别名表：旧写法 → 规范 id（客户端用于把 session/日志里的路由名对齐到规范 provider）
          const aliases = {};
          for (const [pid, m] of Object.entries(PROVIDERS)) {
            if (m.aliasOf) aliases[pid] = m.aliasOf;
          }
          sendJson(res, 200, {
            ok: true,
            aliases,
            vendors: Object.fromEntries(Object.entries(VENDORS).map(([id, m]) => [id, {
              label: label(m.label), order: m.order ?? null, color: m.color ?? null, kind: m.kind || 'unknown',
            }])),
            providers: Object.fromEntries(Object.entries(PROVIDERS)
              .filter(([, m]) => !m.aliasOf)
              .map(([id, m]) => [id, {
                vendor: m.vendor, label: label(m.label), displayAs: label(m.displayAs),
                kind: m.kind || 'unknown', urls: m.urls || null,
                credential: m.credential || null,
              }])),
            clients: Object.fromEntries(Object.entries(CLIENTS).map(([id, v]) => [id, label(v)])),
            models: Object.fromEntries(Object.entries(MODELS).map(([id, m]) => [id, {
              display: label(m.display), vendor: m.vendor || null, provider: m.provider || null,
            }])),
          });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        }
      },
    });
    ctx.logger.info('token-monitor: 映射登记表下发路由已注册 GET /token-monitor/mappings');
    const workbuddyCheckinDispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/workbuddy2api/checkin',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        if (workbuddyCheckinBusy) {
          sendJson(res, 409, { ok: false, error: '签到进行中' });
          return;
        }
        workbuddyCheckinBusy = true;
        try {
          const dispatch = dispatchFor('workbuddy2api', resolveHostRoutes(ctx));
          const config = {
            providerId: 'workbuddy2api',
            ...(dispatch && dispatch.override && dispatch.override.config ? dispatch.override.config : {}),
          };
          const result = await checkinWorkBuddy2Api(ctx, config);
          clearWorkBuddy2ApiCache(config.baseURL);
          cache.delete('workbuddy2api');
          sendJson(res, 200, result);
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        } finally {
          workbuddyCheckinBusy = false;
        }
      },
    });
    ctx.logger.info('token-monitor: WorkBuddy2API 一键签到路由已注册 POST /token-monitor/workbuddy2api/checkin');
    return () => { dispose(); currentDispose(); adaptersDispose(); registryDispose(); workbuddyCheckinDispose(); };
  }, 'token-monitor: overview route');

  /* -------------------------- 用量统计（本地 SQLite） -------------------------- */

  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const ccDbPath = (config.ccSwitchDb && typeof config.ccSwitchDb === 'string')
    ? config.ccSwitchDb
    : path.join(os.homedir(), '.cc-switch', 'cc-switch.db');
  const store = openUsageStore(ctx.logger);
  // 旧版汇总导入未排除 DSH 流量，会与 dsh-logs 自扫双算（并产生 _dsh_session 等脏供应商）。
  try {
    const cleanup = store.migrateOnce(
      'remove-cc-switch-dsh-duplicates-v1',
      () => removeCcSwitchDshDuplicates(store),
      ctx.logger,
    );
    if (cleanup.applied) {
      ctx.logger.info(`token-monitor: 已清理 cc-switch 重复导入的 DSH 用量：明细 ${cleanup.requests} 行，汇总 ${cleanup.rollups} 行`);
    }
  } catch (error) {
    ctx.logger.warn(`token-monitor: 清理 cc-switch 重复 DSH 用量失败（下次启动重试）：${errorText(error)}`);
  }
  // 内置价初始化：仅在 model_prices 表为空（首次建表）时写入 DeepSeek 官方当前价，幂等
  seedModelPrices(store.db, ctx.logger);
  // 启动即把【新增/变更】的内置价同步到已有库：seedModelPrices 只在空表时写入，
  // 后续版本新加的模型（如 deepseek-flash）不会自动入库——必须每次启动核对补齐。
  // syncBuiltinPrices 幂等且尊重用户自定义（有 custom 行的 model 整个跳过），
  // 完全一致时不删不插（真正"只入库一次"）。
  syncBuiltinPrices(store.db, ctx.logger);
  // 统一价格入口：model_prices（内置 DeepSeek + 用户维护）→ pi-ai 兜底；
  // getUsdCnyRate 供 CNY 价折算美元 cost（写行时最新汇率）
  const pricing = loadPricing(ctx.logger, store.db, () => usdCnyRate);
  // 历史费用回填：此前"定价未就绪/缺失"导致 cost_usd_nano 为 NULL 的记录，
  // 在定价可用后按原事件时间重算（含 rollup 差额与 unpriced 计数修正）。幂等。
  backfillCosts(store.db, pricing, ctx.logger);
  // 释放：Cordis 没有 'dispose' 事件（只 emit internal/dispatch|plugin|status），
  // 原先的 ctx.on('dispose', …) 是死代码；清理必须走 ctx.effect 的返回值。
  ctx.effect(() => () => store.close());

  /* ---------- 插件自建配置（$DSH_HOME/storages/token-monitor/config.json） ----------
   * 不依赖 DSH 内部包（dsh-settings/schemastery）：插件自己读配置文件，改配置后重启生效。
   * 默认值：defaultDays=1（当天）/ pollMs=60（余量轮询，单位秒）/ retentionDays=60（请求记录保留天数）。
   * 文件缺失时自动创建一份纯 JSON 默认文件（仅创建、绝不覆盖已有文件）；文件损坏则用默认值但不碰坏文件。
   * 字段含义见 README「插件配置」章节；新增配置项时在 DEFAULTS 补默认值、解析处补校验即可，
   * 已有文件缺新字段会回落默认值，不会被破坏。 */
  const PLUGIN_CONFIG_PATH = path.join(dshHome, 'storages', 'token-monitor', 'config.json');
  const CREDENTIALS_PATH = credentialFilePath(dshHome);
  const PLUGIN_CONFIG_DEFAULTS = { defaultDays: 1, pollMs: 60, retentionDays: 60 };

  /** 校验并规范化配置片段：只取已知键，非法值回落默认（加载与写回共用同一套规则）。
   *  pollMs 存储单位为秒（设置页与 config.json 一致）；需要毫秒时由消费方单独 ×1000。 */
  function sanitizeConfig(raw) {
    return {
      defaultDays: Number.isInteger(raw.defaultDays) && raw.defaultDays >= 0 && raw.defaultDays <= 3650
        ? raw.defaultDays : PLUGIN_CONFIG_DEFAULTS.defaultDays,
      pollMs: typeof raw.pollMs === 'number' && raw.pollMs >= 5 && raw.pollMs <= 86_400
        ? raw.pollMs : PLUGIN_CONFIG_DEFAULTS.pollMs,
      retentionDays: Number.isInteger(raw.retentionDays) && raw.retentionDays >= 1 && raw.retentionDays <= 3650
        ? raw.retentionDays : PLUGIN_CONFIG_DEFAULTS.retentionDays,
    };
  }

  let pluginConfig = { ...PLUGIN_CONFIG_DEFAULTS };
  try {
    const raw = JSON.parse(fs.readFileSync(PLUGIN_CONFIG_PATH, 'utf8'));
    pluginConfig = sanitizeConfig(raw);
    ctx.logger.info(`token-monitor: 插件配置已加载 ${PLUGIN_CONFIG_PATH}`);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      // 文件不存在：自动创建一份默认配置（只写新文件；失败不阻断启动）
      try {
        fs.mkdirSync(path.dirname(PLUGIN_CONFIG_PATH), { recursive: true });
        fs.writeFileSync(PLUGIN_CONFIG_PATH,
          `${JSON.stringify({ ...PLUGIN_CONFIG_DEFAULTS }, null, 2)}\n`, 'utf8');
        ctx.logger.info(`token-monitor: 未找到配置文件，已自动创建默认配置 ${PLUGIN_CONFIG_PATH}`);
      } catch (writeError) {
        ctx.logger.warn(`token-monitor: 自动创建配置文件失败：${errorText(writeError)}，使用默认值`);
      }
    } else {
      // 文件存在但损坏：用默认值，不覆盖用户文件（避免静默冲掉手改内容）
      ctx.logger.warn(`token-monitor: 配置文件解析失败（${errorText(error)}），使用默认值且不覆盖文件`);
    }
  }

  // 提供方映射：由映射登记表（lib/util/mapping-registry.js）派生，不再有第二份表。
  // 只收规范条目（aliasOf 是读取期归并规则，不是独立提供方）。
  const PROVIDER_MAP = {};
  for (const [pid, meta] of Object.entries(PROVIDERS)) {
    if (meta.aliasOf) continue;
    PROVIDER_MAP[pid] = {
      provider_name: resolveLabel(meta.label),
      vendor: meta.vendor,
      sort_order: (VENDORS[meta.vendor] && VENDORS[meta.vendor].order) || 0,
      // 官网/管理页入口随映射一起下发，前端不再维护自己的 url 表
      url: meta.urls || null,
    };
  }

  /* ---------------- 明细定期清理（prune） ----------------
   * usage_requests 是 append-only 事实表，长期运行会无限增长；按天保留期清理。
   * 只删明细不碰 rollup（rollup 是实时增量镜像，历史统计由它继续承载）。
   * 触发挂载在 foldOnce 尾部：高频入口只做 O(1) 内存时间闸比较，真正的清理
   * 每天最多一次。时间闸持久化在 sync_logs（kind='prune'），重启后查库恢复。
   */
  const PRUNE_INTERVAL_MS = 86_400_000;  // 时间闸：距上次清理不足 24h 不检测
  let lastPruneAt = null;                // 内存时间闸；首次检查时从 sync_logs 填充

  /** 检查并执行明细清理。O(1) 时间闸在前，量闸与删除只在到点后发生；任何失败只记日志不抛出。 */
  function pruneCheck() {
    const now = Date.now();
    try {
      if (lastPruneAt === null) {
        // 启动后首次：从 sync_logs 恢复上次清理时间；从未清理过 → 0，首次直接进入量闸
        lastPruneAt = store.getLastPruneAt() ?? 0;
      }
      if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;

      // sync_logs 保留期清理（独立于明细清理的量闸，保证每天都会跑一次）：
      // 折叠 / CC 扫描各每 5 分钟写一行，不清理会无限增长；保留 14 天，
      // 每个 source 至少留最新一行（数据来源卡"最近同步"列要读它）。
      const SYNC_LOG_KEEP_MS = 14 * 86_400_000;
      try {
        const purged = store.pruneSyncLogs(now - SYNC_LOG_KEEP_MS);
        if (purged > 0) ctx.logger.info(`token-monitor: sync_logs 清理 ${purged} 行（保留 14 天）`);
      } catch (error) {
        ctx.logger.warn(`token-monitor: sync_logs 清理失败：${errorText(error)}`);
      }

      // 量闸：cutoff 按本地午夜对齐完整天（绝不半截清掉"今天"）；
      // 库里没有比 cutoff 更早的明细就不值得清（也推进时间闸，避免每轮都查库）。
      // 注意必须用 **MIN**(day) 判断"是否存在过期行"——用 MAX 的话，只要库里有新数据
      // 判断就永远成立、清理永远跳过（retentionDays 形同虚设，库无限增长）。
      const d = new Date(now);
      const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      const cutoffDay = dayOf(midnight - pluginConfig.retentionDays * 86_400_000);
      const minDay = store.db.prepare('SELECT MIN(day) AS d FROM usage_requests').get().d;
      if (!minDay || minDay >= cutoffDay) {
        lastPruneAt = now;
        return;
      }

      const startedAt = Date.now();
      const deleted = store.pruneOldRows(cutoffDay);
      lastPruneAt = Date.now();
      // 审计行复用 sync_logs（imported 列存删除行数）；成功后时间闸才会被推进
      store.recordSyncLog({
        source: 'prune', kind: 'prune', startedAt,
        finishedAt: Date.now(), status: 'ok',
        imported: deleted, skipped: 0, skippedUnknownApp: 0,
        watermark: null, filesScanned: 0, errors: [],
      });
      if (deleted > 0) {
        ctx.logger.info(`token-monitor: 明细清理完成，删除 ${deleted} 行（day < ${cutoffDay}）`);
      }
    } catch (error) {
      // 失败：重置时间闸让下一轮检查重试；只记日志（审计行留给成功路径，避免二次失败）
      lastPruneAt = null;
      ctx.logger.warn(`token-monitor: 明细清理检查失败：${errorText(error)}`);
    }
  }

  // 单飞折叠：同一时间只有一轮在跑。
  // 注意：foldAllSessions 是同步的——Promise 占位必须【先】赋值（folding = task），
  // 折叠工作放进微任务执行；若在 async IIFE 里同步执行，finally 会先清空、
  // 赋值随后写回已解决 Promise，folding 将永久非空、折叠永久停摆（16:22 的教训）。
  let folding = null;
  // 最近一轮折叠的健康统计（"失效可见"）：随 /usage/sources 下发给数据来源卡告警。
  // 折叠本身只写库，这里保留一份内存快照供前端读取，避免为展示再查一次库。
  let lastFoldHealth = null;
  // 升级单飞闸（/upgrade）：一次只允许跑一个升级子进程；失败/异常也会在 finally 释放。
  let upgradeBusy = false;
  function foldOnce() {
    if (folding) return folding;
    const task = Promise.resolve().then(() => {
      const startedAt = Date.now();
      try {
        const r = foldAllSessions(store, pricing, dshHome, ctx.logger);
        lastFoldHealth = { at: Date.now(), ...r.health };
        // 审计行：数据来源卡"最近同步"列据此显示"最近一轮折叠导入了多少条"。
        // 只记"有进展"的轮次（imported>0 或出错）：每 5 分钟一轮里 93% 是空转，
        // 全写会让 sync_logs 膨胀到上万行，而「最近同步」本来就只认 imported>0。
        // "折叠是否还活着"由 lastFoldHealth（内存）+ 数据来源卡的健康位负责，不依赖本表。
        try {
          store.recordSyncLogIfProgress({
            source: 'dsh-logs', kind: 'fold', startedAt,
            finishedAt: Date.now(), status: r.errors.length ? 'partial' : 'ok',
            imported: r.imported, skipped: r.skipped, skippedUnknownApp: 0,
            watermark: null, filesScanned: r.filesScanned, errors: r.errors,
          });
        } catch (error) {
          ctx.logger.warn(`token-monitor: 折叠审计写入失败：${errorText(error)}`);
        }
        if (r.imported > 0 || r.errors.length > 0) {
          ctx.logger.info(`token-monitor: 折叠完成，新增 ${r.imported} 行（扫描 ${r.filesScanned} 个文件）`);
        }
        // 有新数据 → 筛选用的 (provider, model) 组合缓存可能过期，清掉
        if (r.imported > 0) invalidateIdentityCache();
        // 有异常（读不出 header / 认不出的日志名 / 有事件却 0 行）时记一条审计，
        // 让"日志格式变了"这类问题在 sync_logs 里留痕，而不是只活在内存里
        const h = r.health;
        if (h.noHeader.length || h.unreadable.length || h.unrecognizedLogs.length || h.emptyUsage.length) {
          ctx.logger.warn(
            `token-monitor: 折叠健康告警 —— 读不出 header ${h.noHeader.length} 个、`
            + `不可读 ${h.unreadable.length} 个、命名不认识 ${h.unrecognizedLogs.length} 个、`
            + `有事件但 0 用量行 ${h.emptyUsage.length} 个`,          );
        }
        // 明细清理检查挂载点：所有折叠入口（启动/定时/手动/开页）都汇聚到这里；
        // 时间闸未到点时这里是纯内存比较，零 DB 访问
        pruneCheck();
        return r;
      } finally {
        if (folding === task) folding = null;
      }
    });
    folding = task;
    return task;
  }

  // 启动即折一轮（不阻塞插件加载），之后按固定周期增量折叠（周期为内置常量 FOLD_INTERVAL_MS，不再可配）
  const bootFold = setImmediate(foldOnce);
  const foldTimer = setInterval(foldOnce, FOLD_INTERVAL_MS);
  ctx.effect(() => () => {
    clearImmediate(bootFold);
    clearInterval(foldTimer);
  });

  // 生成时长一次性回填（issue #8 TPS 的历史数据）：与折叠同节奏延后执行（重扫全部
  // 日志可能数十秒，不阻塞插件加载）。migrateOnce 保证只跑一次（schema_migrations 标记 +
  // 事务原子性 + IS NULL 幂等谓词）；两端同时启动抢锁失败（BUSY）不阻塞启动，下次重试。
  const runDurationBackfill = () => {
    try {
      store.migrateOnce('backfill-duration-v1',
        () => backfillDuration(store, dshHome, ctx.logger), ctx.logger);
    } catch (error) {
      ctx.logger.warn(`token-monitor: 时长回填本次未执行（下次启动重试）：${errorText(error)}`);
    }
  };
  const bootBackfill = setImmediate(runDurationBackfill);
  ctx.effect(() => () => clearImmediate(bootBackfill));

  // CC-switch 自动同步（§11.3）：与折叠同周期（FOLD_INTERVAL_MS）、独立防重入。
  // 每轮先探测 cc-switch.db：不存在（未安装/未初始化）即跳过，出现后下一轮自动接管，无需重启。
  // 幂等：record_id = CC request_id + INSERT OR IGNORE + db-scan watermark；失败只记状态
  // （弹层据其显示"自动同步失败"条），下一轮自动重试。
  let ccSyncing = null;
  let ccAuto = { at: 0, ok: null, error: null, imported: 0 };
  function ccAutoSync() {
    if (ccSyncing) return ccSyncing;
    const task = Promise.resolve().then(() => {
      try {
        if (!fs.existsSync(ccDbPath)) return; // 无 cc-switch 数据：不推进状态（安装后自动接管）
        const r = importCcSwitch(store, ccDbPath, ctx.logger, pricing);
        ccAuto = { at: Date.now(), ok: !r.error, error: r.error || null, imported: r.imported || 0 };
        if (r.error) ctx.logger.warn(`token-monitor: cc-switch 自动同步失败：${errorText(r.error)}`);
      } catch (error) {
        ccAuto = { at: Date.now(), ok: false, error: errorText(error), imported: 0 };
        ctx.logger.warn(`token-monitor: cc-switch 自动同步异常：${errorText(error)}`);
      } finally {
        if (ccSyncing === task) ccSyncing = null;
      }
    });
    ccSyncing = task;
    return task;
  }
  const bootCc = setImmediate(ccAutoSync);
  const ccTimer = setInterval(ccAutoSync, FOLD_INTERVAL_MS);
  ctx.effect(() => () => {
    clearImmediate(bootCc);
    clearInterval(ccTimer);
  });

  /** 写回配置：读现有文件（可能不存在）→ 合并已知键更新 → 写回 → 更新内存。
   * 未知键（用户手加的字段）原样保留；已废弃的 foldIntervalMs 不再写入（config.json 随之清理）。
   * 损坏文件以空对象为基底（用户显式保存即认可覆盖）；写文件失败抛错，由路由调用方返回 500。 */
  function savePluginConfig(update) {
    let current = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(PLUGIN_CONFIG_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
    } catch { /* 不存在/损坏：空基底 */ }
    const next = sanitizeConfig({ ...current, ...update });
    const merged = { ...current, ...next };
    delete merged.foldIntervalMs; // 已从配置移除的废弃键，避免残留
    fs.mkdirSync(path.dirname(PLUGIN_CONFIG_PATH), { recursive: true });
    fs.writeFileSync(PLUGIN_CONFIG_PATH, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    pluginConfig = next;
    ctx.logger.info(`token-monitor: 配置已保存 ${PLUGIN_CONFIG_PATH}`);
    return { ...next };
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/config',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        let body = '';
        try {
          try { body = await readBody(req); } catch (error) { sendJson(res, error.code === BODY_TOO_LARGE ? 413 : 400, { ok: false, error: errorText(error) }); return; }
        } catch (error) {
          sendJson(res, 400, { ok: false, error: errorText(error) });
          return;
        }
        let update;
        try { update = JSON.parse(body || '{}'); } catch {
          sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
          return;
        }
        if (!update || typeof update !== 'object' || Array.isArray(update)) {
          sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
          return;
        }
        // 至少包含一个已知配置字段才写（空对象/只含未知键属于无意义写入，明确拒绝）
        const KNOWN_KEYS = ['defaultDays', 'pollMs', 'retentionDays'];
        if (!KNOWN_KEYS.some((k) => k in update)) {
          sendJson(res, 400, { ok: false, error: '没有可保存的配置字段' });
          return;
        }
        try {
          const saved = savePluginConfig(update);
          sendJson(res, 200, { ok: true, pluginSettings: saved });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        }
      },
    });
    ctx.logger.info('token-monitor: 配置写回路由已注册 POST /token-monitor/config');
    return dispose;
  }, 'token-monitor: config route');

  /* ---------- 阿里云授权账号库（$DSH_HOME/storages/token-monitor/auth/aliyun） ---------- */
  ctx.effect(() => {
    function credentialProvider(rawId) {
      const pid = canonicalProvider(rawId);
      const meta = PROVIDERS[pid];
      if (!meta || meta.aliasOf || !meta.credential) return null;
      return { pid, schema: meta.credential };
    }

    try { migrateLegacyAliyunCredentials(); } catch { /* 首次迁移失败时，读取凭证路径还会重试 */ }

    async function readJsonBody(req, res) {
      let body = '';
      try {
        body = await readBody(req);
      } catch (error) {
        sendJson(res, error.code === BODY_TOO_LARGE ? 413 : 400, { ok: false, error: errorText(error) });
        return null;
      }
      let parsed;
      try {
        parsed = JSON.parse(body || '{}');
      } catch {
        sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        return null;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
        return null;
      }
      return parsed;
    }

    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/credentials',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method === 'GET') {
          try {
            migrateLegacyAliyunCredentials();
            const providers = {};
            for (const [pid, meta] of Object.entries(PROVIDERS)) {
              if (meta.aliasOf || !meta.credential) continue;
              const described = aliyunOAuthEnabledForProvider(pid)
                ? describeAliyunCredential(aliyunOAuthSiteForProvider(pid))
                : describeStoredCredential(pid, CREDENTIALS_PATH);
              providers[pid] = { ...described, kind: described.kind || meta.credential.kind };
            }
            sendJson(res, 200, { ok: true, providers });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: errorText(error) });
          }
          return;
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'GET, POST' });
          res.end();
          return;
        }
        const payload = await readJsonBody(req, res);
        if (!payload) return;
        const target = credentialProvider(payload.providerId);
        if (!target) {
          sendJson(res, 400, { ok: false, error: '该提供方不需要配置凭证' });
          return;
        }
        const schema = target.schema;
        if (payload.kind !== undefined && payload.kind !== schema.kind) {
          sendJson(res, 400, { ok: false, error: '凭证类型不匹配' });
          return;
        }
        const rawFields = payload.fields && typeof payload.fields === 'object' && !Array.isArray(payload.fields)
          ? payload.fields
          : {};
        const fieldDefs = Array.isArray(schema.fields) ? schema.fields : [];
        const knownKeys = new Set(fieldDefs.map((f) => f.key));
        for (const key of Object.keys(rawFields)) {
          if (!knownKeys.has(key)) {
            sendJson(res, 400, { ok: false, error: '存在未知的凭证字段' });
            return;
          }
        }
        const fields = {};
        for (const def of fieldDefs) {
          const value = rawFields[def.key];
          if (value !== undefined && typeof value !== 'string') {
            sendJson(res, 400, { ok: false, error: `凭证字段 ${def.key} 必须是字符串` });
            return;
          }
          const trimmed = typeof value === 'string' ? value.trim() : '';
          if (def.required && !trimmed) {
            sendJson(res, 400, { ok: false, error: `缺少必填字段 ${def.key}` });
            return;
          }
          if (trimmed) fields[def.key] = trimmed;
        }
        try {
          if (aliyunOAuthEnabledForProvider(target.pid)) {
            migrateLegacyAliyunCredentials();
            const site = aliyunOAuthSiteForProvider(target.pid);
            saveAliyunAccessKey(site, fields);
            clearAliyunOAuthAccounts(site);
            sendJson(res, 200, {
              ok: true,
              providerId: target.pid,
              credential: describeAliyunCredential(site),
            });
            return;
          }
          saveStoredCredential(target.pid, { kind: schema.kind, fields }, CREDENTIALS_PATH);
          sendJson(res, 200, {
            ok: true,
            providerId: target.pid,
            credential: { ...describeStoredCredential(target.pid, CREDENTIALS_PATH), kind: schema.kind },
          });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        }
      },
    });

    const deleteDispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/credentials/delete',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        const payload = await readJsonBody(req, res);
        if (!payload) return;
        const target = credentialProvider(payload.providerId);
        if (!target) {
          sendJson(res, 400, { ok: false, error: '该提供方不需要配置凭证' });
          return;
        }
        try {
          if (aliyunOAuthEnabledForProvider(target.pid)) {
            migrateLegacyAliyunCredentials();
            const site = aliyunOAuthSiteForProvider(target.pid);
            clearAliyunAccessKeyAccounts(site);
            deleteStoredCredential(target.pid, CREDENTIALS_PATH);
            sendJson(res, 200, {
              ok: true,
              providerId: target.pid,
              credential: describeAliyunCredential(site),
            });
            return;
          }
          deleteStoredCredential(target.pid, CREDENTIALS_PATH);
          sendJson(res, 200, {
            ok: true,
            providerId: target.pid,
            credential: { ...describeStoredCredential(target.pid, CREDENTIALS_PATH), kind: target.schema.kind },
          });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        }
      },
    });

    const oauthStartDispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/auth/aliyun/start',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        const payload = await readJsonBody(req, res);
        if (!payload) return;
        const target = credentialProvider(payload.providerId);
        if (!target || !aliyunOAuthEnabledForProvider(target.pid)) {
          sendJson(res, 400, { ok: false, error: '该提供方不支持 OAuth 登录' });
          return;
        }
        try {
          const flow = await startAliyunOAuth(aliyunOAuthSiteForProvider(target.pid));
          sendJson(res, 200, { ok: true, ...flow });
        } catch {
          sendJson(res, 500, { ok: false, error: '无法发起登录，请稍后重试' });
        }
      },
    });

    const oauthPollDispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/auth/aliyun/poll',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET' });
          res.end();
          return;
        }
        let flowId = '';
        try {
          flowId = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('flowId') || '';
        } catch { /* 无效 URL 按已过期处理 */ }
        const result = flowId ? pollAliyunOAuth(flowId) : { status: 'expired' };
        sendJson(res, 200, { ok: true, ...result });
      },
    });

    const oauthCancelDispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/auth/aliyun/cancel',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        const payload = await readJsonBody(req, res);
        if (!payload) return;
        const flowId = typeof payload.flowId === 'string' ? payload.flowId : '';
        sendJson(res, 200, { ok: true, cancelled: flowId ? cancelAliyunOAuth(flowId) : false });
      },
    });

    ctx.logger.info('token-monitor: 凭证路由已注册 GET/POST /token-monitor/credentials');
    return () => {
      dispose(); deleteDispose(); oauthStartDispose(); oauthPollDispose(); oauthCancelDispose();
      disposeAliyunOAuth();
    };
  }, 'token-monitor: credential routes');

  function sendJson(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(payload));
  }

  /** 纳美元 → 美元数值（展示换算，§5）。 */
  const toUsd = (nano) => (nano === null || nano === undefined ? null : Number(nano) / 1e9);

  function windowStartDay(days) {
    if (days === 0) return '0000-01-01'; // "全部"时间窗：无时间下限
    if (days === -1) return dayOf(Date.now() - 86_400_000); // "昨天"：昨天单天
    if (days === -2) return dayOf(monthStartMs()); // "当月"：本自然月 1 号至今
    const n = Number.isInteger(days) && days > 0 && days <= 3650 ? days : 30;
    return dayOf(Date.now() - (n - 1) * 86_400_000);
  }

  /** 本自然月 1 号 00:00 的时间戳（"当月"窗口起点，按本地时区）。 */
  function monthStartMs() {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  }

  /** 时间窗 SQL 条件：win（自定义 from/to）优先，其次 days 语义。
   *  自定义：day ∈ [from, to]（含首尾，本地日串）；days=0 不加；days=-1（昨天）限定
   *  [昨天, 今天)；days=-2（当月）限定 [本月1号, ∞)；其余 [start, ∞)。
   *  prefix 为表别名（'r' 或 ''，与 pushModelCond 同口径）。 */
  function pushWindowCond(conds, args, days, prefix = '', win = null) {
    const col = prefix ? `${prefix}.day` : 'day';
    if (win) {
      conds.push(`${col} >= ?`); args.push(win.from);
      conds.push(`${col} <= ?`); args.push(win.to);
      return;
    }
    if (days === 0) return;
    if (days === -1) {
      const now = Date.now();
      conds.push(`${col} >= ?`); args.push(dayOf(now - 86_400_000));
      conds.push(`${col} < ?`); args.push(dayOf(now));
      return;
    }
    conds.push(`${col} >= ?`); args.push(windowStartDay(days));
  }

  /** 请求里的自定义区间（from/to）；未带返回 null（走 days 语义）。
   *  非法区间在路由入口已回 400，到不了这里。 */
  function windowOf(url) {
    return rangeFromQuery(url.searchParams).win || null;
  }

  /* ---------- 第一行筛选条件（范围/客户端/供应商/模型）---------- */

  /** 解析筛选参数：client / provider / model / session（会话 id，scope=current 时传）。 */
  function parseFilters(url) {
    return {
      client: url.searchParams.get('client') || '',
      provider: url.searchParams.get('provider') || '',
      model: url.searchParams.get('model') || '',
      session: url.searchParams.get('session') || '',
    };
  }
  /** 明细表 WHERE 附加条件（列前缀 r.）。返回 { sql, args }。 */
  function filterWhere(f) {
    const conds = [];
    const args = [];
    if (f.client) { conds.push('r.client = ?'); args.push(f.client); }
    const pc = providerCond(f, 'r');
    if (pc) { conds.push(pc.sql); args.push(...pc.args); }
    pushModelCond(conds, args, f.model, 'r');
    if (f.session) { conds.push('r.session_id = ?'); args.push(f.session); }
    return { sql: conds.length ? ` AND ${conds.join(' AND ')}` : '', args };
  }

  /**
   * provider 筛选条件（vendor 展开）：前端 provider 参数是 vendor id，
   * 查询时展开为该 vendor 下**库里实际出现过的**原始 provider 值（含登记表的规范 id），
   * `<prefix>.provider IN (...)`——库里存的是源原值，不展开就会漏掉旧写法行。
   * prefix 为列前缀（'r' 或空）。返回 { sql, args } 或 null。
   */
  function providerCond(f, prefix) {
    if (!f.provider) return null;
    const col = prefix ? `${prefix}.provider` : 'provider';
    const vals = providerRawValues(f.provider);
    if (!vals.length) return { sql: `${col} = ?`, args: [f.provider] };
    return { sql: `${col} IN (${vals.map(() => '?').join(',')})`, args: vals };
  }
  /** 明细表聚合公共列（day/model 或 model 分组用；返回 SQL 片段与别名）。
   *  TPS（issue #8）= Σoutput_tokens ÷ Σ时长（加权总吞吐；只统计有时长的行，
   *  时长下限过滤在写入侧 fold.js，<50ms 不入库）。CAST REAL 防整数除法截断。
   *  TTFT 不下发：采集/入库照常有（fold/import-cc 照写），查询侧已无人消费（2026-10-15）。 */
  const AGG_DETAIL = `
    COUNT(*) AS requests,
    SUM(r.input_tokens) AS input_tokens,
    SUM(r.output_tokens) AS output_tokens,
    SUM(r.cache_read_tokens) AS cache_read_tokens,
    SUM(r.cache_write_tokens) AS cache_write_tokens,
    SUM(r.cost_usd_nano) AS cost_nano,
    SUM(CASE WHEN r.cost_usd_nano IS NULL THEN 1 ELSE 0 END) AS unpriced_requests,
    SUM(CASE WHEN r.duration_ms IS NOT NULL THEN 1 ELSE 0 END) AS duration_count,
    SUM(CASE WHEN r.duration_ms IS NOT NULL THEN r.duration_ms ELSE 0 END) AS duration_sum_ms,
    SUM(CASE WHEN r.duration_ms IS NOT NULL THEN r.output_tokens ELSE 0 END) AS duration_output_tokens
  `;

  /** 组装 WHERE 子句：conds 非空时返回 ' WHERE a AND b'；"全部"时间窗（days=0）无时间条件。 */
  function whereClause(conds) {
    return conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
  }

  /* ---- 提供方映射辅助（provider_id → 供应商 vendor，聚合按 vendor 归并） ---- */
  let providerMap = PROVIDER_MAP;
  let usageHostRoutesCache = { at: 0, routes: null };
  function currentUsageHostRoutes() {
    const now = Date.now();
    if (!usageHostRoutesCache.routes || now - usageHostRoutesCache.at > 5000) {
      usageHostRoutesCache = { at: now, routes: resolveHostRoutes(ctx) };
    }
    return usageHostRoutesCache.routes;
  }
  /** 用量统计的读取期投影：自定义路由按 Base URL 归到规范 provider（如百炼 Token Plan）。 */
  function usageProvider(raw) {
    return usageProviderId(raw || 'unknown', currentUsageHostRoutes());
  }
  /** provider_id → 供应商 id（走映射登记表；未登记时把自身当厂商，不并入 unknown）。 */
  function vendorOf(id) {
    return vendorOfProvider(usageProvider(id || 'unknown'));
  }

  /* ---- 身份投影：库里的原值 → 规范身份 → 展示名 ------------------------------
   * 设计约束：数据库里存的是源原值（可能五花八门），归一化只发生在读取期。
   * 这里提供三件事：
   *  1) distinctPairs()      库内出现过的 (provider, model) 组合（带缓存）
   *  2) modelRawValues()     规范模型 → 库里实际的原始写法集合（筛选用 IN 展开）
   *  3) mergeBy()            SQL 按原值分组 → JS 按规范身份二次合并
   * ------------------------------------------------------------------------- */

  /** 库内出现过的 (provider, model) 组合；60s 缓存，折叠/导入后主动清。 */
  let identCache = { at: 0, pairs: null };
  function distinctPairs() {
    const now = Date.now();
    if (identCache.pairs && now - identCache.at < 60_000) return identCache.pairs;
    let pairs = [];
    try {
      pairs = store.db.prepare(`
        SELECT DISTINCT provider, model FROM usage_daily_rollups
        UNION
        SELECT DISTINCT provider, model FROM usage_requests
      `).all();
    } catch { pairs = []; }
    identCache = { at: now, pairs };
    return pairs;
  }
  /** 折叠/导入后清缓存，避免筛选选项滞后一轮。 */
  function invalidateIdentityCache() {
    identCache = { at: 0, pairs: null };
  }

  /** 规范模型 → 库里实际出现的原始模型名集合（含传进来的值本身）。 */
  function modelRawValues(filter) {
    const target = canonicalModel(filter).id;
    const set = new Set([filter]);
    for (const p of distinctPairs()) {
      if (canonicalModel(p.model).id === target) set.add(p.model);
    }
    return [...set];
  }

  /** 规范厂商 → 库里实际出现的原始 provider 名集合（含登记表里该厂商的规范 id）。 */
  function providerRawValues(filter) {
    const set = new Set();
    for (const p of distinctPairs()) {
      if (vendorOf(p.provider) === filter) set.add(p.provider);
    }
    for (const [pid, meta] of Object.entries(PROVIDERS)) {
      if (meta.vendor === filter && !meta.aliasOf) set.add(pid);
    }
    set.add(filter);
    return [...set];
  }

  /** 追加 model 筛选条件：规范值展开成原值集合（prefix 为列前缀 'r' 或 ''）。 */
  function pushModelCond(conds, args, modelFilter, prefix) {
    if (!modelFilter) return;
    const col = prefix ? `${prefix}.model` : 'model';
    const vals = modelRawValues(modelFilter);
    conds.push(`${col} IN (${vals.map(() => '?').join(',')})`);
    args.push(...vals);
  }

  /** 按规范身份二次合并：keyFn 返回合并键，数值字段相加。 */
  function mergeBy(rows, keyFn, sumFields) {
    const out = new Map();
    for (const r of rows) {
      const k = keyFn(r);
      const cur = out.get(k);
      if (!cur) {
        const copy = { ...r };
        out.set(k, copy);
        continue;
      }
      for (const f of sumFields) cur[f] = (cur[f] || 0) + (r[f] || 0);
    }
    return [...out.values()];
  }

  /** 用量行数值字段（按天/模型聚合时相加）。 */
  const USAGE_SUM_FIELDS = [
    'requests', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
    'cost_nano', 'unpriced_requests', 'duration_sum_ms', 'duration_output_tokens', 'duration_count',
  ];

  /** 按天×模型的响应：模型名规范化后合并同一天的同款模型，并换算 cost_usd。 */
  function finishDaily(rows) {
    const merged = mergeBy(rows.map((r) => ({ ...r, model: canonicalModel(r.model).id })),
      (r) => `${r.day}|${r.model}`, USAGE_SUM_FIELDS);
    return merged.map((r) => ({ ...r, cost_usd: toUsd(r.cost_nano), cost_nano: undefined }));
  }

  /** 按模型×提供方×客户端的响应：规范化后合并，并附展示名（筛选选项用）。 */
  function finishByModel(rows) {
    const merged = mergeBy(rows.map((r) => {
      const cp = usageProvider(r.provider);
      return { ...r, model: canonicalModel(r.model).id, provider: cp, vendor: vendorOfProvider(cp) };
    }), (r) => `${r.model}|${r.provider}|${r.client}`, [
      'requests', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
      'cost_nano', 'unpriced_requests',
    ]);
    return merged.map((r) => ({
      ...r,
      cost_usd: toUsd(r.cost_nano),
      cost_nano: undefined,
      modelLabel: labelOfModel(r.model),
      providerLabel: labelOfProvider(r.provider),
      clientLabel: labelOfClient(r.client),
    }));
  }

  const ROUTES = [
    {
      // 按天 × 模型汇总：session 聚焦读 rollup 的 session_id 维度（会话历史永久，
      // 不受明细清理影响）；当天读明细（实时写入）；多天读 rollup。
      // 时间窗两种写法等价：days 语义，或自定义区间 from/to（闭区间，本地日串）。
      // days=0（"全部"）不带时间条件。
      path: '/token-monitor/usage/daily',
      handle(days, url) {
        const f = parseFilters(url);
        const win = windowOf(url);
        if (f.session) {
          // 聚焦会话：读 rollup 的 session_id 维度（DSH 会话历史永久，不受明细清理影响；
          // CC 行 session_id 恒 ''，不会被真实会话命中）
          const conds = [];
          const args = [];
          pushWindowCond(conds, args, days, '', win);
          conds.push('session_id = ?'); args.push(f.session);
          if (f.client) { conds.push('client = ?'); args.push(f.client); }
          {
            const pc = providerCond(f, '');
            if (pc) { conds.push(pc.sql); args.push(...pc.args); }
          }
          pushModelCond(conds, args, f.model, '');
          const rows = store.db.prepare(`
            SELECT day, model,
                   SUM(requests) AS requests,
                   SUM(input_tokens) AS input_tokens,
                   SUM(output_tokens) AS output_tokens,
                   SUM(cache_read_tokens) AS cache_read_tokens,
                   SUM(cache_write_tokens) AS cache_write_tokens,
                   SUM(cost_usd_nano) AS cost_nano,
                   SUM(unpriced_requests) AS unpriced_requests,
                   SUM(duration_sum_ms) AS duration_sum_ms,
                   SUM(duration_output_tokens) AS duration_output_tokens,
                   SUM(duration_count) AS duration_count
            FROM usage_daily_rollups${whereClause(conds)}
            GROUP BY day, model
            ORDER BY day
          `).all(...args);
          return finishDaily(rows);
        }
        // 明细窗口：days=1（当天），或自定义区间恰好只选"今天"这一天——rollup 由折叠写入，
        // 当天必须以明细算实时值，否则"自定义选今天"会比"当天"按钮少一截（两块数字打架）。
        if (days === 1 || (win && win.from === win.to && win.to === dayOf(Date.now()))) {
          const conds = [];
          const args = [];
          pushWindowCond(conds, args, days, 'r', win);
          if (f.client) { conds.push('r.client = ?'); args.push(f.client); }
          {
            const pc = providerCond(f, 'r');
            if (pc) { conds.push(pc.sql); args.push(...pc.args); }
          }
          pushModelCond(conds, args, f.model, 'r');
          const rows = store.db.prepare(`
            SELECT r.day, r.model, ${AGG_DETAIL}
            FROM usage_requests r${whereClause(conds)}
            GROUP BY r.day, r.model
            ORDER BY r.day
          `).all(...args);
          return finishDaily(rows);
        }
        const conds = [];
        const args = [];
        pushWindowCond(conds, args, days, '', win);
        if (f.client) { conds.push('client = ?'); args.push(f.client); }
        {
          const pc = providerCond(f, '');
          if (pc) { conds.push(pc.sql); args.push(...pc.args); }
        }
        pushModelCond(conds, args, f.model, '');
        const rows = store.db.prepare(`
          SELECT day, model,
                 SUM(requests) AS requests,
                 SUM(input_tokens) AS input_tokens,
                 SUM(output_tokens) AS output_tokens,
                 SUM(cache_read_tokens) AS cache_read_tokens,
                 SUM(cache_write_tokens) AS cache_write_tokens,
                 SUM(cost_usd_nano) AS cost_nano,
                 SUM(unpriced_requests) AS unpriced_requests,
                 SUM(duration_sum_ms) AS duration_sum_ms,
                 SUM(duration_output_tokens) AS duration_output_tokens,
                 SUM(duration_count) AS duration_count
          FROM usage_daily_rollups${whereClause(conds)}
          GROUP BY day, model
          ORDER BY day
        `).all(...args);
        return finishDaily(rows);
      },
    },
    {
      // 按模型汇总：读 rollup（client 列已纳入主键，筛选/历史全覆盖；毫秒级）。
      // days=0（"全部"）不带时间条件。
      path: '/token-monitor/usage/by-model',
      handle(days, url) {
        const f = parseFilters(url);
        if (f.session) {
          // 聚焦会话：选项只显示该会话实际用过的模型/供应商（读 rollup 的 session_id 维度）
          const conds = [];
          const args = [];
          conds.push('session_id = ?'); args.push(f.session);
          if (f.client) { conds.push('client = ?'); args.push(f.client); }
          {
            const pc = providerCond(f, '');
            if (pc) { conds.push(pc.sql); args.push(...pc.args); }
          }
          pushModelCond(conds, args, f.model, '');
          const rows = store.db.prepare(`
            SELECT model, provider, client,
                   SUM(requests) AS requests,
                   SUM(input_tokens) AS input_tokens,
                   SUM(output_tokens) AS output_tokens,
                   SUM(cache_read_tokens) AS cache_read_tokens,
                   SUM(cache_write_tokens) AS cache_write_tokens,
                   SUM(cost_usd_nano) AS cost_nano,
                   SUM(unpriced_requests) AS unpriced_requests
            FROM usage_daily_rollups${whereClause(conds)}
            GROUP BY model, provider, client
            ORDER BY cost_nano DESC
          `).all(...args);
          return finishByModel(rows);
        }
        const conds = [];
        const args = [];
        pushWindowCond(conds, args, days, '', windowOf(url));
        if (f.client) { conds.push('client = ?'); args.push(f.client); }
        {
          const pc = providerCond(f, '');
          if (pc) { conds.push(pc.sql); args.push(...pc.args); }
        }
        pushModelCond(conds, args, f.model, '');
        const rows = store.db.prepare(`
          SELECT model, provider, client,
                 SUM(requests) AS requests,
                 SUM(input_tokens) AS input_tokens,
                 SUM(output_tokens) AS output_tokens,
                 SUM(cache_read_tokens) AS cache_read_tokens,
                 SUM(cache_write_tokens) AS cache_write_tokens,
                 SUM(cost_usd_nano) AS cost_nano,
                 SUM(unpriced_requests) AS unpriced_requests
          FROM usage_daily_rollups${whereClause(conds)}
          GROUP BY model, provider, client
          ORDER BY cost_nano DESC
        `).all(...args);
        return finishByModel(rows);
      },
    },
    {
      // 分页请求记录（读明细表，按时间倒序，联查会话标题）
      path: '/token-monitor/usage/requests',
      handle(days, url) {
        const page = Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1);
        const size = Math.min(100, Math.max(1, parseInt(url.searchParams.get('size'), 10) || 10));
        const total = store.db.prepare('SELECT COUNT(*) AS c FROM usage_requests').get().c;
        const rows = store.db.prepare(`
          SELECT r.record_id, r.created_at, r.provider, r.model, r.client, r.source,
                 r.session_id, w.title,
                 r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens,
                 r.cost_usd_nano, r.duration_ms
          FROM usage_requests r
          LEFT JOIN fold_watermarks w ON w.session_id = r.session_id
          ORDER BY r.created_at DESC
          LIMIT ? OFFSET ?
        `).all(size, (page - 1) * size);
        return {
          total, page, size,
          rows: rows.map((r) => ({
            ...r,
            // 读取期投影：库里的原值 → 规范身份（不改库）
            provider: usageProvider(r.provider),
            model: canonicalModel(r.model).id,
            cost_usd: toUsd(r.cost_usd_nano),
            cost_usd_nano: undefined,
            modelLabel: labelOfModel(r.model),
            providerLabel: labelOfProvider(usageProvider(r.provider)),
            clientLabel: labelOfClient(r.client),
          })),
        };
      },
    },
    {
      // 供应商排序键：首次使用时间（MIN(created_at)）——与配置项名称无关，
      // 第三方网关实际用了谁记的就是谁；供"累计消耗"图排序
      path: '/token-monitor/usage/provider-order',
      handle() {
        // 首次使用时间按**规范 provider** 归并（库里的旧写法先投影再取 MIN）
        const rows = store.db.prepare(`
          SELECT provider, MIN(created_at) AS first_use
          FROM usage_requests
          GROUP BY provider
        `).all();
        const merged = new Map();
        for (const r of rows) {
          const pid = usageProvider(r.provider);
          const prev = merged.get(pid);
          if (prev === undefined || r.first_use < prev) merged.set(pid, r.first_use);
        }
        return [...merged.entries()].map(([provider, first_use]) => ({ provider, first_use }));
      },
    },
    {
      // "当天"趋势图数据：服务端一次处理到位——读分钟级原始聚合 → 算数据区间 →
      // 按区间选颗粒度（保证 ≥12 桶，不够向前补桶）→ 分桶 → 返回渲染就绪封装。
      // 前端只消费 buckets 渲染，不参与任何聚合/颗粒度计算。
      path: '/token-monitor/usage/hourly',
      handle(days, url) {
        const day = url.searchParams.get('day') || dayOf(Date.now());
        const f = parseFilters(url);
        const w = filterWhere(f);
        // 1) 分钟级最细聚合（服务端固定，不接收颗粒度参数）
        const rows = store.db.prepare(`
          SELECT CAST(strftime('%H', r.created_at / 1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
                 CAST(strftime('%M', r.created_at / 1000, 'unixepoch', 'localtime') AS INTEGER) AS minute,
                 COUNT(*) AS requests,
                 SUM(r.input_tokens) AS input_tokens,
                 SUM(r.output_tokens) AS output_tokens,
                 SUM(r.cache_read_tokens) AS cache_read_tokens,
                 SUM(r.cache_write_tokens) AS cache_write_tokens,
                 SUM(r.cost_usd_nano) AS cost_nano,
                 SUM(CASE WHEN r.duration_ms IS NOT NULL THEN r.duration_ms ELSE 0 END) AS duration_sum_ms,
                 SUM(CASE WHEN r.duration_ms IS NOT NULL THEN 1 ELSE 0 END) AS duration_count,
                 SUM(CASE WHEN r.duration_ms IS NOT NULL THEN r.output_tokens ELSE 0 END) AS duration_output_tokens
          FROM usage_requests r
          WHERE r.day = ?${w.sql}
          GROUP BY hour, minute
          ORDER BY hour, minute
        `).all(day, ...w.args);

        const STEPS = [60, 30, 15, 10, 5, 2];
        const MIN_BUCKETS = 12;
        // 刻度 = 桶**结束点**：endMin 是相对「被查询那一天 00:00」的分钟数。
        // 基准必须锚在所选日期上（早期锚在 now 的今天，查昨天时 24:00 会被算成"后天的 00:00"，
        // 显示成 "11-18 00:00"——数据在、标签错）。
        const p2 = (x) => String(x).padStart(2, '0');
        const dayParts = String(day).split('-').map(Number);
        const dayY = dayParts[0];
        const dayM = (dayParts[1] || 1) - 1;
        const dayD = dayParts[2] || 1;
        const dayBaseMs = new Date(dayY, dayM, dayD).getTime();
        const labelOf = (endMin) => {
          // 恰好落在该日结束的零点：显示 24:00（不是次日的 00:00，也不是带日期前缀的跨天刻度）
          if (endMin === 1440) return '24:00';
          const dt = new Date(dayBaseMs + endMin * 60000);
          const hhmm = `${p2(dt.getHours())}:${p2(dt.getMinutes())}`;
          // 越出所选日（理论上 startBucket 已夹到 0，这里仅作防御）才加日期前缀
          if (dt.getFullYear() !== dayY || dt.getMonth() !== dayM || dt.getDate() !== dayD) {
            return `${p2(dt.getMonth() + 1)}-${p2(dt.getDate())} ${hhmm}`;
          }
          return hhmm;
        };

        // 2) 无数据：固定 24 桶（01:00~24:00）全 0，渲染就绪
        if (!rows.length) {
          const empty = [];
          for (let e = 1; e <= 24; e++) empty.push({
            day: `${p2(e)}:00`, requests: 0, cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tps: null, durCount: 0,
          });
          return { step: 60, crossDay: false, start: '01:00', end: '24:00', buckets: empty };
        }

        // 3) 数据区间（分钟序号 0..1439）
        const firstIdx = rows[0].hour * 60 + rows[0].minute;
        const lastIdx = rows[rows.length - 1].hour * 60 + rows[rows.length - 1].minute;

        // 4) 按区间选颗粒度：区间内桶数 ≥ MIN_BUCKETS；都不够用最小粒度
        let step = 60;
        let found = false;
        for (const s of STEPS) {
          if (Math.ceil((lastIdx - firstIdx + 1) / s) >= MIN_BUCKETS) { step = s; found = true; break; }
        }
        if (!found) step = STEPS[STEPS.length - 1];

        // 5) 桶边界：区间桶数够 → 数据起点所在桶起；不够 → 向前补桶，
        //    但起点最低到今天 00:00（桶 0）——当天图不应出现昨天刻度
        //    （数据本身 WHERE r.day=今天 不跨天，跨天只是补桶假象）。
        const firstBucket = Math.floor(firstIdx / step);
        const lastBucket = Math.floor(lastIdx / step);
        const needPad = (lastBucket - firstBucket + 1) < MIN_BUCKETS;
        const startBucket = Math.max(0, needPad ? lastBucket - MIN_BUCKETS + 1 : firstBucket);
        const bucketCount = lastBucket - startBucket + 1; // 当天刚过 00:00 时可能 < MIN_BUCKETS

        // 6) 分钟数据归入目标桶（全局桶序号 = 分钟序号 / step）
        const bucketMap = {};
        for (const r of rows) {
          const idx = r.hour * 60 + r.minute;
          const b = Math.floor(idx / step);
          let entry = bucketMap[b];
          if (!entry) entry = bucketMap[b] = { requests: 0, cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, durSum: 0, durOut: 0, durCount: 0 };
          entry.requests += r.requests || 0;
          entry.cost += (r.cost_nano || 0) / 1e9;
          entry.input += r.input_tokens || 0;
          entry.output += r.output_tokens || 0;
          entry.cacheRead += r.cache_read_tokens || 0;
          entry.cacheWrite += r.cache_write_tokens || 0;
          entry.durSum += r.duration_sum_ms || 0;
          entry.durOut += r.duration_output_tokens || 0;
          entry.durCount += r.duration_count || 0;
        }

        // 7) 生成桶数组（含补出的空桶）
        const buckets = [];
        for (let b = startBucket; b < startBucket + bucketCount; b++) {
          const s = bucketMap[b] || { requests: 0, cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, durSum: 0, durOut: 0, durCount: 0 };
          // TPS（加权总吞吐）= 桶内 Σoutput ÷ Σ时长 ×1000；无时长数据 → null（画空点）
          const tps = s.durSum > 0 ? (s.durOut * 1000) / s.durSum : null;
          buckets.push({ day: labelOf((b + 1) * step), ...s, tps });
        }
        return {
          step, crossDay: startBucket < 0,
          start: buckets[0].day, end: buckets[buckets.length - 1].day,
          buckets,
        };
      },
    },
    {
      // 消耗分布柱状图：服务端聚合好渲染就绪结构——供应商排序（DeepSeek 优先→首字母→首次使用）、
      // 全部模型（按供应商分组连续，不 Top8 截断）、供应商×模型 token 矩阵、供应商费用/请求次数合计。
      // 读 rollup（历史全量，不受明细清理/CC 迁移影响）；token 统一四桶口径。
      // 前端只按 metric 切换显示 costs/requests，不参与聚合。
      path: '/token-monitor/usage/distribution',
      handle() {
        // 投影：库里按原值分组 → 规范化身份后二次合并。
        // 转手上游写的 `moonshotai/Kimi-K3` 与官方的 `k3` 是同一个模型，
        // 不合并会让同一根柱子出现两段同款（库里的值本身不动，只在读取期归并）。
        const rawRows = store.db.prepare(`
          SELECT provider, model,
                 SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens) AS tokens,
                 SUM(cost_usd_nano) AS cost_nano,
                 SUM(requests) AS requests,
                 SUM(duration_sum_ms) AS dur_sum,
                 SUM(duration_output_tokens) AS dur_out
          FROM usage_daily_rollups
          GROUP BY provider, model
        `).all();
        if (!rawRows.length) return { providers: [], models: [], tokens: {}, costs: {}, requests: {}, tps: {} };

        const rows = mergeBy(rawRows.map((r) => {
          const cp = usageProvider(r.provider);
          const cm = canonicalModel(r.model);
          return {
            provider: cp,
            model: cm.id,
            vendor: vendorOfProvider(cp),
            tokens: r.tokens || 0,
            cost_nano: r.cost_nano || 0,
            requests: r.requests || 0,
            dur_sum: r.dur_sum || 0,
            dur_out: r.dur_out || 0,
          };
        }), (r) => `${r.vendor}|${r.model}`, ['tokens', 'cost_nano', 'requests', 'dur_sum', 'dur_out']);

        const provTok = {}, modelTok = {}, tokens = {}, costs = {}, requests = {}, tps = {};
        // 平均 TPS：Σ输出 token ÷ Σ生成时长（与统计卡/趋势图同口径的加权总吞吐），
        // 只有带时长数据的行参与；该 vendor 完全没有时长数据时为 null。
        const durSum = {}, durOut = {};
        // 每个 vendor 的完整模型构成（model → tokens，降序），tooltip 展示与柱状图一致
        const vendorModels = {};
        for (const r of rows) {
          const p = r.provider || 'unknown';
          const v = r.vendor || vendorOf(p); // 提供方 → 供应商（vendor），聚合按供应商归并
          const m = r.model || 'unknown';
          const t = r.tokens || 0;
          provTok[v] = (provTok[v] || 0) + t;
          modelTok[m] = (modelTok[m] || 0) + t;
          costs[v] = (costs[v] || 0) + (r.cost_nano || 0);
          requests[v] = (requests[v] || 0) + r.requests;
          durSum[v] = (durSum[v] || 0) + (r.dur_sum || 0);
          durOut[v] = (durOut[v] || 0) + (r.dur_out || 0);
          vendorModels[v] = vendorModels[v] || {};
          vendorModels[v][m] = (vendorModels[v][m] || 0) + t;
        }
        for (const v of Object.keys(provTok)) {
          tps[v] = durSum[v] > 0 ? (durOut[v] * 1000) / durSum[v] : null;
        }
        // 供应商首次使用（首字母相同时的次级排序键）：rollup 无 created_at，用最早 day（按 vendor 归并）
        const firstUse = {};
        const firstRows = store.db.prepare(`
          SELECT provider, MIN(day) AS first_use FROM usage_daily_rollups GROUP BY provider
        `).all();
        for (const r of firstRows) {
          const v = vendorOf(r.provider);
          if (firstUse[v] === undefined || r.first_use < firstUse[v]) firstUse[v] = r.first_use;
        }
        // 供应商排序：DeepSeek 永远第一 → 未知固定最后 → 其余首字母 → 同首字母按首次使用
        // 未知是"归属没认出来"的兜底桶（不是真实厂商），钉死末尾才不干扰阅读。
        const providers = Object.keys(provTok).sort((a, b) => {
          const pa = vendorSortRank(a);
          const pb = vendorSortRank(b);
          if (pa !== pb) return pa - pb;
          const alpha = a.localeCompare(b);
          if (alpha !== 0) return alpha;
          return (firstUse[a] ?? Infinity) - (firstUse[b] ?? Infinity);
        });
        // 模型归属哪个供应商：取**用量最大**的那条路由，而不是"逐行覆盖、最后写入者获胜"。
        // 起因：同一模型可能被多条路由写过（如 deepseek-v4-flash 既走 deepseek 官方，
        // 也走过 opencode-go），逐行覆盖时归属取决于 GROUP BY 的返回顺序 —— 既会把
        // 用量最大的官方路由判给代理（图例里"掉进 opencode 组"），又会在切换时间窗
        // 后归属跳变。改为按 vendor 汇总 token 取最大者，归属稳定且符合直观。
        const modelProv = {};
        const modelVendorTok = {}; // model -> { vendor -> tokens }
        for (const r of rows) {
          const m = r.model || 'unknown';
          const v = r.vendor || vendorOf(r.provider || 'unknown');
          const byVendor = modelVendorTok[m] || (modelVendorTok[m] = {});
          byVendor[v] = (byVendor[v] || 0) + (r.tokens || 0);
        }
        for (const m of Object.keys(modelVendorTok)) {
          let bestVendor = null;
          let bestTok = -1;
          for (const v of Object.keys(modelVendorTok[m])) {
            if (modelVendorTok[m][v] > bestTok) { bestVendor = v; bestTok = modelVendorTok[m][v]; }
          }
          modelProv[m] = bestVendor;
        }
        // 模型顺序分两份：
        //  - models       = **柱内堆叠顺序**：按供应商分组连续，组内按模型名字母序（不随用量跳）。
        //  - legendModels = **图例顺序**：分组相同，组内按 token 用量降序——图例用来看谁吃 token 多，
        //                   与柱子的堆叠次序解耦，避免堆叠顺序随用量波动而变。
        // 全部模型都渲染（不 Top8 截断、不归并"其他"）。
        const models = [];
        const legendModels = [];
        for (const p of providers) {
          const inProv = Object.keys(modelTok).filter((m) => modelProv[m] === p);
          for (const m of inProv.slice().sort((a, b) => a.localeCompare(b))) models.push(m);
          for (const m of inProv.slice()
            .sort((a, b) => ((modelTok[b] || 0) - (modelTok[a] || 0)) || a.localeCompare(b))) legendModels.push(m);
        }
        // token 矩阵：每个模型归自身（按 vendor 归并；不合并"其他"）
        for (const r of rows) {
          const v = r.vendor || vendorOf(r.provider || 'unknown');
          const m = r.model || 'unknown';
          tokens[v] = tokens[v] || {};
          tokens[v][m] = (tokens[v][m] || 0) + (r.tokens || 0);
        }
        return {
          providers, models, tokens, legendModels,
          costs: Object.fromEntries(Object.entries(costs).map(([k, v]) => [k, v / 1e9])),
          requests,
          // 平均 TPS（vendor → 数值；该 vendor 没有时长数据时为 null）
          tps,
          // model → vendor id（前端按供应商色系给模型分配颜色）
          modelVendor: Object.fromEntries(Object.entries(modelProv)),
          // 展示名（前端不再做名称映射，直接消费）
          modelLabels: Object.fromEntries(models.map((m) => [m, labelOfModel(m)])),
          vendorLabels: Object.fromEntries(providers.map((v) => [v, labelOfVendor(v)])),
          // vendor → 完整模型构成（model → tokens，降序），tooltip 展示与柱状图一致
          vendorModels: Object.fromEntries(Object.entries(vendorModels).map(([v, mm]) => [
            v,
            Object.entries(mm).sort((a, b) => b[1] - a[1]).map(([m, t]) => ({ model: m, tokens: t })),
          ])),
        };
      },
    },
    {
      // 年度消耗热力图：服务端算好按天聚合（token 四桶 + 请求数）+ 日期序列（近 12 个月，
      // 首尾周补齐、跨月标签隐藏的 overflowYM/leadingYM）。读 rollup——历史全量覆盖
      // （不受 60 天明细清理影响；CC 迁移的 6 月归档历史也能显示）。前端只消费渲染。
      path: '/token-monitor/usage/calendar',
      handle() {
        const start = windowStartDay(365);
        const rows = store.db.prepare(`
          SELECT day,
                 SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens) AS tokens,
                 SUM(requests) AS requests
          FROM usage_daily_rollups
          WHERE day >= ?
          GROUP BY day
        `).all(start);
        const byDay = {};
        let maxTok = 0;
        for (const r of rows) {
          const t = r.tokens || 0;
          byDay[r.day] = { tokens: t, requests: r.requests || 0 };
          if (t > maxTok) maxTok = t;
        }
        // 日期序列：近 12 个月（起始月 1 号向上补齐到周一；结束到本月最后一天所在周的周日）
        const p2 = (x) => String(x).padStart(2, '0');
        const now = new Date();
        const startDate = new Date(now.getFullYear(), now.getMonth() - 11, 1);
        const padStartDays = (startDate.getDay() + 6) % 7;
        const displayStart = new Date(startDate.getTime() - padStartDays * 86400000);
        const leadingYM = padStartDays > 0
          ? `${displayStart.getFullYear()}-${p2(displayStart.getMonth() + 1)}` : '';
        const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
        const padDays = (7 - monthEnd.getDay()) % 7;
        const endDate = new Date(monthEnd.getTime() + padDays * 86400000);
        const dayList = [];
        for (let dt = new Date(displayStart); dt <= endDate; dt = new Date(dt.getTime() + 86400000)) {
          dayList.push(`${dt.getFullYear()}-${p2(dt.getMonth() + 1)}-${p2(dt.getDate())}`);
        }
        const overflowYM = padDays > 0 && endDate.getMonth() !== monthEnd.getMonth()
          ? `${endDate.getFullYear()}-${p2(endDate.getMonth() + 1)}` : '';
        return {
          byDay, dayList, maxTok,
          rangeStart: `${displayStart.getFullYear()}-${p2(displayStart.getMonth() + 1)}-${p2(displayStart.getDate())}`,
          rangeEnd: `${endDate.getFullYear()}-${p2(endDate.getMonth() + 1)}-${p2(endDate.getDate())}`,
          overflowYM, leadingYM,
        };
      },
    },
    {
      // 使用排行：服务端按 模型/供应商/客户端 三个维度各聚合一次，一次返回全部维度，
      // 前端切维度零请求。每行含维度名（id）、用量、费用、平均TPS（加权 Σoutput÷Σ时长）、
      // 以及该组的模型/供应商/客户端 id 集合（供组合列显示），按 token 总量降序。
      path: '/token-monitor/usage/rank',
      handle() {
        // 历史全量（读 rollup：client 列已纳入主键，model/provider/client 三维度全覆盖，
        // 不受明细清理影响；CC 迁移的 6 月归档历史计入）
        const rawRows = store.db.prepare(`
          SELECT model, provider, client,
                 SUM(requests) AS requests,
                 SUM(input_tokens) AS input_tokens,
                 SUM(output_tokens) AS output_tokens,
                 SUM(cache_read_tokens) AS cache_read_tokens,
                 SUM(cache_write_tokens) AS cache_write_tokens,
                 SUM(cost_usd_nano) AS cost_nano,
                 SUM(duration_sum_ms) AS duration_sum_ms,
                 SUM(duration_output_tokens) AS duration_output_tokens
          FROM usage_daily_rollups
          GROUP BY model, provider, client
        `).all();
        if (!rawRows.length) return { model: [], provider: [], client: [] };

        // 投影后二次合并：同一规范模型/厂商/客户端可能来自多行原始写法
        const rows = mergeBy(rawRows.map((r) => {
          const cp = usageProvider(r.provider);
          return {
            model: canonicalModel(r.model).id,
            provider: cp,
            vendor: vendorOfProvider(cp),
            client: r.client || 'unknown',
            requests: r.requests || 0,
            input_tokens: r.input_tokens || 0,
            output_tokens: r.output_tokens || 0,
            cache_read_tokens: r.cache_read_tokens || 0,
            cache_write_tokens: r.cache_write_tokens || 0,
            cost_nano: r.cost_nano || 0,
            duration_sum_ms: r.duration_sum_ms || 0,
            duration_output_tokens: r.duration_output_tokens || 0,
          };
        }), (r) => `${r.model}|${r.vendor}|${r.client}`, [
          'requests', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
          'cost_nano', 'duration_sum_ms', 'duration_output_tokens',
        ]);

        const tokOf = (r) => (r.input_tokens || 0) + (r.output_tokens || 0) + (r.cache_read_tokens || 0) + (r.cache_write_tokens || 0);
        const groupDim = (keyOf) => {
          const map = {};
          for (const r of rows) {
            const k = keyOf(r) || 'unknown';
            let g = map[k];
            if (!g) g = map[k] = {
              name: k, requests: 0, input_tokens: 0, output_tokens: 0,
              cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0,
              durSum: 0, durOut: 0, models: [], providers: [], clients: [],
            };
            g.requests += r.requests || 0;
            g.input_tokens += r.input_tokens || 0;
            g.output_tokens += r.output_tokens || 0;
            g.cache_read_tokens += r.cache_read_tokens || 0;
            g.cache_write_tokens += r.cache_write_tokens || 0;
            g.cost_usd += (r.cost_nano || 0) / 1e9;
            g.durSum += r.duration_sum_ms || 0;
            g.durOut += r.duration_output_tokens || 0;
            if (g.models.indexOf(r.model) < 0) g.models.push(r.model);
            if (g.providers.indexOf(r.provider) < 0) g.providers.push(r.provider);
            if (g.clients.indexOf(r.client) < 0) g.clients.push(r.client);
          }
          return Object.keys(map).map((k) => {
            const g = map[k];
            return {
              name: g.name, requests: g.requests,
              input_tokens: g.input_tokens, output_tokens: g.output_tokens,
              cache_read_tokens: g.cache_read_tokens, cache_write_tokens: g.cache_write_tokens,
              cost_usd: g.cost_usd,
              tps: g.durSum > 0 ? (g.durOut * 1000) / g.durSum : null,
              models: g.models, providers: g.providers, clients: g.clients,
            };
          }).sort((a, b) => tokOf(b) - tokOf(a));
        };
        return {
          model: groupDim((r) => r.model),
          // 供应商维度按 vendor 聚合（kimi-coding + moonshotai-cn 合并为 kimi）；
          // name = vendor id，前端用 label 展示；providers 集合保留**规范** provider id 供组合列展开
          provider: groupDim((r) => r.vendor || vendorOf(r.provider)),
          client: groupDim((r) => r.client),
          // 展示名（前端不再做名称映射）
          modelLabels: Object.fromEntries([...new Set(rows.map((r) => r.model))].map((m) => [m, labelOfModel(m)])),
          vendorLabels: Object.fromEntries([...new Set(rows.map((r) => r.vendor))].map((v) => [v, labelOfVendor(v)])),
          clientLabels: Object.fromEntries([...new Set(rows.map((r) => r.client))].map((c) => [c, labelOfClient(c)])),
        };
      },
    },
  ];

  // 数据来源路径（页面底部"数据说明"展示用）：DSH 会话日志目录、cc-switch 数据库路径。
  // POST 同路由可打开对应目录（{ source: 'dsh' | 'cc' }），浏览器无法直接打开本地目录，需服务端代开。
  ctx.effect(() => {
    const dirs = {
      dsh: path.join(dshHome, 'sessions'),
      cc: path.dirname(ccDbPath),
    };
    const opener = process.platform === 'win32'
      ? ['explorer', (dir) => [dir]]
      : process.platform === 'darwin'
        ? ['open', (dir) => [dir]]
        : ['xdg-open', (dir) => [dir]];
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/usage/sources',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method === 'POST') {
          let body = '';
          try { body = await readBody(req); } catch (error) { sendJson(res, error.code === BODY_TOO_LARGE ? 413 : 400, { ok: false, error: errorText(error) }); return; }
          let source = '';
          try { source = JSON.parse(body || '{}').source || ''; } catch { /* 忽略 */ }
          const dir = dirs[source];
          if (!dir || !fs.existsSync(dir)) {
            sendJson(res, 400, { ok: false, error: source ? `目录不存在：${dir}` : '未知来源' });
            return;
          }
          try {
            spawn(opener[0], opener[1](dir), { detached: true, stdio: 'ignore' }).unref();
            sendJson(res, 200, { ok: true });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: errorText(error) });
          }
          return;
        }
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET, POST' });
          res.end();
          return;
        }
        // 汇率：后台触发拉取（fire-and-forget，不阻塞响应），随 sources 下发供前端费用换算
        refreshUsdCnyRate();
        // 数据来源卡两列取自**同一条** sync_logs 行，保证"时间 ↔ 条数"严格配对：
        //   「最近更新」= 该行的 finished_at（这次同步动作何时完成）
        //   「最近同步」= 该行的 imported（这次同步进了多少条）
        // 口径限定：只看**明细**导入——fold / db-scan / file-import，
        // 排除 db-rollup（那是 cc-switch 的"按天聚合"表，75 行是 75 天、不是 75 条请求，
        // 量纲不同）与 prune（清理审计，本就不是同步）。
        // `sql-import` 仅作为**历史审计**保留在查询里：SQL 文件导入入口已在 1.2.3 删除，
        // 但老库里的历史行不该从"最近同步"里凭空消失。
        //
        // 只认「有效更新」：`imported > 0`。空转轮（每 5 分钟一轮、无新数据）**不刷新时间**，
        // 否则「最近更新」会退化成"最近一次扫描时间"，每 5 分钟虚跳一次（用户实测反馈）。
        // 该源从未有过新增时两列显示 `—`，而不是假的"刚刚更新"。
        // 为什么不用"库里最新一条记录的事件时刻"：那是数据**内容**的时间，与"我这次同步了
        // 多少条"不是同一件事，两列并排会互相矛盾（导入完时间不动、或条数与时间对不上）。
        const lastSync = {};
        for (const s of ['dsh-logs', 'cc-switch']) {
          try {
            const row = store.db.prepare(`
              SELECT kind, status, imported, skipped, files_scanned, finished_at
              FROM sync_logs
              WHERE source = ?
                AND (kind IN ('fold', 'db-scan', 'file-import', 'sql-import')
                     -- 上传 db 文件导入：kind 带设备指纹（db-scan-file@xxx），单独放行；
                     -- 只认明细类，db-rollup* 是"天数"不是"条数"，混进来量纲就错了
                     OR kind LIKE 'db-scan-file%')
                AND imported > 0
              ORDER BY id DESC LIMIT 1
            `).get(s);
            if (row) {
              lastSync[s] = { kind: row.kind, status: row.status, imported: row.imported, skipped: row.skipped, files: row.files_scanned, at: row.finished_at };
            } else {
              // 兜底：sync_logs 里已没有「有效同步」记录（历史被 prune 清掉，或该源从未新增过）。
              // 用该源**数据的最后内容时间**回答"最近一次有数据是什么时候"；条数不可知 → null → 前端 `—`。
              // 两级兜底：① 明细的最后 created_at；② 明细被 retention 清掉后，用 rollup 的最后一天
              //   （rollup 是历史统计的权威载体，不参与明细清理）。
              const maxRow = store.db.prepare('SELECT MAX(created_at) AS m FROM usage_requests WHERE source = ?').get(s);
              let at = maxRow && maxRow.m ? maxRow.m : null;
              if (at === null) {
                const r = store.db.prepare('SELECT MAX(day) AS d FROM usage_daily_rollups WHERE source = ?').get(s);
                if (r && r.d) {
                  const [y, mo, da] = String(r.d).split('-').map(Number);
                  if (y && mo && da) at = new Date(y, mo - 1, da).getTime();
                }
              }
              lastSync[s] = at
                ? { kind: 'content', status: 'ok', imported: null, skipped: null, files: null, at }
                : null;
            }
          } catch {
            lastSync[s] = null;
          }
        }
        // 不再单独下发 lastUpdated：它与 lastSync[s].at 是同一个值（重复字段），
        // 前端「最近更新 / 最近同步」两列都从 lastSync 读，天然配对。
        sendJson(res, 200, {
          ok: true,
          dshSessions: dirs.dsh,
          ccSwitchDb: ccDbPath,
          usdCnyRate,
          rateFetchedAt,
          version: PLUGIN_VERSION,
          lastSync,
          // 折叠健康统计（最近一轮）：前端据此在数据来源卡上告警"日志读不出来/格式可能已变"
          foldHealth: lastFoldHealth,
        });
      },
    });
    ctx.logger.info('token-monitor: 数据来源路由已注册 GET/POST /token-monitor/usage/sources');
    return dispose;
  }, 'token-monitor: sources route');

  // 删除 DSH 会话日志来源的数据（issue #16 存量清理入口）
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/sources/dsh-logs',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'DELETE') {
          res.writeHead(405, { allow: 'DELETE' });
          res.end();
          return;
        }
        try {
          const deleted = store.deleteBySource('dsh-logs');
          // 关键：水位必须一起清。否则下一轮折叠会从旧 offset 续读、或按 mtime 短路跳过，
          // 数据删了却永远补不回来（日志文件本身没变）。
          const cleared = store.db.prepare('DELETE FROM fold_watermarks').run();
          ctx.logger.info(
            `token-monitor: 已删除 dsh-logs 来源 ${deleted} 条数据、清空 ${Number(cleared.changes) || 0} 条折叠水位`
            + '（下一轮将从头重扫全部会话日志）',
          );
          sendJson(res, 200, { ok: true, deleted });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        }
      },
    });
    ctx.logger.info('token-monitor: DSH 来源删除路由已注册 DELETE /token-monitor/sources/dsh-logs');
    return dispose;
  }, 'token-monitor: delete-dsh-source route');

  ctx.effect(() => {
    const disposers = ROUTES.map((route) => ctx.webServer.register({
      kind: 'exact',
      path: route.path,
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET' });
          res.end();
          return;
        }
        try {
          // 纯数据库查询：不触发日志折叠（折叠只由 定时器 / 手动刷新 / 页面打开后后台触发）
          const url = new URL(req.url, 'http://localhost');
          // 带了 from/to 却不合法：直接 400，不回落 days（见 window.js rangeFromQuery）
          if (rangeFromQuery(url.searchParams).invalid) {
            sendJson(res, 400, { ok: false, error: 'invalid from/to range' });
            return;
          }
          const days = Number(url.searchParams.get('days'));
          sendJson(res, 200, { ok: true, data: route.handle(days, url) });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        }
      },
    }));
    ctx.logger.info('token-monitor: 用量统计路由已注册（daily / by-model / sessions）');
    return () => disposers.forEach((d) => d());
  }, 'token-monitor: usage routes');

  // 模型定价维护（model_prices 表，见 docs/模型定价表设计.md）：
  // GET 返回"当前正在生效"的版本列表（start_time <= now < end_time；未开始的未来档、已封口的旧档都不列）。
  // POST 保存一模型价格：封口当前生效行 + 插入新版本（从现在起生效）。
  // 新增路由独立 effect，不触碰既有表与逻辑。
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/model-prices',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        try {
          const url = new URL(req.url, 'http://localhost');
          if (req.method === 'GET') {
            const now = Date.now();
            const rows = store.db.prepare(`
              SELECT model, display_name, mode, currency,
                     input_cache_hit_price, input_price, output_price, cache_create_price,
                     start_time, end_time, source, peak_multiplier, peak_windows
              FROM model_prices
              WHERE start_time <= ? AND end_time > ?
              ORDER BY model
            `).all(now, now);
            // 列表顺序：先按厂商聚在一起（DeepSeek 优先，其余按 id 字母序），
            // 同一厂商内再按生效时间倒序（最近发布的在上），最后用模型名兜底保证稳定。
            rows.sort((a, b) => {
              const va = vendorOfModel(a.model);
              const vb = vendorOfModel(b.model);
              const ra = va ? (va === 'deepseek' ? 0 : 1) : 2;
              const rb = vb ? (vb === 'deepseek' ? 0 : 1) : 2;
              if (ra !== rb) return ra - rb;
              if (ra < 2 && va !== vb) return String(va).localeCompare(String(vb));
              if (a.start_time !== b.start_time) return b.start_time - a.start_time;
              return String(a.model).localeCompare(String(b.model));
            });
            sendJson(res, 200, {
              ok: true,
              rows: rows.map((r) => ({
                model: r.model, displayName: r.display_name, mode: r.mode, currency: r.currency,
                cacheHitInput: p4ToYuan(r.input_cache_hit_price),
                input: p4ToYuan(r.input_price),
                output: p4ToYuan(r.output_price),
                cacheCreate: p4ToYuan(r.cache_create_price),
                startTime: r.start_time, endTime: r.end_time, source: r.source,
                peakMultiplier: r.peak_multiplier, peakWindows: r.peak_windows,
              })),
            });
            return;
          }
          if (req.method === 'POST') {
            let body = '';
            try { body = await readBody(req); } catch (error) { sendJson(res, error.code === BODY_TOO_LARGE ? 413 : 400, { ok: false, error: errorText(error) }); return; }
            let b;
            try { b = JSON.parse(body || '{}'); } catch { sendJson(res, 400, { ok: false, error: 'JSON 无效' }); return; }
            const model = typeof b.model === 'string' ? b.model.trim() : '';
            if (!model) { sendJson(res, 400, { ok: false, error: '缺少模型名' }); return; }
            const mode = b.mode === 'time' ? 'time' : 'fixed';
            const currency = b.currency === 'CNY' ? 'CNY' : 'USD';
            const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
            const hit = num(b.cacheHitInput); const input = num(b.input); const output = num(b.output);
            const cacheCreate = b.cacheCreate === undefined || b.cacheCreate === null || b.cacheCreate === '' ? 0 : num(b.cacheCreate);
            if (!(isFinite(hit) && isFinite(input) && isFinite(output) && isFinite(cacheCreate))) {
              sendJson(res, 400, { ok: false, error: '价格必须为数字' });
              return;
            }
            // mode='time' 的高峰倍率（模型级，独立字段 peak_multiplier）：默认 2，须 > 0；fixed 不适用（存 NULL）
            const pkRaw = num(b.multiplier);
            const peakMultiplier = mode === 'time'
              ? (isFinite(pkRaw) && pkRaw > 0 ? pkRaw : 2)
              : null;
            // mode='time' 的高峰窗口（时段，不含倍率）：
            // 优先 windows：[{ days:'1-5'|'6,7'|'*', start:'HH:mm', end:'HH:mm' }, …]
            // 其次 peakTimes 时段串兼容；最后 peakWindows JSON 兼容；缺省"工作日 09-12 / 14-18"
            const DEFAULT_WINDOWS = JSON.stringify({
              timezone: 'Asia/Shanghai',
              windows: [
                { days: '1-5', start: '09:00', end: '12:00' },
                { days: '1-5', start: '14:00', end: '18:00' },
              ],
            });
            const validTime = (s) => /^\d{1,2}:\d{2}$/.test(String(s || ''));
            let peakWindows = null;
            if (mode === 'time') {
              if (Array.isArray(b.windows)) { // 空数组 = 无高峰（全天按基础价）
                const spans = b.windows.map((w) => {
                  const days = w && w.days;
                  if (!(days === '1-5' || days === '6,7' || days === '*')) throw new Error(`高峰时段的日期范围只能为 工作日(1-5)/周末(6,7)/每天(*)，收到：${String(days)}`);
                  if (!validTime(w.start) || !validTime(w.end)) throw new Error(`高峰时段时间应为 HH:mm（如 09:00），收到：${String(w.start)}-${String(w.end)}`);
                  return { days, start: String(w.start), end: String(w.end) };
                });
                peakWindows = JSON.stringify({ timezone: 'Asia/Shanghai', windows: spans });
              } else if (typeof b.peakTimes === 'string' && b.peakTimes.trim()) {
                const spans = b.peakTimes.split(',').map((s) => s.trim()).filter(Boolean)
                  .map((seg) => {
                    const m = /^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(seg);
                    if (!m) throw new Error(`高峰时段格式应为 HH:mm-HH:mm（如 09:00-12:00），收到：${seg}`);
                    return { days: '1-5', start: m[1], end: m[2] };
                  });
                if (spans.length === 0) throw new Error('高峰时段不能为空');
                peakWindows = JSON.stringify({ timezone: 'Asia/Shanghai', windows: spans });
              } else if (b.peakWindows && typeof b.peakWindows === 'string') {
                peakWindows = b.peakWindows;
              } else {
                peakWindows = DEFAULT_WINDOWS;
              }
            }
            const now = Date.now();
            // 生效起点（ms）：缺省 = 当前时刻；可给未来时间 = 预约调价（到点自动生效）；
            // 早于当前时间则收拢到现在（历史不刷，不接受过去生效）。
            const stRaw = num(b.startTime);
            const startTime = isFinite(stRaw) && stRaw > 0 ? Math.max(stRaw, now) : now;
            const clash = store.db.prepare('SELECT 1 AS x FROM model_prices WHERE model = ? AND start_time = ?').get(model, startTime);
            if (clash) {
              sendJson(res, 400, { ok: false, error: `该生效时刻已有价格版本（${model}），请换一个开始时间` });
              return;
            }
            store.db.exec('BEGIN');
            try {
              // 封口"开始时刻之前仍在生效"的行：现在/过去开始 = 封当前生效行到开始时刻；
              // 未来开始（预约）= 把将先到期的当前行/已公布档也封到开始时刻，保证无重叠。
              store.db.prepare('UPDATE model_prices SET end_time = ? WHERE model = ? AND start_time <= ? AND end_time > ?')
                .run(startTime, model, startTime, startTime);
              store.db.prepare(`
                INSERT INTO model_prices
                  (model, display_name, mode, currency,
                   input_cache_hit_price, input_price, output_price, cache_create_price,
                   start_time, end_time, source, created_at, peak_multiplier, peak_windows)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'custom', ?, ?, ?)
              `).run(model,
                (typeof b.displayName === 'string' && b.displayName.trim()) ? b.displayName.trim() : model,
                mode, currency,
                yuanToP4(hit), yuanToP4(input), yuanToP4(output), yuanToP4(cacheCreate),
                startTime, VALID_UNTIL_OPEN, now, peakMultiplier, peakWindows);
              store.db.exec('COMMIT');
            } catch (error) {
              store.db.exec('ROLLBACK');
              throw error;
            }
              sendJson(res, 200, { ok: true, model, mode, currency, multiplier: peakMultiplier, startTime });
              return;
          }
          res.writeHead(405, { allow: 'GET, POST' });
          res.end();
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        }
      },
    });
    ctx.logger.info('token-monitor: 模型定价路由已注册 GET/POST /token-monitor/model-prices');
    return dispose;
  }, 'token-monitor: model-prices route');

  // 手动触发"内置价同步到已有库"（随包发版后执行一次；尊重用户自定义，见 syncBuiltinPrices）
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/prices/sync-builtin',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        try {
          const result = syncBuiltinPrices(store.db, ctx.logger);
          sendJson(res, result.ok ? 200 : 500, result);
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        }
      },
    });
    ctx.logger.info('token-monitor: 内置价同步路由已注册 POST /token-monitor/prices/sync-builtin');
    return dispose;
  }, 'token-monitor: prices sync-builtin route');

  // 手动触发一轮日志折叠（定时器之外的另一驱动：页面打开后后台调用、手动刷新按钮）
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/fold',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        try {
          const result = await foldOnce();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        }
      },
    });
    ctx.logger.info('token-monitor: 手动折叠路由已注册 POST /token-monitor/fold');
    return dispose;
  }, 'token-monitor: fold route');

  ctx.effect(() => {
    const disposers = [
      ctx.webServer.register({
        kind: 'exact',
        path: '/token-monitor/import/cc-switch',
        handler: async (req, res) => {
          if (denyUntrusted(req, res)) return;
          // POST=导入；DELETE=清空本插件库中 CC 来源的数据（可重新导入恢复）
          if (req.method === 'DELETE') {
            try {
              const deleted = store.deleteBySource('cc-switch');
              sendJson(res, 200, { ok: true, deleted });
            } catch (error) {
              sendJson(res, 500, { ok: false, error: errorText(error) });
            }
            return;
          }
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST, DELETE' });
            res.end();
            return;
          }
          try {
            const result = importCcSwitch(store, ccDbPath, ctx.logger, pricing);
            if (result && result.imported > 0) invalidateIdentityCache();
            sendJson(res, result.error ? 400 : 200, { ok: !result.error, ...result });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: errorText(error) });
          }
        },
      }),
      // 同步探测（DESIGN §11.3）：有未同步记录才在弹层提示条显示"同步"入口
      ctx.webServer.register({
        kind: 'exact',
        path: '/token-monitor/sync/pending',
        handler: async (req, res) => {
          if (denyUntrusted(req, res)) return;
          if (req.method !== 'GET') {
            res.writeHead(405, { allow: 'GET' });
            res.end();
            return;
          }
          try {
            const pending = checkCcPending(store, ccDbPath);
            sendJson(res, 200, {
              ok: true,
              pending,
              // 5 分钟自动同步最近一次失败（仅失败时携带；成功/无状态为 null → 前端不打扰）
              auto: ccAuto.error ? { error: ccAuto.error, at: ccAuto.at, imported: ccAuto.imported } : null,
            });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: errorText(error) });
          }
        },
      }),
      // cc-switch 数据库文件导入（§2.2 用量页"导入"入口，跨设备手动导入）：
      // body 为该设备上的 `cc-switch.db` 二进制内容 → 落临时文件 → 复用 importCcSwitch 全量模式。
      // 为什么换掉 SQL 文件：db 里同时有 proxy_request_logs（明细）与 usage_daily_rollups（汇总），
      // 直接由 SQLite 读列，不用正则解析 .dump 文本（多组 VALUES / 引号转义都是坑）。
      // full 模式：不读也不写本机同步水位——文件来自别的机器，用本机水位过滤会把它的历史整段跳掉。
      ctx.webServer.register({
        kind: 'exact',
        path: '/token-monitor/import/cc-switch/db',
        handler: async (req, res) => {
          if (denyUntrusted(req, res)) return;
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' });
            res.end();
            return;
          }
          try {
            const tmp = path.join(os.tmpdir(), `cc-db-import-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
            const ws = fs.createWriteStream(tmp);
            for await (const chunk of req) ws.write(chunk);
            await new Promise((resolve, reject) => { ws.end(resolve); ws.on('error', reject); });
            try {
              // SQLite 文件头魔数：前 16 字节必须是 "SQLite format 3\0"。
              // 不传就走到 importCcSwitch 里，报的是英文 sqlite 报错（"file is not a database"），
              // 用户看不出选错了文件；这里先拦一道，给一句能看懂的话。
              const head = Buffer.alloc(16);
              const fd = fs.openSync(tmp, 'r');
              try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
              if (!head.subarray(0, 15).equals(Buffer.from('SQLite format 3', 'ascii'))) {
                sendJson(res, 400, { ok: false, error: '上传的不是 SQLite 数据库文件（请选择 cc-switch.db）' });
                return;
              }
              const result = importCcSwitch(store, tmp, ctx.logger, pricing, { full: true, localCcPath: ccDbPath });
              // 明细/汇总/错误都回给前端：CC 长期不用时只剩汇总，必须让用户看到 rollupDays
              sendJson(res, result.error ? 400 : 200, { ok: !result.error, ...result });
            } finally {
              fs.promises.unlink(tmp).catch(() => {});
              // SQLite 会生成 -wal / -shm 旁文件，一并清掉，避免残留临时目录
              fs.promises.unlink(tmp + '-wal').catch(() => {});
              fs.promises.unlink(tmp + '-shm').catch(() => {});
            }
          } catch (error) {
            sendJson(res, 500, { ok: false, error: errorText(error) });
          }
        },
      }),
    ];
    ctx.logger.info('token-monitor: CC 导入 + 同步探测路由已注册');
    return () => disposers.forEach((d) => d());
  }, 'token-monitor: cc routes');

  ctx.effect(() => {
    const disposers = [
      // DSH 用量导出：下载本机 dsh-logs 全量快照（明细 + rollup 的 JSON），
      // 跨设备手动同步用（另一台设备"导入"后合并，§2.2/§11.3 扩展）。
      ctx.webServer.register({
        kind: 'exact',
        path: '/token-monitor/export/dsh',
        handler: async (req, res) => {
          if (denyUntrusted(req, res)) return;
          if (req.method !== 'GET') {
            res.writeHead(405, { allow: 'GET' });
            res.end();
            return;
          }
          try {
            const payload = exportDshUsage(store);
            const body = JSON.stringify(payload);
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'content-disposition': `attachment; filename="${exportFileName()}"`,
              'cache-control': 'no-store',
            });
            res.end(body);
          } catch (error) {
            sendJson(res, 500, { ok: false, error: errorText(error) });
          }
        },
      }),
      // DSH 用量导入：body = 导出文件内容（UTF-8 JSON 文本），幂等合并
      // （明细 INSERT OR IGNORE + rollup 覆盖 upsert）。保存到临时文件后读：
      // 内容大时避免整块驻留内存。
      ctx.webServer.register({
        kind: 'exact',
        path: '/token-monitor/import/dsh',
        handler: async (req, res) => {
          if (denyUntrusted(req, res)) return;
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' });
            res.end();
            return;
          }
          try {
            const tmp = path.join(os.tmpdir(), `dsh-import-${Date.now()}.json`);
            const ws = fs.createWriteStream(tmp);
            for await (const chunk of req) ws.write(chunk);
            await new Promise((resolve, reject) => { ws.end(resolve); ws.on('error', reject); });
            try {
              const text = await fs.promises.readFile(tmp, 'utf8');
              const result = importDshUsage(store, text, ctx.logger);
              if (result && result.imported > 0) invalidateIdentityCache();
              sendJson(res, result.error ? 400 : 200, { ok: !result.error, ...result });
            } finally {
              fs.promises.unlink(tmp).catch(() => {});
            }
          } catch (error) {
            sendJson(res, 500, { ok: false, error: errorText(error) });
          }
        },
      }),
    ];
    ctx.logger.info('token-monitor: DSH 导入/导出路由已注册');
    return () => disposers.forEach((d) => d());
  }, 'token-monitor: dsh sync routes');

  /* ---------------- 前端静态资源（echarts） ---------------- */

  // DSH 的 /plugins/<id>/ 路由只认 client.js，第三方库走自己的路由分发。
  ctx.effect(() => {
    const vendorFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'util', 'echarts.min.js');
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: '/token-monitor/echarts.min.js',
      handler: async (req, res) => {
        if (denyUntrusted(req, res)) return;
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET' });
          res.end();
          return;
        }
        try {
          const body = await fs.promises.readFile(vendorFile);
          res.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            // 内容随插件版本更新，长缓存即可
            'cache-control': 'public, max-age=86400',
          });
          res.end(body);
        } catch (error) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`echarts 静态文件缺失：${errorText(error)}`);
        }
      },
    });
    ctx.logger.info('token-monitor: echarts 静态路由已注册');
    return dispose;
  }, 'token-monitor: echarts route');

  /* ---------------- 版本检查与升级（设置页"版本更新"行） ----------------
   * 实现见 util/market-upgrade.js：按插件市场同款思路——profile 动态定位、
   * 子进程环境补全、npm 渠道钉版本升级、落盘版本双重校验、link 渠道拒绝、
   * 服务端插件更新后需重启 dsh web 生效（restartRequired）。 */

  ctx.effect(() => {
    const disposers = [
      ctx.webServer.register({
        kind: 'exact',
        path: '/token-monitor/version',
        handler: async (req, res) => {
          if (denyUntrusted(req, res)) return;
          if (req.method !== 'GET') {
            res.writeHead(405, { allow: 'GET' });
            res.end();
            return;
          }
          try {
            const info = await versionInfo(ctx);
            sendJson(res, 200, {
              ok: true,
              current: PLUGIN_VERSION,   // 当前正在运行的代码版本（升级后重启前仍是旧值）
              latest: info.latest || null,
              hasUpdate: !!info.hasUpdate,
              channel: info.channel,
              dep: info.dep,
              profile: info.profile,
              runtime: info.runtime,     // 'packaged'（桌面版）/ 'hosted'（web 版）：重启文案与升级通路据此区分
              installed: info.installed,
            });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: errorText(error) });
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: '/token-monitor/upgrade/progress',
        handler: async (req, res) => {
          if (denyUntrusted(req, res)) return;
          if (req.method !== 'GET') {
            res.writeHead(405, { allow: 'GET' });
            res.end();
            return;
          }
          try {
            sendJson(res, 200, { ok: true, progress: upgradeProgressSnapshot() });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: errorText(error) });
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: '/token-monitor/upgrade',
        handler: async (req, res) => {
          if (denyUntrusted(req, res)) return;
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' });
            res.end();
            return;
          }
          // 单飞：升级是重操作（跑 pnpm，最长 5 分钟），并发触发只会排队做重复工作。
          // 前端按钮虽有 disabled，但那只是 UI 状态，这里必须服务端兜底。
          if (upgradeBusy) {
            sendJson(res, 200, { ok: false, code: 'busy', error: '已有升级正在进行，请稍候' });
            return;
          }
          upgradeBusy = true;
          try {
            const result = await upgradePlugin(ctx);
            if (result.ok) sendJson(res, 200, result);
            else sendJson(res, 200, { ok: false, error: result.message || '升级失败', code: result.code, detail: result.detail });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: errorText(error) });
          } finally {
            upgradeBusy = false;
          }
        },
      }),
    ];
    ctx.logger.info('token-monitor: 版本检查/升级路由已注册');
    return () => disposers.forEach((d) => d());
  }, 'token-monitor: version routes');
}
