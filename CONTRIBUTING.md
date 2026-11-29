# 贡献指南

## 新增一家提供方

前端不用动，服务端两步：**写一个文件 + 注册一行**。

### 1. 写抓取器：`lib/util/fetchers/<id>-<quota|balance>.js`

新建文件，实现 [`lib/util/fetchers/fetcher-contract.js`](lib/util/fetchers/fetcher-contract.js) 的契约（结构写错会在启动自检时直接报错）：

```js
import { STATUS } from '../quota-snapshot.js';
import { resolveCredential } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

async function fetchExample(ctx, config) {
  const base = { providerId: 'example', billingType: 'quota' };   // 或 'balance'
  const key = await resolveCredential(ctx, 'EXAMPLE_API_KEY');
  if (!key) return { ...base, status: STATUS.NO_CREDENTIAL };

  let res;
  try {
    res = await fetchJson('https://api.example.com/quota', { authorization: `Bearer ${key}` });
  } catch (error) {
    return { ...base, status: STATUS.REQUEST_FAILED, message: errorText(error) };
  }
  if (res.status === 401 || res.status === 403) {
    return { ...base, status: STATUS.UNAUTHORIZED, message: `凭证被拒绝（HTTP ${res.status}）` };
  }
  if (!res.ok || !res.data) {
    return { ...base, status: STATUS.REQUEST_FAILED, message: `HTTP ${res.status}` };
  }

  // 各家原始响应差异在此自行消化：自己解析、换算成规范结构
  const usedPct = Math.round(res.data.used / res.data.limit * 100);
  if (!Number.isFinite(usedPct)) {
    return { ...base, status: STATUS.NO_DATA, message: '未识别到额度字段' };
  }
  return {
    ...base,
    status: STATUS.OK,
    quota: {
      timeWindows: [{ period: '5h', usedPct, resetAt: Date.parse(res.data.reset_at) || undefined }],
    },
  };
}

export const example = {
  id: 'example',                  // 必须与注册表的键一致
  billingType: 'quota',
  envKeys: ['EXAMPLE_API_KEY'],
  fetch: fetchExample,
};
```

**硬规则**（写错契约测试会立刻报路径）：

- `usedPct` 是**已用**百分比（不是剩余）；剩余由前端算。
- `status === 1` 必须有 `quota` / `balance`；`status !== 1` 时**不得**带数据。
- `period` 只能取 `5h` / `7d` / `30d` / `month`。
- 不要返回 `raw` / `endpoint` / `stats` / `metrics` / `headline` —— 已废弃，排障看服务端日志。
- 公共小工具从 `./fetcher-shared.js` 取（`num` / `pctNum` / `money` / `resolveCredential`）——只有一家用到的工具留在那家自己的文件里，不要各写一份。

### 2. 注册抓取器：`lib/util/fetchers/fetcher-registry.js`

```js
import { example } from './example-quota.js';

export const FETCHER_SPECS = {
  // ...
  example,
};
```

`FETCHERS`（provider id → fetch 函数）由注册表自动派生，调用方不用改。

## 加完别忘的两件事

1. **`mapping-registry.js` 的 `PROVIDERS` 也要加一条**（`vendor` / `label` / `kind` / `urls` / `fetch`）——
   不加也能抓，但弹层会缺供应商名、设置页「已适配供应商」会归到「—」组。
2. **文档里不要写死家数**。需要提数量时写「= 登记的提供方数」，否则每加一家都要改一遍文档。
## 提交前自检

```sh
node --test test/*.test.js          # 全部测试必须全绿（含契约、登记表、价格表等）
node --check lib/util/fetchers/example-quota.js
```

`test/fetchers-contract.test.js` 会校验：注册表键与 id 一致、每家 `fetch` 是函数、
`billingType` 合法、缺凭证时统一返回 `NO_CREDENTIAL`（不抛错、不联网）。
