/**
 * 供应商余量/额度抓取器 —— 兼容入口。
 *
 * 1.2.4 起实现已按提供方拆到 `./fetchers/`（一家一个文件，契约见 `./fetchers/fetcher-contract.js`），
 * 本文件只保留旧的导出面，避免调用方（lib/index.js）跟着改。
 *
 * 新增提供方：写 `./fetchers/<id>.js` 实现契约 → 在 `./fetchers/fetcher-registry.js` 注册一行。
 */

export { FETCHERS, FETCHER_SPECS } from './fetchers/fetcher-registry.js';
