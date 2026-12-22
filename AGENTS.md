# Agent 指南：贡献提供方适配

本文件是给在此仓库工作的 coding agent 的指令。新增或修改提供方适配前，必须先阅读：

- [CONTRIBUTING.md](./CONTRIBUTING.md)：完整步骤和现有模式
- [docs/余量快照契约.md](./docs/余量快照契约.md)：`quota` / `balance` 返回结构
- [lib/util/fetchers/fetcher-contract.js](./lib/util/fetchers/fetcher-contract.js)：代码契约

## 必须步骤

1. 先搜索 `lib/util/fetchers/`、`lib/util/mapping-registry.js` 和 README，确认该提供方尚未适配，不要重复实现。
2. 在 `lib/util/fetchers/` 新增抓取器，实现 `id` / `billingType` / `envKeys` / `fetch`。
3. 在 `lib/util/fetchers/fetcher-registry.js` 导入并注册，键必须与 `id` 一致。
4. 在 `lib/util/mapping-registry.js` 的 `VENDORS` 和 `PROVIDERS` 增加元数据；按 Base URL 识别自定义 Provider 时再改 `PROVIDER_HOSTS`。
5. 凭证通过现有机制获取：模型 API Key 用 `resolveCredential`；云账号 AccessKey 等用 `PROVIDERS[].credential`。不要把 Key 写死在代码里。
6. 在 `test/<id>.test.js` 补测试：成功、缺凭证、401/403、缺关键字段不伪造数据。
7. 更新 README 的适配表和供应商说明。真实账号验证通过后，才把 ID 加进 `lib/index.js` 的 `VERIFIED_PROVIDERS`。
8. 运行 `node --test test/*.test.js`，全部通过才算完成。

## 返回数据规则

- `status` 用 `STATUS` 常量；缺少凭证返回 `NO_CREDENTIAL`，不要抛异常。
- `status !== STATUS.OK` 时不得携带 `quota` / `balance`。
- `quota` 的 `timeWindows[].usedPct` 是**已用**百分比，`period` 只能是 `5h` / `7d` / `30d` / `month`。
- `balance` 必须有 `amount` 和 `currency`；不要把未知余额填成 `0`。
- 原始响应、堆栈和凭证不得写入面向用户的 `message` 或日志。
- 一个网关返回多份快照时，声明 `billingType: 'mixed'` 并返回快照数组。
- 不要修改前端来适配单个提供方。只有新增通用展示能力时才改 `lib/client.js`。

## 安全红线

- 不要在代码、测试 fixture、issue 或文档里放真实 API Key、AccessKey、SecretKey 或登录凭据。
- 不要绕过现有凭证存储、校验或 HTTP 来源校验。
- 不要启动新服务、安装依赖或改无关提供方来“顺便解决问题”。
- 没有真实接口或测试条件时，明确标注未验证；不要猜测字段后标记为已验证。

## 协作约定

- 中文、简洁；一次只做一项改动，只改当前需求相关的最小范围。
- 不猜接口，先查源码和官方文档。
- 没有真实账号验证前，不标记“已验证”。
- 不主动提交或推送；提交前先让用户确认提交信息，提交信息用一句中文，不含冒号。
- 不要主动操作电脑；确实需要时先申请并询问用户。
- 不随意改桌面端样式和既有前端结构，优先用可选字段做增量。
- 新增提供方优先复用现有 fetcher、凭证和快照契约。
- 原始错误、堆栈和凭证不展示给用户，也不写进日志。
- 改完补测试，更新 README / 快照文档；测试失败不提交。

## 完成前自检

```sh
node --check lib/util/fetchers/<id>-quota.js
node --test test/*.test.js
```

然后确认 `git diff` 只包含本提供方适配相关文件，没有临时文件、真实凭证或未说明的行为变化。
