# DSH 0.3.0 升级适配报告

> 目标版本：**DSH 0.3.0-rc.1**（桌面端已升级）。本文对应升级检查报告里的三、四、五三节：
> **三、发现的问题与修复**（重点展开）· **四、0.3.0 主要新特性** · **五、我们插件可做的优化**。
> 插件市场（dshmarket）自身的版本不兼容与本仓库无关，本文只在 §3.3 提一句，不处理。

---

## 1. 版本与检查结论（背景）

### 1.1 版本现状

| 端 | 版本 | 说明 |
|---|---|---|
| 桌面端 | `0.3.0-rc.1` | `app.asar/dsh/package.json` = `@deepseek-ai/dsh-desktop-runtime 0.3.0-rc.1`，进程 `FileVersion` 一致 |
| Web（全局 npm） | `0.2.2-rc.5` | npm `latest` 仍是 0.2.2-rc.5；`next` = `0.3.0-rc.1` |
| 本插件 | `dsh-token-monitor 1.2.5` | profile 内 `link:` 安装 |

### 1.2 兼容性结论（实测）

| 检查项 | 结论 | 依据 |
|---|---|---|
| 插件加载 | ✅ | `list_bundles` 中 `dsh-token-monitor / enabled=true / installed=true`，无 `error` |
| 徽标槽 `conversation.session.header.utilities` | ✅ | occupant `token-monitor` `active: true` |
| 用量页槽 `conversation.view` | ✅ | occupant `token-monitor-usage` `active: true` |
| 设置页槽 `settings.section` / `settings.section.icon` | ✅ | 两个 occupant 都 `active: true` |
| 插件详情 `plugins.detail.badge` | ✅ | occupant `token-monitor-open-settings` `active: true` |
| React 19 运行时 | ✅ | 未使用 `ReactDOM.render` / `findDOMNode` / `defaultProps` / `propTypes` 等被移除 API |
| 主题 token | ✅ | 实际引用的 token 均存在（`--dsw-alias-error` 等仅出现在历史注释里） |
| 客户端服务 | ✅ | `layout` / `locale` / `sessions` / `slots` / `theme` 仍在；`pluginNavigation`、`shortcuts` 仍被其他插件使用 |
| `llm-pi-ai` 配置形状 | ✅ | `settingsPath: ["providers", provider]` 未变（按地址识别路由依赖它） |

**结论：渲染与功能层面兼容。** 但存在两个需要处理的问题，见 §2。

---

## 2. 三、发现的问题与修复

### 2.1 问题一：插件 HTTP 路由现在返回 401

#### 现象

在 0.3.0 桌面实例上直接请求我们注册的接口：

```
GET http://127.0.0.1:<port>/token-monitor/overview   → HTTP 401
GET http://127.0.0.1:<port>/token-monitor/adapters   → HTTP 401
（带 Origin: http://127.0.0.1:<port> 再试，仍是 401）
```

排查时已排除两种常见原因：

- 不是我们的来源校验（`denyUntrusted`）——它拒绝时走的是 403 且会带我们的文案；
- 不是 Host 不匹配——Host 就是 loopback，我们的规则放行。

401 来自 **DSH 自己的准入层**，请求根本没进到我们的 handler。

**关键对照**（同一实例、同一时刻、都不带 Cookie）：

| 路径 | 状态 | 说明 |
|---|---|---|
| `/`（应用首页） | **401** | 连页面本身都在门禁后 |
| `/api/remote.mux` | **401** | 官方 API 同样要认证 |
| `/token-monitor/overview` | **401** | 我们的插件路由 |

⇒ 这不是“我们的路由坏了”，而是 **0.3.0 把整个应用放到了认证门禁之后**：插件路由和官方路由同属门内资源，表现完全一致。

#### 原因（三层拼起来的）

**第一层：`webServer.register` 从 `v0.2.2-rc.2` 起多了 `auth` 参数，默认 `required`。**

官方升级指南 `v0.2.2-rc.2/connection-page-peer` 原文要点：

> WebServer 注册新增 `auth: 'anonymous' | 'required' | 'deny'` 或同步选择器，**默认 `required`**。此前公开的 handler、resource、回退与 upgrade 需要显式声明匿名。

匹配到一条路由后，`auth` 被解析为三态之一：

