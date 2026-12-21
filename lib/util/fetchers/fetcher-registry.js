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
import { skyapi } from './skyapi-quota.js';
import { magpie } from './magpie-quota.js';
import { aliyunBailian } from './bailian-balance.js';
import { qwenTokenPlan, qwenTokenPlanCn } from './qwen-token-plan-quota.js';
import { workbuddy2api } from './workbuddy2api-quota.js';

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
  // 自建中转站（OpenAI 兼容 + /v1/usage 余额端点）：地址与凭证从 DSH 该路由的配置读取
  skyapi,
  magpie,
  'aliyun-bailian': aliyunBailian,
  'qwen-token-plan-cn': qwenTokenPlanCn,
  'qwen-token-plan': qwenTokenPlan,
  workbuddy2api,
};

for (const [key, spec] of Object.entries(FETCHER_SPECS)) assertFetcher(key, spec);

/**
 * provider id → fetch 函数（调用方只需这一层）。
 * 静态结构由启动时的 assertFetcher 保证；返回值不再逐次包一层校验
 * （providerId / billingType 都是各实现里写死的常量，运行时不会变）。
 */
export const FETCHERS = Object.fromEntries(
  Object.entries(FETCHER_SPECS).map(([id, spec]) => [id, spec.fetch]),
);
