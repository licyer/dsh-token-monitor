# DSH 0.3.0 适配报告

> 面向 **DSH 0.3.0-rc.1**（桌面端）。本文件记录实测结论、已完成适配、以及仍待决定的事项。

---

## 版本基线

| 端 | 版本 | 说明 |
|---|---|---|
| 桌面端 | `0.3.0-rc.1` | `app.asar/dsh/package.json` = `@deepseek-ai/dsh-desktop-runtime 0.3.0-rc.1` |
| Web（全局 npm） | `0.2.2-rc.5` | npm `latest` 仍是 0.2.2-rc.5，`next` = 0.3.0-rc.1 |
| 本插件 | `1.2.6` | profile 内 `link:` 安装 |

---

## 适配结果

| 检查项 | 结论 | 依据 |
|---|---|---|
| 插件加载 | 通过 | `list_bundles` 中 `enabled=true / installed=true`，无 `error` |
| 徽标槽 `conversation.session.header.utilities` | 通过 | occupant `token-monitor` `active: true` |
| 用量页槽 `conversation.view` | 通过 | occupant `token-monitor-usage` `active: true` |
| 设置页槽 `settings.section` / `settings.section.icon` | 通过 | 两个 occupant 都 `active: true` |
| 插件详情 `plugins.detail.badge` | 通过 | occupant `token-monitor-open-settings` `active: true` |
| React 19 运行时 | 通过 | 未使用 `ReactDOM.render` / `findDOMNode` / `defaultProps` / `propTypes` |
| 主题 token | 通过 | 实际引用的 token 均存在 |
| 客户端服务 | 通过 | `layout` / `locale` / `sessions` / `slots` / `theme` 仍在 |
| `llm-pi-ai` 配置形状 | 通过 | `settingsPath: ["providers", provider]` 未变 |

渲染与功能层面已兼容。

---

## 已完成

### 声明最低 DSH 版本

`package.json` 增加了 `engines.dsh`：

```json
"engines": { "node": ">=22.5.0", "dsh": ">=0.2.2-rc.1" }
```

DSH 判定时允许预发布版本，实测 0.3.0-rc.1 可正常加载。徽标也按最低版本格式展示。

### 响应式标准 props

0.3.0 起每个 Slot 组件的 props 带 `useMobile` / `useMediaQuery`（`@deepseek-ai/dsh-client-ui-responsive` 注入）。插件已按「有就用官方口径、没有就回退」的方式接入，同时保留 0.2.2 的兼容路径。

| prop | 签名 | 插件用法 |
|---|---|---|
| `useMobile` | `() => boolean` | 徽标弹层 class、用量页布局分档 |
| `useMediaQuery` | `(query) => boolean` | 设置页「已适配供应商」窄屏判定 |

仍自算 UA 的场景只有 0.2.2 的回退分支（`props.useMobile` 不存在时）。

### 移动端布局

整页按设备切换，桌面端样式保持不变：

- 用量页头部三行、统计卡两列、趋势图 200px、热力图近半年；
- 供应商统计可横滑、请求记录与使用排行精简列；
- 数据来源四列 + 卡片内横向滚动；
- 模型定价卡片列表与卡片编辑；
- 分页紧凑模式、筛选下拉限宽。

### 浮层与视口

- 弹层按设备判定：手机居中定宽 360px，桌面保持 340px 下拉；
- 弹层高度改用 `100dvh`，软键盘/地址栏收起时不再裁切；
- 悬浮提示定位改用文档视口（`documentElement.clientWidth/Height`），滚动条存在时也能收拢。

`useDocumentPortal` / `useDocumentViewport` 没有直接用——提示层是模块级单例，不在 React 树内，拿不到 slot props。

### 未适配供应商入口

徽标未适配时显示「插件未适配，点击申请」；弹层卡片显示「该供应商暂未适配，点击申请适配」，整句可点，打开预填好的 GitHub issue 表单（供应商名 / 提供方 id / 环境，含 API Key 说明）。

### 徽标排序

会话头部工具条里的 order 从 `-99` 改为 `-9`：

```
[后台任务指示器 -10] [本插件徽标 -9] [自动化任务 -5] [更多] [展开]
```

任务标签出现或消失时，徽标不再被推挤。

---

## 待定事项

### 插件路由的鉴权策略

0.3.0 把整个应用放到了认证门禁之后（`webServer.register` 的 `auth` 默认 `required`）。我们的路由没写 `auth`，因此：

| 调用方 | 结果 |
|---|---|
| 浏览器页面（同源 Cookie） | 正常 |
| `curl` / 脚本 / 第三方集成 | 401 |

对照同一实例：`/`（首页）与 `/api/remote.mux`（官方 API）同样是 401 —— 这是全局策略，不是插件缺陷。**用户可见功能不受影响。**

两个选择：

- **保持现状（默认）**：全部走认证，只补文档说明——脚本排障需先从启动 URL 拿 Cookie；
- **只读接口显式匿名**：GET 路由声明 `auth: 'anonymous'`，写路由保持 `required`。安全性靠 DSH 的来源检查 + 插件自己的 Host/Origin 校验兜底。

目前代码保持前者，尚未改动。

---

## 0.3.0 的新增能力（备查）

### 响应式 props

见上文「已完成」。另外两个尚未使用的：

| prop | 用途 |
|---|---|
| `useDocumentPortal` | 渲染到文档层，避免被容器裁剪 |
| `useDocumentViewport` | 订阅视口尺寸 |

### 新增插槽