| 取值 | 行为 |
|---|---|
| `'required'`（默认） | 必须已认证；未认证 → **401**；无人裁决 → 503 |
| `'anonymous'` | 免凭据（但仍受 Connection 的来源检查） |
| `'deny'` | 直接 403，不触发准入事件 |

**第二层：0.3.0 桌面端挂载了 Token 认证。**

0.3.0 的 web-app bundle 里新增了 `authentication-token` 行（`@deepseek-ai/dsh-host-authentication-token`）：启动时生成 Token → 打开带 Token 的地址换取浏览器 Cookie → 之后页面请求带 Cookie。

**第三层：我们 26 个路由全部没写 `auth`。**

`lib/index.js` 里每一处都是这种写法：

```js
ctx.webServer.register({
  kind: 'exact',
  path: '/token-monitor/overview',
  handler: async (req, res) => { ... },
});
```

没写 `auth` → 取默认值 `required` → 没有 Cookie 的请求一律 401。

#### 为什么浏览器里看起来是好的

同源 `fetch('/token-monitor/overview')` 会**自动带上 Cookie**，所以徽标、弹层、用量页的数据请求都能通过认证，界面上看不出异常。

挂掉的是**非浏览器调用方**：

| 调用方 | 结果 |
|---|---|
| 浏览器页面（带 Cookie） | ✅ 正常 |
| `curl` / 脚本 / 第三方集成 | ❌ 401 |
| 我们的手工排障命令（本次就是） | ❌ 401 |

#### 影响的准确边界（不要夸大）

**用户可见的插件功能受影响为零**：徽标、弹层、设置页、用量页、升级流程全部走同源 Cookie，与 0.3.0 之前完全一致；折叠入库的数据也不受影响（走的是读日志，不经 HTTP 路由）。

真正变化的是“**浏览器之外的直接访问**”：

- 0.2.2 桌面端实测 `curl` 能拿到 200（当时整站没有这道门）；
- 0.3.0 起，`curl` 拿到 401——**与访问首页 `/` 的结果一样**；
- 所以它是“跟随 DSH 全局安全策略”的结果，不是我们插件自身的缺陷。

`docs/用量数据存储设计.md` 里写的“curl 等非浏览器客户端不带 Origin，因此放行”说的是**我们自己的 Origin 校验**——这条规则依然成立，只是请求现在被更外层的认证拦住了，走不到我们这层。

⇒ 结论：**没有需要修的功能缺陷**，只有“要不要为脚本开放匿名只读”的产品取舍。

#### 修复方案

**默认建议：方案 B（跟随官方，改文档）**——理由：0.3.0 把首页 `/` 与官方 API `/api/remote.mux` 一起放到了门禁后，说明这是产品级安全策略；只有我们的数据接口匿名，会成为整站唯一免认证入口，与官方姿态不一致。代价是脚本/排障必须先从启动 URL 拿 Cookie。

**方案 A（需要脚本能力时再选）：只读接口显式声明匿名，写接口保留认证。**

```js
// 抽一个只读路由的注册包装，26 处逐个改会漏
function registerReadRoute({ path, handler }) {
  return ctx.webServer.register({
    kind: 'exact',
    path,
    auth: 'anonymous',      // ← 关键：保回 0.2.2 的行为
    handler,
  });
}

// 用法
const dispose = registerReadRoute({
  path: '/token-monitor/overview',
  handler: async (req, res) => { ... },
});
```

分工建议：

| 路由 | 方法 | 建议 auth | 理由 |
|---|---|---|---|
| `/token-monitor/overview`、`/overview/current`、`/adapters`、`/mappings`、`/usage/*`、`/version`、`/pricing` | GET | `'anonymous'` | 只读状态数据，恢复脚本可用 |
| `/token-monitor/config` | POST | `'required'` | 改插件配置 |
| `/token-monitor/upgrade` | POST | `'required'` | 会下载并替换插件文件 |
| `/token-monitor/import`、`/export` | POST/GET | `'required'` | 读写本地数据 |

安全性说明：`'anonymous'` **不等于“谁都能访问”**——DSH 仍会做 Connection 来源检查，我们自己也保留了两道校验（Host 必须是 loopback / trustedHosts，写方法再查 Origin），且服务只监听 `127.0.0.1`。

