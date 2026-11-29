/**
 * 抓取器注册表：provider id → 实现。
 *
 * 新增一家提供方 = 新建一个文件（实现 ./fetcher-contract.js 的契约）+ 在这里加一行。
 * 启动时逐条 assertFetcher，结构不对立即报错，而不是让前端拿到半个对象。
 */

import { assertFetcher, assertQuotaResult } from './fetcher-contract.js';
import { chatgptCodex } from './chatgpt-codex-quota.js';
import { deepseek } from './deepseek-balance.js';
import { deepseekAccount } from './deepseek-account-balance.js';
import { moonshotaiCn } from './moonshotai-cn-balance.js';
import { kimiCoding } from './kimi-coding-quota.js';
import { opencodeGo } from './opencode-go-quota.js';
import { commandcode } from './commandcode-quota.js';
import { openrouter } from './openrouter-balance.js';
import { minimax, minimaxCn } from './minimax-quota.js';
import { zai, glmCodePlan } from './zhipu-quota.js';

/** @type {Record<string, import('./fetcher-contract.js').Fetcher>} */
export const FETCHER_SPECS = {
  'chatgpt-codex': chatgptCodex,
  'kimi-coding': kimiCoding,
  'moonshotai-cn': moonshotaiCn,
  deepseek,
  'deepseek-account': deepseekAccount,
  'opencode-go': opencodeGo,
  commandcode,
  openrouter,
  minimax,
  'minimax-cn': minimaxCn,
  zai,
  'glm-code-plan': glmCodePlan,
};

for (const [key, spec] of Object.entries(FETCHER_SPECS)) assertFetcher(key, spec);

/**
 * 兼容旧调用面的注册表：provider id → fetch 函数。
 * 调用方（lib/index.js）拿到后用 `fn(ctx, config)` 抓取；返回值原样透传，
 * 这里额外做一次结构自检（错误信息带上 id 便于定位）。
 */
export const FETCHERS = Object.fromEntries(
  Object.entries(FETCHER_SPECS).map(([key, spec]) => [
    key,
    async (ctx, config) => assertQuotaResult(spec, await spec.fetch(ctx, config)),
  ]),
);