| 插槽 | 类型 / 作用域 | ownerProps | 位置 |
|---|---|---|---|
| `conversation.chat.assistant-actions` | list / session | `{ messageId }` | 每条已定稿助手消息的动作行 |
| `conversation.chat.turnTail` | list / session | — | 每个 Turn 结束时、动作行之前 |
| `conversation.session.panel.section` | list / session | `{ presentation, dismissOverlay }` | 会话右侧面板的自定义 section |
| `settings.models.provider-card` | keyed / root | `{ entryKey }` | 设置 → 模型 → 提供方卡片扩展区 |
| `settings.models.footer` | list / root | — | 提供方列表下方 |
| `settings.general.group.*` | list / root | — | 常规设置分组项 |
| `plugins.tab` | list / root | `install` / `update` / `openPackage` | 插件页一级标签页 |
| `plugins.detail.badge` / `plugins.detail.actions` | list / root | `{ subject }` | 插件详情页标题旁 / 动作区（已使用） |

### 新的可选 bundle

| bundle | 作用 |
|---|---|
| `dsh-timeline` | 任务树 + 进度条替代 Todo |
| `dsh-experimental-forge-bundle` | 变更请求面板 + Git worktree |
| `dsh-experimental-liveshare` | 通过独立 Relay 共享会话 |
| `dsh-client-ui-connectors` | 插件页「连接器」标签页 |
| `dsh-experimental-plugin-market-bundle` | 自定义插件索引 |
| `dsh-read-aloud-bundle` | 朗读助手回复 |
| `dsh-office-frame-forwarding-bundle` | 桌面端 Office 只读预览 |

### 移除项

`@deepseek-ai/dsh-client-ui-rewind`、`ctx.rewind`、`rewind` Remote 被移除。插件未使用，无影响。

---

## 后续可做（未开工）

| 项 | 说明 | 前置条件 |
|---|---|---|
| 提供方卡片适配状态 | 设置 → 模型里直接显示该供应商是否适配、余量多少 | 暂无，数据现成 |
| 助手消息费用 | 每条回复的动作行显示该条费用（token 官方已有，不重复） | `usage_requests` 加 `message_id` 列并回填历史 |
| 提示层改用 `useDocumentPortal` | 彻底摆脱手工挂载到 body | 需把提示层改造成 React 组件 |

---

## 新增插槽的用途评估

逐个插槽插了高亮探针做肉眼确认，逐个取舍如下。

### 助手消息动作行（`conversation.chat.assistant-actions`）

**位置**：每条已定稿助手消息底部的动作行。

**官方已经给的**：token 计数与其入口。**不要再做一份。**

**可以补的**：这一条回复的**费用**（token × 单价，随模型定价表换算）。

- 只显示金额，例如 `¥0.03`；没有定价数据就不显示；
- 动作行空间紧，不放单位换算说明；
- 查不到或未定价时静默隐藏，不挂红字。

**数据前置**：会话日志里同一条 `assistant/message` 事件同时带 `message.id` 与 `usage`，我们折叠时没存 `message.id`。

1. `usage_requests` 加 `message_id TEXT`（`ALTER TABLE ... ADD COLUMN`，幂等）；
2. 折叠器写行时带上 `event.data.message.id`；
3. 历史行异步回填（`WHERE message_id IS NULL`）；
4. 新接口 `GET /token-monitor/usage/by-message?id=`。

**工作量**：大（加列 + 回填 + 接口）；**价值**：单条回复的成本可追溯。

### Turn 末尾（`conversation.chat.turnTail`）

**位置**：每个 Turn 结束处、动作行之前，占**独立一整行**。

空间比动作行宽得多，但我们目前没想清楚这一行该承载什么：单轮汇总（耗时 / token / 费用）与官方已有的统计重复，工具调用次数之类的信息又不够有用。

**结论**：暂不做，等有明确想要的信息再说。

### 提供方卡片扩展（`settings.models.provider-card`）

**位置**：设置 → 模型 → 每个提供方卡片内部（已用探针确认可见）。

**做什么**：这张卡片对应的供应商**适配状态 + 即时结论**。用户在设置里刚配完一个模型，最想知道的就是「这东西我们认不认、能不能看到余量」。

| 场景 | 显示 |
|---|---|
| 已适配且能查到 | `已适配 · 余量 82%` |
| 已适配但查询失败 | 失败短句（如「未配置 API Key」「查询失败」） |
| 未适配 | `该供应商暂未适配，点击申请适配`（复用已有 issue 表单） |
| 刚保存、状态未回 | `检测中…` |

**注册要点**（探针踩过的坑）：这是 **keyed** 插槽，注册项要求 `key`（不是 `id`），且 `key` 必须等于该卡片的 **adapter namespace**（官方以 `entryKey` 派发），例如 `llm-pi-ai`。写错就一处都不渲染。

**数据**：复用现有 adapter 快照，不额外请求。

**工作量**：小。

### 不采用的插槽

| 插槽 | 不用的原因 |
|---|---|
| `conversation.session.panel.section` | 会话用量在弹层里已经能看到，面板再放一份是重复 |
| `settings.models.footer` | 「适配状态」放在提供方卡片内更贴近操作现场，这里不再重复 |
| `settings.general.group.*` | 我们的配置属于专项设置，塞进「显示 / 交互」等通用分组会显得零散 |
| `plugins.tab` | 暂时没有需要整页承载的内容；将来若做「适配申请页 / 供应商浏览」再启用 |

### 已在使用的插槽

| 插槽 | 用途 |
|---|---|
| `plugins.detail.badge` | 「打开设置」 |
| `plugins.detail.actions` | 「返回对话 · 标题」 |