**方案 B（保守）：全部保持 `required`，改文档。**

外部脚本需要先拿 Cookie（走 `/connect` 换 Token）。优点是更安全，缺点是所有既有脚本失效，且要改文档与排障习惯。

#### 验收

```bash
# 修复前
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:<port>/token-monitor/overview
# → 401

# 修复后（GET 匿名）
# → 200
```

并在浏览器里确认徽标、弹层、设置页、用量页仍然正常（同源 Cookie 路径不受影响）。

---

### 2.2 问题二：没有声明 `engines.dsh`

#### 现状

`package.json` 只有：

```json
"engines": { "node": ">=22.5.0" }
```

没有任何 DSH 版本约束。后果是：**插件在任意 DSH 版本上都会被放行**（安装、启用都不拦），如果新版本删了我们依赖的插槽/服务，表现会是“装上了但功能坏了”，而不是“装不上并说明原因”。

#### 官方判定规则（摘自 DSH 文档）

1. `engines.dsh` **存在时由它单独决定**，`peerDependencies` 里的 `@deepseek-ai/dsh*` 范围被忽略；
2. 不存在 `engines.dsh` 时，`peerDependencies` 里所有 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` 范围都必须匹配；
3. 两者都没有 → **任何版本都放行**（我们目前就是这种）；
4. 空串、非法值、`workspace:` 范围 → **拒绝所有版本**。

#### 预发布版本的坑（这里最容易写错）

SemVer 规定：**预发布版本只有在比较器里同样出现该预发布时才参与匹配**。实测（`semver` 库，输入我们关心的几个版本）：

| 范围 | 匹配 | 说明 |
|---|---|---|
| `^0.2.2-rc.5` | 0.2.2-rc.5、0.2.2、0.2.9 | 不含 0.3.x（minor 不同） |
| `^0.3.0-alpha.1` | 0.3.0-alpha.1、**0.3.0-rc.1**、0.3.0、0.3.1 | 同一 `0.3.0` 元组，rc 也算在内 |
| `>=0.2.2-rc.5 <0.4.0` | 0.2.2-rc.5、0.2.2、0.2.9、0.3.0、0.3.1 | **不含 0.3.0-rc.1**（没有同元组的预发布比较器） |
| `^0.2.2-rc.5 \|\| ^0.3.0-alpha.1` | 0.2.2-rc.5、0.2.2、0.2.9、0.3.0-alpha.1、0.3.0-rc.1、0.3.0、0.3.1 | ✅ 两代都覆盖 |
| `*` | 0.2.2、0.2.9、0.3.0、0.3.1、0.4.0 | ⚠️ **反而排除所有预发布**，0.2.2-rc.5 与 0.3.0-rc.1 都不匹配 |

所以“写个 `*` 最保险”是错的——它会在预发布版本上直接拒绝。

#### 建议写法

**要同时支持 0.2.2 与 0.3.x（当前用户的两种安装都可能存在）**：

```json
"engines": {
  "node": ">=22.5.0",
  "dsh": "^0.2.2-rc.5 || ^0.3.0-alpha.1"
}
```

**若决定只支持 0.3.x**：

```json
"engines": { "node": ">=22.5.0", "dsh": "^0.3.0-rc.1" }
```

（注意：这样 0.2.2 用户会被明确拒绝，而不是“静默坏掉”。）

#### 验收

- `plugin_manager list_bundles` 里 `dsh-token-monitor` 的 `error` 为空；
- 手工把范围改成明显不匹配的值（例如 `^99.0.0`），应看到 `error.code = incompatible-version` 且 `requirements` 列出该范围——确认护栏生效后再改回。

---

### 2.3 问题三：`dshmarket` 与 0.3.0 不兼容（仅记录，不处理）

```
dshmarket 1.84.2
  requires @deepseek-ai/dsh-settings ^0.1.0-rc.7 || … || ^0.2.1-rc.1
  runtime 0.3.0-rc.1
  → error: incompatible-version，rows: []
