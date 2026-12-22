# 贡献指南

欢迎补充新的提供方适配。前端通常不用改，主要是在服务端新增一个抓取器并注册。

开始前建议先看：

- [README](./README.md) 里现有的提供方列表，确认还没有被适配
- [余量快照契约](./docs/余量快照契约.md) 里 `quota` / `balance` 两种返回结构
- 现有抓取器的实现，找一个接口和凭证方式最接近的参考

如果使用 coding agent：仓库根目录的 [AGENTS.md](./AGENTS.md) 会被自动读取。

## 0. 先确定三件事

1. **Provider ID 和显示名**
   - Provider ID 使用小写字母、数字和连字符，例如 `example`
   - 显示名写进 `VENDORS` 和 `PROVIDERS`
2. **计费类型**
   - `quota`：订阅套餐，带时间窗、已用百分比、重置时间
   - `balance`：按量余额，带金额和币种
   - 一个网关返回多份不同结构的快照时用 `mixed`（见 `workbuddy2api` / `magpie`）
3. **凭证来源**
   - **模型 API Key**：使用 `resolveCredential(ctx, keyRef)`，从 DSH 凭证或环境变量取；不需要额外的凭证弹窗
   - **云账号 AccessKey / SecretId+SecretKey**：在 `PROVIDERS` 里声明 `credential` schema，用户在插件凭证弹窗填写；抓取器用 `readStoredCredential(providerId)` 读取（参考 `qwen-token-plan-quota.js` / `bailian-balance.js`）
   - 只配置了 API Key 不一定能查询平台额度；先看平台文档里的额度接口认证方式

## 1. 新增抓取器：`lib/util/fetchers/<id>-<quota|balance>.js`

实现 [`fetcher-contract.js`](./lib/util/fetchers/fetcher-contract.js) 的契约。最小例子：

```js
import { STATUS } from '../quota-snapshot.js';
import { resolveCredential } from './fetcher-shared.js';
import { fetchJson, errorText } from '../http.js';

async function fetchExample(ctx, config = {}) {
  const base = { providerId: 'example', billingType: 'quota' };
  const key = await resolveCredential(ctx, config.credentialRef || 'EXAMPLE_API_KEY');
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
  id: 'example',
  billingType: 'quota',
  envKeys: ['EXAMPLE_API_KEY'],
  fetch: fetchExample,
};
```

### 返回结构要点

- `status !== STATUS.OK` 时**不要**带 `quota` / `balance`，只返回 `message`
- 缺凭证返回 `STATUS.NO_CREDENTIAL`，不要抛错
- 401/403 用 `STATUS.UNAUTHORIZED`；网络/格式错误用 `STATUS.REQUEST_FAILED`；字段无法识别用 `STATUS.NO_DATA`；可查通但没有生效套餐用 `STATUS.NO_PLAN`
- `billingType: 'quota'` 必须有 `quota.timeWindows`，`period` 只能是 `5h` / `7d` / `30d` / `month`，`usedPct` 是**已用**百分比
- `billingType: 'balance'` 必须有 `balance.amount` 和 `balance.currency`；可以带 `accounts` / `parts` / `spent` / `expiresAt`（毫秒时间戳）
- 原始响应错误不要写进面向用户的 `message`；它会走日志，界面只显示白名单文案
- 公共工具从 `./fetcher-shared.js` 取：`num` / `pctNum` / `money` / `resolveCredential`

## 2. 注册抓取器：`lib/util/fetchers/fetcher-registry.js`

```js
import { example } from './example-quota.js';

export const FETCHER_SPECS = {
  // ...
  example,
};
```

`FETCHERS` 会自动由 `FETCHER_SPECS` 生成。新增后同步更新 `test/fetchers-contract.test.js` 里登记的数量断言。

## 3. 填写映射：`lib/util/mapping-registry.js`

1. 在 `VENDORS` 加厂商：

```js
example: { label: 'Example', color: null, kind: 'reseller' },
```

2. 在 `PROVIDERS` 加提供方：

```js
example: {
  vendor: 'example',
  label: 'Example',
  kind: 'quota',
  urls: { quota: 'https://example.com/usage' },
  fetch: 'example',
},
```

`kind` 要和抓取器的 `billingType` 对应；如果没有可用的充值/用量页面，可以不配 `urls`。

### 怎样识别 Provider ID？

- **官方/固定 ID**：直接把 Provider ID 作为 `PROVIDERS` 和 `FETCHER_SPECS` 的键；DSH 中用户会使用这个固定 ID
- **用户自定义命名的中转站**：在 `PROVIDER_HOSTS` 里按 Base URL 的 `host` 映射到规范 ID，例如：

```js
'relay.example.com': 'example',
```

这样用户自己的 Provider ID 不需要固定。`resolveHostRoutes` 会读取 DSH 里的 Base URL，`dispatchFor` 会把 `providerId` 和 `credentialRef` 传给抓取器。

如果抓取器还需要实际 Base URL（而不是写死接口地址），在 `dispatchFor` 的对应分支里透传 `routeCfg.baseURL`；参考 `magpie` / `workbuddy2api` 的做法。固定 ID 且需要从 DSH 配置取 Base URL 的，也要在 `dispatchFor` 里补这个分支。

## 4. 写测试：`test/<id>.test.js`

至少覆盖：

- 正常响应 → `STATUS.OK`，字段映射正确
- 缺凭证 → `STATUS.NO_CREDENTIAL`，不发网络请求
- 401/403 → `STATUS.UNAUTHORIZED`
- 响应缺少关键字段 → `STATUS.NO_DATA`，不伪造 0 余额
- 截图或文档里真实响应整理的安全 fixture（去掉 Key、账号隐私）

测试里 mock `globalThis.fetch`，不要使用真实 Key。运行：

```sh
node --test test/*.test.js
```

## 5. 更新文档与验证状态

- 在 [README](./README.md) 的供应商适配表新增一行：Provider ID、计费类型、接口说明
- 真实账号验证通过后，再把 `lib/index.js` 的 `VERIFIED_PROVIDERS` 加上新 ID
- 未实际验证的平台要明确写出来，不要标成已验证
- 不要把任何 API Key、AccessKey、SecretKey 或登录凭据提交到仓库/issue

## 现有实现参考

| 场景 | 参考抓取器 |
|---|---|
| OpenAI 兼容 `/v1/usage` 按量余额 | `skyapi-quota.js` |
| 订阅额度与时间窗 | `zhipu-quota.js` / `kimi-coding-quota.js` |
| 阿里云 AccessKey 查询 Token Plan | `qwen-token-plan-quota.js` |
| 本地网关管理接口、多账号 | `workbuddy2api-quota.js` / `magpie-quota.js` |

有接口结构或凭证方式不确定时，可以先在 issue 里说明平台、Base URL、脱敏后的接口返回和是否愿意自己提交 PR；不要在 issue 里贴凭据。