```

其 1.88.1 的 peer 已包含 `^0.3.0-alpha.1`，升级即可。按约定本仓库不处理，等它自己适配。

---

## 3. 四、0.3.0 主要新特性（与插件开发相关）

### 3.1 启动 Token + Cookie 认证（`dsh-host-authentication-token`）

- 启动时生成 Token，用带 Token 的地址打开页面 → 换取 Cookie；
- 页面与 API 请求携带该 Cookie 即视为已认证；
- 插件路由默认要求认证，需显式声明 `auth: 'anonymous'` 才对外公开（见 §2.1）。

**对我们的意义**：必须显式声明路由鉴权，否则非浏览器调用方全部 401。

### 3.2 客户端运行时升级到 React 19

- 客户端插件从共享模块表拿到的 `react` / `react-dom` 已是 19；
- 被移除的 API：`ReactDOM.render`、`findDOMNode`、`unmountComponentAtNode`、`react-dom/test-utils`、字符串 ref、旧版 context、函数组件上的 `defaultProps` / `propTypes`；
- `ref` 现在是普通 prop，应读 `element.props.ref`。

**对我们的意义**：我们已兼容（检查为 0 处）。后续新代码避免上述 API 即可。

### 3.3 响应式标准 props（`@deepseek-ai/dsh-client-ui-responsive`）

每个 Slot 组件的 props 里多出：

| prop | 签名 | 用途 |
|---|---|---|
| `useMediaQuery` | `(query: string) => boolean` | 任意媒体查询 |
| `useMobile` | `() => boolean` | 粗粒度移动端判断 |
| `useDocumentPortal` | `() => FC<DocumentPortalProps>` | 渲染到文档层（避免被容器裁剪） |
| `useDocumentViewport` | `() => DocumentViewport` | 视口尺寸 |
| `useTheme` | `SnapshotSelectorHook<ThemeSnapshot>` | 订阅主题 |

```js
function ProviderCard(props) {
  const narrow = props.useMediaQuery('(max-width: 520px)');
  return h('div', { style: { gridTemplateColumns: narrow ? '1fr' : 'repeat(2, minmax(0,1fr))' } }, rows);
}
```

**对我们的意义**：弹层/设置页/图表可以真正随窗口与侧栏宽度重排，不必自己监听 `resize`。

### 3.4 新增插槽

| 插槽 | 类型 / 作用域 | ownerProps | 放在哪 |
|---|---|---|---|
| `conversation.chat.assistant-actions` | list / session | `{ messageId }` | 每条已定稿助手消息的动作行 |
| `conversation.chat.turnTail` | list / session | — | 每个 Turn 结束时、动作行之前的贡献区 |
| `conversation.session.panel.section` | list / session | `{ presentation, dismissOverlay }` | 会话右侧面板的自定义 section（与「环境」并列） |
| `settings.models.provider-card` | keyed / root | `{ entryKey }` | 设置 → 模型 → 每个提供方卡片的扩展区 |
| `settings.models.footer` | list / root | — | 提供方列表下方的扩展区 |
| `settings.general.group.*` | list / root | — | 常规设置的分组项（发送/显示/更新/通知/数据） |
| `plugins.tab` | list / root | `install` / `update` / `openPackage` | 插件页「已安装 / 插件市场」之后的一级标签页 |
| `plugins.detail.badge` / `plugins.detail.actions` | list / root | `{ subject }` | 插件详情页标题旁 / 动作区（我们已用） |

### 3.5 新的可选官方 bundle

| bundle | 作用 |
|---|---|
| `dsh-timeline` | 用任务树 + 进度条替代 Todo，长会话里更清楚 |
| `dsh-experimental-forge-bundle` | 会话侧栏的变更请求（PR）面板 + Git worktree |
| `dsh-experimental-liveshare` | 通过独立 Relay 共享会话（只读/受限写入两档） |
| `dsh-client-ui-connectors` | 插件页里的「连接器」标签页：官方连接器与自定义 MCP |
| `dsh-experimental-plugin-market-bundle` | 自定义插件索引：Discover 标签页浏览/安装 |
| `dsh-read-aloud-bundle` | 朗读助手回复（云端 TTS） |
| `dsh-office-frame-forwarding-bundle` | 桌面端 Office 原生只读预览 |

### 3.6 移除项

`@deepseek-ai/dsh-client-ui-rewind`、`ctx.rewind`、`rewind` Remote 及其“撤回已发送消息”控件被移除。我们未使用，无影响。

---

## 4. 五、基于 0.3.0 可以优化什么

按性价比排序。前三项属于“必须/高价值”，后三项是增强。

### 4.1 路由鉴权：默认不改代码，只补文档

- 结论见 §2.1：插件功能无缺陷，401 是 DSH 全局门禁的连带结果；
- 默认动作：改 `docs/用量数据存储设计.md` 一句话，说明 0.3.0 起直接访问需要 Cookie；
- 若明确需要脚本/自动化访问，再按方案 A 声明 `auth: 'anonymous'`（工作量约 1 小时，验收 `curl` 401 → 200）。

### 4.2 声明 `engines.dsh`（护栏）

- 写法与 semver 说明见 §2.2；
- 工作量：1 行 + 一条测试断言（读 `package.json` 检查范围非空）；
- 验收：`list_bundles` 无 `incompatible`。

### 4.3 响应式改造（`useMediaQuery` / `useMobile`）

**现状问题**：我们的布局在渲染时读一次窗口宽度，拖动窗口/展开右栏不重排。

**目标写法**（含 0.2.2 垫片：props 没有这些函数时回退到 `resize` 监听）：

```js
// 组件二选一，避免在 if 里条件调用 hooks
function ResponsiveSlot(props) {
  return typeof props.useMediaQuery === 'function'
    ? h(WithHooks, props)
    : h(Fallback, props);
}

function WithHooks(props) {
  const narrow = props.useMediaQuery('(max-width: 520px)');
  const wide = props.useMediaQuery('(min-width: 720px)');
  return h(Layout, { narrow, wide });
}

function Fallback(props) {
  const [w, setW] = React.useState(() => (typeof window === 'undefined' ? 1024 : window.innerWidth));
  React.useEffect(() => {
    const onResize = () => setW(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return h(Layout, { narrow: w <= 520, wide: w >= 720 });
}
```

**断点与行为**：

| 宽度 | 弹层卡片 | 设置页表格 | 用量页图表 |
|---|---|---|---|
| `< 520px` | 单列 | 一行一卡 | 160px |
| `520–719px` | 两列 | 保留表格 | 200px |
| `≥ 720px` | 两列 + 留白 | 含“是否验证”列 | 240px |

**待改位置**：弹层「全部提供方」网格、弹层底部按钮行、设置页「已适配供应商」表格、用量页图表容器、日历浮层宽度。

- 工作量：中（前端 5 处）；
- 验收：拖窗口不刷新即重排；展开右栏后弹层按可用宽度重排；0.2.2 回退路径同样工作。

### 4.4 会话面板「用量」section

**插槽**：`conversation.session.panel.section`（`id` / `order` / `label` 必填；ownerProps 只有 `{ presentation, dismissOverlay }`；**内容为空时整个 section 连标题一起隐藏**）。

**放什么**（面板很窄，3–4 行）：

| 行 | 内容 |
|---|---|
| 请求 | 本会话请求数 |
| Token | 输入 / 输出 / 缓存命中 |
| 费用 | 本会话累计费用（含币种） |
| 命中率 | 缓存命中率（可带小进度条） |

**数据缺口**：现有 `/token-monitor/usage/*` 没有 session 维度参数，需要新增：

```
GET /token-monitor/usage/session?id=<sessionId>&days=1
→ { ok, summary: { requests, input, output, cacheRead, cost, hitPct } }
```

**骨架**：

```js
ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
  name: 'conversation.session.panel.section',
  id: 'token-monitor',
  order: 40,
  label: () => t('panel.usageTitle'),
}, function SessionUsageSection(props) {
  const [summary, setSummary] = React.useState(null);
  React.useEffect(() => {
    let alive = true;
    fetch(`/token-monitor/usage/session?id=${encodeURIComponent(props.sessionId)}`)
      .then((r) => r.json())
      .then((d) => { if (alive && d && d.ok) setSummary(d.summary); })
      .catch(() => {});
    return () => { alive = false; };
  }, [props.sessionId]);
  if (!summary || !summary.requests) return null;   // 空 → 官方会连标题一起隐藏
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
    row(t('panel.requests'), String(summary.requests)),
    row(t('panel.tokens'), fmtTokens(summary.input + summary.output)),
    row(t('panel.cost'), fmtMoney(summary.cost)));
});
```

- 工作量：中（1 个后端接口 + 1 个 section）；
- 风险：窄面板信息密度、与用量页数字必须同口径。

### 4.5 助手消息「本次消耗」（`assistant-actions`）

**插槽**：`conversation.chat.assistant-actions`（list / session），ownerProps `{ messageId }`，每条已定稿助手消息调一次；已有 `feedback`（order 10）；带 `data-action-ongoing` 的控件可在动作进行中保持可见。

**数据链路（关键）**：DSH 会话日志里同一条 `assistant/message` 事件**同时带 `message.id` 与 `usage`**（我们折叠日志时已读到 `event.data.message.source` 与 `event.data.usage`，只是没存 `message.id`）。因此：

1. `usage_requests` 新增列 `message_id TEXT`（`ALTER TABLE ... ADD COLUMN`，幂等）；
2. 折叠器写行时带上 `event.data.message.id`；
3. 历史行回填：重扫日志只补 `message_id`（`IS NULL` 谓词，随启动异步跑）；
4. 新增查询：

```
GET /token-monitor/usage/by-message?id=<messageId>
→ { ok, message: { provider, model, input, output, cacheRead, cost, durationMs } }
```

**交互**：动作行放一个极简按钮（如 `1.2k`），**hover 时才请求**，结果按 `messageId` 缓存；查不到就静默不显示（不要每个回复下面挂红字）。

```js
ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
  name: 'conversation.chat.assistant-actions',
  id: 'token-monitor-message-usage',
  order: 5,
}, function MessageUsageAction(props) {
  const [row, setRow] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const load = () => {
    if (row || busy) return;
    setBusy(true);
    fetch(`/token-monitor/usage/by-message?id=${encodeURIComponent(props.messageId)}`)
      .then((r) => r.json())
      .then((d) => { if (d && d.ok) setRow(d.message); })
      .catch(() => {})
      .finally(() => setBusy(false));
  };
  return h('button', {
    type: 'button',
    className: 'tm-msg-usage',
    onMouseEnter: load,
    onFocus: load,
  }, row ? fmtTokens(row.input + row.output) : t('msg.usage'));
});
```

- 工作量：大（加列 + 回填 + 新接口 + 悬浮浮层）；
- 风险：历史数据缺 `message_id`、每条一次请求（用 hover + 缓存缓解）、与本地行对不上（静默）。

### 4.6 「申请适配供应商」入口

文案已定：**申请适配供应商 ↗**。落点二选一：

| 落点 | 做法 | 代价 |
|---|---|---|
| 弹层「全部提供方」里未适配行右侧 | 把「插件未适配，敬请期待」换成「未适配 · 申请适配供应商 ↗」 | 小（一处文案 + 外链） |
| 插件页一级标签（`plugins.tab`） | 页面自绘，可放更多说明与表单；注意宿主不给高度，需 `minHeight: 100vh` 自己撑满 | 中 |

建议先做第一种（小、上下文正对），需要“收集更多信息”时再升级成标签页。

### 4.7 工作量与优先级

| 顺序 | 项 | 工作量 | 价值 |
|---|---|---|---|
| 1 | 路由 `auth` 显式化 | 小 | 修复 401 回归 |
| 2 | `engines.dsh` | 极小 | 升级护栏 |
| 3 | 响应式改造 | 中 | 窄窗口/侧栏展开不再错位 |
| 4 | 会话面板「用量」 | 中 | 不打开弹层就能看当前会话开销 |
| 5 | 「申请适配供应商」入口 | 小 | 与计划文档衔接、收集需求 |
| 6 | 助手消息「本次消耗」 | 大 | 单条回复成本可追溯 |

---

## 5. 未决问题

1. 路由鉴权选 **A（GET 匿名）** 还是 **B（全保留认证 + 改文档）**；
2. `engines.dsh` 是否保留 0.2.2 支持（影响 Web 端旧版用户）；
3. 会话面板 section 跳转到用量页需要 `layout`/`usePanelInfo`，需确认在 session 作用域可用；
4. 「本次消耗」浮层用官方 `useDocumentPortal` 还是自绘定位；
5. `message_id` 回填是否随启动异步执行（重扫日志可能数十秒）。

---

## 6. 变更记录

| 日期 | 内容 |
|---|---|
| 2026-12-13 | 初稿：0.3.0 升级检查、两个待修问题（路由 401 / engines.dsh）的成因与修法、新特性盘点、可优化项与工作量 |
