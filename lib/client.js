/**
 * dsh-token-monitor — 客户端。
 *
 * 手写 __ModuleLoader__ 懒 CJS 格式（与 dsh 内置客户端插件的产物一致），
 * 因此无需任何构建步骤：编辑本文件后 dsh-client-hmr 的轮询会发现内容
 * 变化并热替换这个插件。
 *
 * 行为：向会话头部右侧的 conversation.session.header.utilities 列表槽注册
 * 一个余量监控组件。徽标显示当前会话所用模型对应供应商的关键余量指标；
 * 点击弹出详情层：当前供应商卡片、本会话 token 用量（useProjection 投影）、
 * 以及“全部提供方监控”折叠区（Host 路由返回的所有供应商）。
 */
window.__ModuleLoader__.load({
	id: "dsh-token-monitor",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		var React = require("react");
		var h = React.createElement;

		var OVERVIEW_URL = "/token-monitor/overview";
		var POLL_MS = 60; // 默认轮询周期（秒）

		/**
		 * 告警阈值。**只有一档：红 = 告急**，正常一律用默认字色（不染绿、不染橙）——
		 * 绿/橙常态着色会让"余量还够"也一直抢视觉注意力。
		 * - 订阅额度（quota）：**时间窗进度条与徽标共用同一条红线**——任一窗口
		 *   （5h / 7d / 30d / month，含编程用量）已用 ≥ `RED_PCT` 即报红。
		 *   弹层进度条也是这个标准，两处颜色永远一致。
		 * - 按量余额（balance）：快照带 `alertThreshold`（用户在平台自设的预警线）就按它判；
		 *   没有则余额 ≤ `BALANCE_ERR_AMOUNT` 报红，按各自币种的**原值**判。
		 */
		var RED_PCT = 90;                // 时间窗已用% ≥ 此值 → 红（徽标 + 进度条共用）
		var BALANCE_ERR_AMOUNT = 5;      // 无预警线时：余额 ≤ 5 → 红

		/** 长周期周期集合（7d/30d/月）：徽标三级降级的判定依据（判色不再依赖它）。 */
		var LONG_PERIODS = { "7d": true, "30d": true, month: true };

		/** 编程专项额度（scope=code）的独立标签：与「5小时用量／本周期用量」句式统一。 */
		var SCOPE_CODE_LABEL = LANG === "en" ? "Code usage" : "编程用量";

		/**
		 * DSH 路由 provider id（session.models current.provider / request/context）→
		 * 本插件 overview provider id。旧写法（deepseek-official）由服务端下发的
		 * 映射登记表别名表归并，客户端不再自带表（见 canonicalProvider）。
		 */

		/** 语义色统一入口（单一来源）。0.2.1 起 DSH 移除了 --dsw-alias-error/success/warning、
		 *  --dsw-alias-state-business-on-primary、--dsw-alias-state-business-primary-soft，
		 *  官方真名是 --dsw-alias-state-*-primary（浅/深色各一档）。这里集中定义：基色跟随主题、
		 *  兜底用 0.2.1 主题实值；同族透明度一律由 *Rgb 三元组拼出，避免散落写死的旧色值。
		 *  图表调色板（STAT_COLORS / 趋势序列 / MODEL_BAR_PALETTE）是显式配色，不在此列。 */
		var PALETTE = {
			error: "var(--dsw-alias-state-error-primary, #ec1313)",
			success: "var(--dsw-alias-state-success-primary, #22c55e)",
			warning: "var(--dsw-alias-state-warn-primary, #f59e0b)",
			primary: "var(--dsw-alias-state-business-primary, #4176e6)",
			onPrimary: "#ffffff",
			errorRgb: "236,19,19",
			successRgb: "34,197,94",
			primaryRgb: "65,118,230",
		};

		/** apply 闭包里捕获的连接 API 句柄（connection 由 inject 保证已就绪；≤0.1.1 有 .api）。 */
		var apiRef = { current: null };
		/** apply 时的 cordis 上下文：按名字探取宿主服务（ctx.get('shortcuts')）用，取不到保持 null。 */
		var pluginCtxRef = { current: null };
		/**
		 * DSH 0.1.2+ 的类型化 Remote 命名空间服务句柄（remote.session）。
		 * apply 时经 ctx.inject 动态探测：老版本没有该服务，注入永不回调，
		 * 保持 null 即可（不影响老版本 legacy 通道）。
		 */
		var remoteSessionRef = { current: null };
		/** 官方 sessions 客户端服务句柄（binding() 服务，见 service.d.ts）；供 resolveCurrentModel 取模型。 */
		var sessionsRef = { current: null };
		/** DSH 主题服务句柄（dsh-client-ui-theme；apply 时经 ctx.get 取、缺失则由 ctx.inject 补）。 */
		var themeServiceRef = { current: null };
		/** slots 服务句柄：账号渠道充值按钮探测/触发官方平台页面（shell.overlay 条目）用。 */
		var slotsServiceRef = { current: null };

		/**
		 * 当前是否为深色外观，三级判定：
		 *  1. theme 服务 getTheme().active.colorScheme —— 权威（已解析 system 偏好）；
		 *  2. body[data-ds-dark-theme] —— 宿主打在 body 上的暗色标记（设计令牌的暗色分支
		 *     就写在这个选择器里），比"量背景亮度"可靠：body 的背景在新版布局里可能仍是
		 *     浅色/透明，光靠亮度会在暗色主题下判成 light；
		 *  3. 兜底：读 body 计算背景的相对亮度（<0.5 判深色）。
		 */
		function isDark() {
			var ts = themeServiceRef.current;
			if (ts) {
				try {
					var snap = ts.getTheme();
					if (snap && snap.active && snap.active.colorScheme) return snap.active.colorScheme === "dark";
				} catch (_e) { /* 落到属性/亮度兜底 */ }
			}
			try {
				if (document.body.hasAttribute("data-ds-dark-theme")) return true;
			} catch (_e1) { /* 无 DOM：继续亮度兜底 */ }
			try {
				var bg = window.getComputedStyle(document.body).backgroundColor;
				var m = bg.match(/[\d.]+/g);
				if (m && m.length >= 3) {
					return (0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]) / 255 < 0.5;
				}
			} catch (_e2) { /* 忽略 */ }
			return false;
		}

		/**
		 * 需要框架保证就绪的服务（Cordis fiber inject = 硬闸门：任一服务缺失即
		 * epoch=INACTIVE → 永不 apply，且**没有超时**）。
		 * 因此这里只放**新旧版都提供**的基础服务；0.1.7 才有的 sessions / remote
		 * 一律不进 inject，改用 ctx.get + ctx.inject 双路探测（见 apply 内），
		 * 缺服务时静默回退旧通道——否则旧版 DSH 上插件会彻底不启动。
		 */
		var inject = ["slots", "connection", "locale", "theme"];

		/* ------------------------------ 语言（方案 B） ------------------------------ */
		/**
		 * 跟随 DSH 设置的语言（zh/en）。模块级 t + LANG：apply 时用 ctx.locale 绑定
		 * 命名空间字典并监听 locale/change 刷新引用；框架在语言切换时会自动重渲染
		 * 所有 slot 出口，组件读到的是新 t/LANG。t 未绑定（兜底）时返回 key 原文。
		 */
		var NS = "token-monitor";

		/** 插件包名：官方插件页/插槽里用来判断"是不是我们自己的页面"。 */
		var PLUGIN_NAME = "dsh-token-monitor";
		var t = function (key) { return key; };
		var LANG = "zh";

		/**
		 * 时间窗展示文案：协议只给 `period` 枚举（5h/7d/30d/month），文案由前端映射。
		 * 每项 [完整名, 短名]：完整名用于弹层明细，短名用于徽标与「全部提供方」列表。
		 * month = 计费周期（按订购日滚动，28~31 天），不是日历月，故用「本周期」避免歧义；
		 * 30d = 严格滚动 30 天，两者语义不同。
		 */
		var PERIOD_LABEL = LANG === "en"
			? {
				"5h": ["5h usage", "5h"],
				"7d": ["7d usage", "7d"],
				"30d": ["30d usage", "30d"],
				month: ["period usage", "cycle"],
			}
			: {
				"5h": ["5小时用量", "5h"],
				"7d": ["7天用量", "7d"],
				"30d": ["30天用量", "30d"],
				month: ["本周期用量", "周期"],
			};

		/** zh/en 字典（命名空间 token-monitor）。key 按区块组织，英文缺失回退中文。 */
		var DICT = {
			zh: {
				// —— 单位 / 格式化 ——
				"unit.trillion": " 万亿",
				"unit.hundredMillion": " 亿",
				"unit.tenThousand": " 万",
				"unit.second": " 秒",
				"countdown.refreshing": "正在刷新…",
				// —— 徽标 / 弹层 ——
				"entry.quotaMonitor": "余量监控",
				"entry.title": "Token 监控",
				"entry.hasUpdate": "新版本",
				"entry.hasUpdateTip": "新版本：v{version}",
				"entry.feedback": "反馈",
				"entry.feedbackTip": "问题反馈与建议",
				"entry.feedbackEnvDesktop": "DSH 桌面版",
				"entry.feedbackEnvWeb": "DSH Web 端",
				// 预制正文：用户只需写「描述」，环境信息放在分隔线后面自动带上。
				"entry.feedbackTitle": "[反馈与建议] ",
				"entry.feedbackBody": "**描述**：\n\n\n\n---\n插件版本 {version} · {env} · {provider} · {model}\n",
				"entry.allProviders": "全部提供方（{n}）",
				"entry.updatedAt": "▸ 更新于 {time}",
				"entry.fetchFailed": "拉取失败",
				"entry.refreshing": "刷新中…",
				"entry.refresh": "刷新",
				"entry.syncing": "同步中…",
				"entry.sync": "同步",
				"entry.syncRetry": "重试",
				"entry.syncDone": "已同步 {n} 条",
				"entry.syncFailed": "同步失败",
				"entry.syncAutoFailed": "自动同步失败，点击重试",
				"entry.syncSkipped": " · 未知应用跳过 {n} 条",
				"entry.syncCloseIn": "{n}s 后关闭",
				"entry.syncDetected": "检测到 {name} 有 {n} 条请求记录可同步",
				"entry.currentSession": "当前会话（{title}）",
				"entry.openUsage": "在主区打开该会话的用量统计",
				"entry.usageDetail": "用量详情",
				"entry.openSite": "打开官网（充值 / 续费）",
				"entry.topUp": "充值",
				"entry.renew": "续费",
				"entry.unsupported": "插件未适配，敬请期待",
				"entry.applyAdapter": "该供应商暂未适配，点击申请适配",
				"entry.applyAdapterTip": "向我们申请适配该供应商",
				"entry.applyAdapterTitle": "[适配申请] {name}",
				"entry.applyAdapterBody":
					"### 申请适配的供应商\n\n" +
					"- 供应商名称：{name}\n" +
					"- 提供方 id：{id}\n" +
					"- Base URL：{baseURL}\n" +
					"- **官网 / 平台地址（必填）**：\n" +
					"- API 文档地址：\n" +
					"- 需要的凭证（API Key）：\n\n" +
					"> API Key 非必填。如愿意提供，建议**新建一个单独的 Key**（也方便您核对用量）。\n" +
					"> 仅用于查询余量，不会发起对话、不会消耗额度；若愿意提供，建议通过邮件 2764219356@qq.com 发送；若无顾虑，也可直接贴在本 issue 中。\n\n" +
					"> 另外，近期为了适配新平台，我已经订阅了不少平台套餐；后续可能需要等目前的订阅消耗一段时间后，再继续订阅新平台测试。如果你希望尽快适配，还是希望您能够提供一个可用的测试 API Key（建议新建 Key，部分平台可监控不同 Key 的用量），我会优先验证。\n\n" +
					"### 补充说明\n\n" +
					"有其它补充信息可以写在这里。\n\n" +
					"### 环境\n\n" +
					"- 插件版本：{version}\n" +
					"- 运行环境：{env}\n",
				"adapter.dialogTitle": "关于适配申请",
				"adapter.dialogIntro": "适配新平台需要单独的账号和套餐，还要在真实环境中验证并持续跟进接口变化。维护者难以同时为很多平台订阅和测试。",
				"adapter.dialogLimitations": "此外，有些平台受规则限制，只能登录控制台查询，或需要特定账号权限、缺少可验证环境，因此部分申请的适配会比较慢，甚至无法完成，还请理解。",
				"adapter.dialogSelfTitle": "自己适配（推荐）",
				"adapter.dialogSelf": "如果你熟悉该平台，且又是一名开发者，自己接入通常更快：前端不用改，在服务端新增一个抓取器并提交 PR 即可。",
				"adapter.guide": "试试自适配",
				"adapter.continue": "继续提交申请",
				"adapter.cancel": "取消",
				// —— 供应商卡片 / 会话用量 ——
				"card.currentModel": "当前模型",
				"card.routeUnmonitored": "当前路由 {p}/{m} 未配置监控",
				"card.modelNotIdentified": "尚未识别当前模型",
				"card.queryFailed": "查询失败",
				"card.noApiKey": "未配置 API Key",
				"card.unsupported": "插件未适配，点击申请",
				"card.noPlan": "无订阅",
				"credential.title": "配置凭证",
				"credential.configure": "配置凭证",
				"credential.save": "保存",
				"credential.saving": "保存中…",
				"credential.cancel": "取消",
				"credential.saveFailed": "保存失败",
				"credential.showSecret": "显示密钥",
				"credential.hideSecret": "隐藏密钥",
				"credential.required": "请填写 {field}",
				"credential.reconfigureSuffix": "，点击重新配置",
				"credential.openHelp": "打开配置页面",
				"credential.storageNote": "凭证只保存在本机插件配置文件中，不会发送到其他地方。",
				"credential.recommended": "推荐",
				"credential.oauthIntro": "将打开阿里云官方授权页面。插件只用于查询额度，不会发起对话或消耗额度。",
				"credential.oauthOpen": "打开授权页面",
				"credential.oauthStarting": "正在打开授权页面…",
				"credential.oauthWaiting": "等待浏览器完成授权…",
				"credential.oauthReopen": "重新打开授权页面",
				"credential.oauthCopy": "复制链接",
				"credential.oauthCopied": "已复制",
				"credential.oauthExpired": "授权已过期，请重新登录",
				"credential.oauthDenied": "已取消授权",
				"credential.oauthFailed": "登录服务暂时不可用，请稍后重试",
				"credential.oauthClose": "关闭",
				"extra.withProgress": "{label}（余额 {amount}，周期消费 {used} / {limit}）",
				"extra.withBalance": "{label}（余额 {amount}）",
				"extra.progressText": "周期消费 {used} / {limit}",
				"extra.unlimited": "无限制",
				"card.noSessionData": "该会话暂无用量数据",
				"card.noProviderData": "暂无供应商数据",
				"card.remaining": "{label} 余 ",
				"card.amountDetail": "已用 {used} / 总额度 {total} {unit}",
				"card.expiresSuffix": " (到期 {date})",
				"checkin.checked": "已签到",
				"checkin.unchecked": "未签到",
				"checkin.unknown": "未知",
				"checkin.checking": "查询中",
				"checkin.signing": "签到中",
				"checkin.error": "签到失败",
				"checkin.deviceChecked": "设备已签到",
				"checkin.pending": "{n} 个账号未签到",
				"checkin.allChecked": "全部账号已签到",
				"checkin.oneClick": "一键签到",
				"checkin.signingNow": "签到中…",
				"checkin.doneCount": "已签到 {n} 个",
				"checkin.failCount": "失败 {n} 个",
				"checkin.pendingCount": "未确认 {n} 个",
				"checkin.requestFailed": "签到请求失败",
				"checkin.noUnchecked": "没有未签到的账号",
				"checkin.statusUnknown": "签到状态未知",
				"checkin.statusQueryFailed": "签到状态查询失败",
				// —— token 构成瓦片 ——
				"tile.input": "新增输入",
				"tile.output": "输出",
				"tile.cacheHit": "缓存命中",
				"tile.cacheWrite": "缓存创建",
				"tile.total": "总消耗",
				"tile.hitRate": "缓存命中率",
				// —— 用量页通用 ——
				"usage.tab": "用量",
				"usage.loading": "加载中…",
				"usage.loadFailed": "加载失败",
				"usage.retry": "重试",
				"usage.refreshing": "刷新中…",
				"usage.refresh": "刷新",
				"usage.noWindowData": "窗口内暂无数据",
				"usage.noRecords": "暂无记录",
				"usage.totalRecords": "共 {n} 条记录",
				"usage.windowToday": "当天",
				"usage.windowYesterday": "昨天",
				"usage.windowThisMonth": "当月",
				"usage.windowAll": "全部",
				"usage.windowDays": "{d}天",
				"usage.windowCustom": "自定义",
				"usage.rangeApply": "应用",
				"usage.rangePickEnd": "点选结束日期",
				"usage.rangeTip": "自定义区间（含首尾两天）",
				"usage.rangeDays": "共 {n} 天",
				"usage.rangeOneDay": "共 1 天",
				"usage.rangePrevMonth": "上个月",
				"usage.rangeNextMonth": "下个月",
				"usage.rangePrevYear": "上一年",
				"usage.rangeNextYear": "下一年",
				"usage.weekdays": "一,二,三,四,五,六,日",
				"usage.rangeThisWeek": "本周",
				"usage.rangeLastWeek": "上周",
				"usage.rangeLastMonth": "上月",
				"usage.rangeLast90": "90天",
				"usage.rangeThisYear": "今年",
				"usage.rangeLastYear": "去年",
				// —— 统计卡 ——
				"stat.totalTokens": "总消耗 Tokens",
				"stat.requests": "请求次数",
				"stat.cost": "预估费用",
				"stat.avgTps": "平均 TPS",
				"stat.input": "新增输入",
				"stat.cacheHit": "缓存命中",
				"stat.output": "输出",
				"stat.hitRate": "缓存命中率",
				// —— 趋势图 ——
				"trend.title": "使用趋势",
				"trend.note": "（实时增量 · 受筛选条件影响 · 缓存命中与新增输入/输出量级差过大时，后者在图中几乎不可见）",
				// 手机端共用短说明（供应商统计 / 使用排行 / 请求记录）
				"note.noFilter": "（不受筛选条件影响）",
				"trend.series.input": "新增输入",
				"trend.series.cacheRead": "缓存命中",
				"trend.series.output": "输出",
				"trend.series.cost": "预估费用",
				"trend.tooltipTotal": "总消耗",
				"bars.tooltipTotal": "累计",
				"trend.series.requests": "请求次数",
				"trend.series.tps": "平均TPS",
				// —— 供应商统计 ——
				"prov.title": "供应商统计",
				"prov.note": "（历史全量 · 不受筛选条件影响）",
				"prov.times": " 次",
				// —— 热力 ——
				"heat.title": "消耗热力",
				"heat.note": "（近一年 · 不受筛选条件影响 · 悬浮显示请求次数+消耗token）",
				"heat.noteMobile": "（不受筛选条件影响）",
				"heat.low": "少",
				"heat.high": "多",
				"heat.day0": "周日",
				"heat.day1": "周一",
				"heat.day2": "周二",
				"heat.day3": "周三",
				"heat.day4": "周四",
				"heat.day5": "周五",
				"heat.day6": "周六",
				// —— 请求记录 ——
				"rec.title": "请求记录",
				"rec.note": "（历史全量 · 不受筛选条件影响）",
				"rec.col.time": "时间",
				"rec.col.session": "会话",
				"rec.col.model": "模型",
				"rec.col.input": "新增输入",
				"rec.col.output": "输出",
				"rec.col.cacheRead": "缓存读",
				"rec.col.cost": "预估费用",
				"rec.col.tps": "TPS",
				"rec.col.client": "客户端",
				"rec.col.provider": "提供方",
				"rec.col.source": "来源",
				"rec.sourceDsh": "DSH 日志",
				"rec.pagePlaceholder": "页码",
				"rec.perPage": "{n} 条/页",
				"rec.perPagePlaceholder": "条/页",
				"rec.go": "跳转",
				// —— 排行 ——
				"rank.title": "使用排行",
				"rank.note": "（历史全量 · 不受筛选条件影响 · 默认按照模型排行）",
				"rank.col.model": "模型",
				"rank.col.provider": "供应商",
				"rank.col.client": "客户端",
				"rank.col.input": "新增输入",
				"rank.col.output": "输出",
				"rank.col.cacheRead": "缓存读",
				"rank.col.tps": "平均TPS",
				"rank.cost": "预估费用",
				"rank.noData": "暂无数据",
				"rank.combo.models": "模型",
				"rank.combo.providers": "供应商",
				"rank.combo.clients": "客户端",
				"rank.totalTokens": "总消耗Tokens",
				"rank.requests": "请求次数",
				"rank.totalRows": "共 {n} 项",
				// —— 筛选 ——
				"filter.client": "客户端",
				"filter.provider": "供应商",
				"filter.model": "模型",
				"filter.all": "全部",
				// —— 数据来源 ——
				"src.title": "数据来源",
				"src.note": "（DSH 记录支持导入/导出跨设备同步；CC 记录支持自动导入与手动上传 db 文件；数据同步 5 分钟一次）",
				"src.noteMobile": "（数据同步 5 分钟一次）",
				"src.foldWarn.title": "检测到日志格式变化：",
				"src.foldWarn.hint": "通常由 DSH 版本更新引起，插件会在后续版本适配；已记录的数据不受影响，可以继续使用。",
				"src.foldWarn.noHeader": "{n} 个会话日志读取失败（日志格式可能已变化）",
				"src.foldWarn.unreadable": "{n} 个日志文件有损坏帧或超大帧",
				"src.foldWarn.unrecognized": "{n} 个日志文件名无法识别（DSH 可能改了命名规则）",
				"src.foldWarn.emptyUsage": "{n} 个会话有事件但未产出用量（记录格式可能已变化）",
				"src.col.source": "来源",
				"src.col.desc": "简要说明",
				"src.col.dir": "目录",
				"src.col.lastUpdate": "最近更新",
				"src.col.lastSync": "最近同步",
				"src.syncRows": "{n} 条",
				"src.col.action": "操作",
				"src.dshLogs": "DSH 会话日志",
				"src.dshDesc": "本工具的会话日志（自动增量采集，可手动导入/导出跨设备同步）",
				"src.ccDesc": "CC 汇总的其他客户端请求记录（手动导入，已排除 DSH 数据）",
				"src.openDir": "打开目录",
				"src.export": "导出",
				"src.import": "导入",
				"src.exporting": "正在导出 DSH 用量…",
				"src.exported": "已导出 {n} 条明细 · {m} 天聚合",
				"src.exportFailed": "导出失败",
				"src.importingDsh": "正在导入 DSH 用量…",
				"src.dshImported": "已导入 {n} 条（重复跳过 {s} 条）",
				"src.dshImportedRollup": "已合并 {m} 行历史汇总（明细无新增）",
				"src.dshImportedDup": "没有新记录：文件里的 {s} 条本机已存在",
				"src.dshImportedEmpty": "文件里没有可导入的用量记录",
				"src.importDshFailed": "导入失败",
				"src.delete": "删除",
				"src.importing": "正在导入 CC 使用记录…",
				"src.deleting": "正在删除 CC 数据…",
				"src.confirmDelete": "确认删除全部 CC 导入的数据？此操作不可撤销。",
				"src.confirm": "确认",
				"src.cancel": "取消",
				"src.imported": "已导入 {n} 条",
				"src.importSameDevice": "这是本机自己的数据库文件，无需导入",
				"src.importedRollup": "已合并 {m} 行历史汇总（明细已在 CC 侧清理）",
				"src.importedRollupExtra": "，另合并 {m} 行历史汇总",
				"src.importSkipped": " · 未知应用跳过 {n} 条",
				"src.deleted": "已删除 {n} 条 CC 数据",
				"src.deleteFailed": "删除失败",
				"src.confirmDeleteDsh": "确认删除全部 DSH 数据？含手动导入的部分（需重新导入），本机日志下一轮会自动重扫。不可撤销。",
				"src.deletingDsh": "正在删除 DSH 日志数据…",
				"src.deletedDsh": "已删除 {n} 条 DSH 日志数据",
				"src.importFailed": "导入失败",
				// —— 聚焦横幅 ——
				"focus.current": "当前会话",
				"focus.clear": "取消聚焦",
				// —— 说明文案 ——
				"note.costFormula": "预估费用 = token 用量 × 模型定价（可在下方自行维护）· 仅供参考、非实际账单 · 当前汇率 1 USD ≈ {rate} CNY",
				// 供应商展示名已改由映射登记表下发（含中英双语），不再走 i18n 键
				// —— 图表加载 ——
				"chart.loading": "图表加载中…",
				"chart.loadFailed": "图表库加载失败（/token-monitor/echarts.min.js 不可用）",
				// —— 设置页 ——
				"settings.title": "Token 监控",
				"settings.defaultDays": "默认时间窗",
				"settings.defaultDays.hint": "打开「用量」页时默认显示的时间范围",
				"settings.pollMs": "余量刷新间隔",
				"settings.pollMs.hint": "余量值每隔 {sec} 秒重新获取一次",
				"settings.retentionDays": "请求记录保留时间",
				"settings.retentionDays.hint": "超过此时长的请求记录会被定期清理，不影响聚合统计与总量",
				"settings.save": "保存",
				"settings.reset": "放弃修改",
				"settings.saved": "保存成功",
				"settings.saveFailed": "保存失败",
				// —— 已适配供应商 ——
				"settings.adapters.title": "已适配供应商",
				"settings.adapters.hint": "插件已适配的提供方清单（含适配与真实响应验证状态），点击展开",
				"settings.adapters.loading": "加载中…",
				"settings.adapters.colVendor": "供应商",
				"settings.adapters.colProvider": "提供方",
				"settings.adapters.colAdapted": "是否适配",
				"settings.adapters.colVerified": "是否验证",
				"settings.adapters.yes": "是",
				"settings.adapters.verified": "已验证",
				"settings.adapters.pending": "待验证",
				"settings.adapters.note": "「是否验证」仅表示开发者是否已用真实凭证验证过该提供方。",
				// —— 模型定价 ——
				"settings.pricing.title": "模型定价",
				"settings.pricing.hint": "（单价 / 百万 token；未维护的用 pi-ai 刊例价兜底；只对新记录生效，历史费用不重算）",
				"settings.pricing.hintMobile": "（单价 / 百万 token）",
				"settings.pricing.loading": "加载中…",
				"settings.pricing.noData": "暂无定价",
				"settings.pricing.colAction": "操作",
				"settings.pricing.colModel": "模型",
				"settings.pricing.colMode": "定价",
				"settings.pricing.colCurrency": "币种",
				"settings.pricing.colCacheHit": "输入·命中",
				"settings.pricing.colInput": "输入·未命中",
				"settings.pricing.colOutput": "输出",
				"settings.pricing.colSince": "开始时间",
				"settings.pricing.colPeak": "高峰时段",
				"settings.pricing.colMultiplier": "高峰倍率",
				"settings.pricing.modeFixed": "固定",
				"settings.pricing.modeTime": "峰谷",
				"settings.pricing.add": "新增",
				"settings.pricing.edit": "编辑",
				"settings.pricing.save": "保存",
				"settings.pricing.cancel": "取消",
				"settings.pricing.saved": "已保存",
				"settings.pricing.saveFailed": "保存失败",
				"settings.pricing.namePlaceholder": "模型 id（如 k3）",
				"settings.version.title": "版本更新",
				"settings.version.current": "当前版本 v{v}",
				"plugins.backToChat": "返回对话",
				"plugins.openSettings": "打开设置",
				"settings.version.newInline": "检测到新版本 v{v}",
				"settings.version.downloaded": "已下载 v{v}",
				"settings.version.latest": "已是最新版本",
				"settings.version.upgrade": "更新",
				"settings.version.upgrading": "更新中…",
				"settings.version.upgradingPct": "更新中… {pct}%",
				"settings.version.restartHint": "重启方式：关闭当前进程后重新运行（桌面版：退出应用后重新打开）",
				"settings.version.okDesktop": "✓ 已更新，重启桌面应用后生效",
				"settings.version.okHosted": "✓ 已更新，重启 dsh web 后生效",
				"settings.version.failed": "更新失败",
				"settings.version.channelLink": "本地挂载",
			},
			en: {
				// —— 单位 / 格式化（en 下 fmtTokens/fmtAxisTokens 直接千分位，不压缩；单位 key 仅兜底） ——
				"unit.trillion": "T",
				"unit.hundredMillion": "e8",
				"unit.tenThousand": "K",
				"unit.second": "s",
				"countdown.refreshing": "Refreshing…",
				// —— 徽标 / 弹层 ——
				"entry.quotaMonitor": "Quota Monitor",
				"entry.title": "Token Monitor",
				"entry.hasUpdate": "Update",
				"entry.hasUpdateTip": "Update available: v{version}",
				"entry.feedback": "Feedback",
				"entry.feedbackTip": "Questions, bug reports and suggestions",
				"entry.feedbackEnvDesktop": "DSH desktop",
				"entry.feedbackEnvWeb": "DSH Web",
				// Prefilled body: the user only writes the description; environment is appended below the rule.
				"entry.feedbackTitle": "[Feedback & suggestions] ",
				"entry.feedbackBody": "**Description**:\n\n\n\n---\nPlugin {version} · {env} · {provider} · {model}\n",
				"entry.allProviders": "All Providers ({n})",
				"entry.updatedAt": "▸ Updated {time}",
				"entry.fetchFailed": "Fetch failed",
				"entry.refreshing": "Refreshing…",
				"entry.refresh": "Refresh",
				"entry.syncing": "Syncing…",
				"entry.sync": "Sync",
				"entry.syncRetry": "Retry",
				"entry.syncDone": "Synced {n} records",
				"entry.syncFailed": "Sync failed",
				"entry.syncAutoFailed": "Auto sync failed, click to retry",
				"entry.syncSkipped": " · {n} unknown app(s) skipped",
				"entry.syncCloseIn": "Close in {n}s",
				"entry.syncDetected": "{name} has {n} pending request records to sync",
				"entry.currentSession": "Current Session ({title})",
				"entry.openUsage": "Open usage stats for this session in main area",
				"entry.usageDetail": "Usage Details",
				"entry.openSite": "Open provider site (top-up / renew)",
				"entry.topUp": "Top Up",
				"entry.renew": "Renew",
				"entry.unsupported": "Plugin not supported yet",
				"entry.applyAdapter": "This provider is not supported yet — request support",
				"entry.applyAdapterTip": "Ask us to support this provider",
				"entry.applyAdapterTitle": "[Adaptation request] {name}",
				"entry.applyAdapterBody":
					"### Provider to support\n\n" +
					"- Provider name: {name}\n" +
					"- Provider id: {id}\n" +
					"- Base URL: {baseURL}\n" +
					"- **Website / dashboard (required)**:\n" +
					"- API docs:\n" +
					"- Required credential (API key):\n\n" +
					"> The API key is optional. If you'd like to share one, a **dedicated key** is recommended (also handy for checking usage).\n" +
					"> Used only for quota queries — no chat requests, no credits consumed. If you'd like to share one, email it to 2764219356@qq.com; or paste it here if you don't mind.\n\n" +
					"> Also, I have recently subscribed to a number of platform plans for adapter work; testing new platforms may have to wait until the current subscriptions are used up before I can subscribe to more. If you'd like support sooner, please provide a usable test API Key (a dedicated Key is recommended; some platforms track usage per key). I will verify it first.\n\n" +
					"### Notes\n\n" +
					"Anything else you'd like to add.\n\n" +
					"### Environment\n\n" +
					"- Plugin: {version}\n" +
					"- Runtime: {env}\n",
				"adapter.dialogTitle": "About adapter requests",
				"adapter.dialogIntro": "Supporting a new platform requires a separate account and plan, validation in a real environment, and ongoing work as APIs change. It is not practical for the maintainer to keep subscriptions and testing for many platforms at once.",
				"adapter.dialogLimitations": "In addition, some platforms only allow quota checks through a signed-in console, require special account permissions, or lack a testable environment. As a result, some requests may take longer or cannot be completed. Thank you for understanding.",
				"adapter.dialogSelfTitle": "Self-adapt (recommended)",
				"adapter.dialogSelf": "If you are familiar with the platform and are a developer, adding the adapter yourself is usually faster: no frontend changes are needed, just add a fetcher on the server and submit a PR.",
				"adapter.guide": "Try adding it yourself",
				"adapter.continue": "Continue to request",
				"adapter.cancel": "Cancel",
				// —— 供应商卡片 / 会话用量 ——
				"card.currentModel": "Current Model",
				"card.routeUnmonitored": "Route {p}/{m} has no monitoring configured",
				"card.modelNotIdentified": "Model not identified",
				"card.queryFailed": "Query failed",
				"card.noApiKey": "API key not configured",
				"card.unsupported": "Plugin not supported — request it",
				"card.noPlan": "No subscription",
				"credential.title": "Configure credentials",
				"credential.configure": "Configure credentials",
				"credential.save": "Save",
				"credential.saving": "Saving…",
				"credential.cancel": "Cancel",
				"credential.saveFailed": "Save failed",
				"credential.showSecret": "Show secret",
				"credential.hideSecret": "Hide secret",
				"credential.required": "Enter {field}",
				"credential.reconfigureSuffix": ", click to reconfigure",
				"credential.openHelp": "Open setup page",
				"credential.storageNote": "Credentials are stored only in this plugin's local config file and are not sent anywhere else.",
				"credential.recommended": "Recommended",
				"credential.oauthIntro": "This opens Alibaba Cloud's official authorization page. The plugin only queries quota — it never starts chats or consumes credits.",
				"credential.oauthOpen": "Open authorization page",
				"credential.oauthStarting": "Opening the authorization page…",
				"credential.oauthWaiting": "Waiting for browser authorization…",
				"credential.oauthReopen": "Reopen authorization page",
				"credential.oauthCopy": "Copy link",
				"credential.oauthCopied": "Copied",
				"credential.oauthExpired": "Authorization expired; please sign in again",
				"credential.oauthDenied": "Authorization was cancelled",
				"credential.oauthFailed": "The sign-in service is temporarily unavailable; please try again later",
				"credential.oauthClose": "Close",
				"extra.withProgress": "{label} (balance {amount}, spent {used} / {limit})",
				"extra.withBalance": "{label} (balance {amount})",
				"extra.progressText": "spent {used} / {limit}",
				"extra.unlimited": "unlimited",
				"card.noSessionData": "No usage data for this session",
				"card.noProviderData": "No provider data",
				"card.remaining": "{label} left ",
				"card.amountDetail": "Used {used} / total {total} {unit}",
				"card.expiresSuffix": " (expires {date})",
				"checkin.checked": "Checked in",
				"checkin.unchecked": "Not checked in",
				"checkin.unknown": "Unknown",
				"checkin.checking": "Checking",
				"checkin.signing": "Signing in",
				"checkin.error": "Check-in failed",
				"checkin.deviceChecked": "Device checked in",
				"checkin.pending": "{n} accounts not checked in",
				"checkin.allChecked": "All accounts checked in",
				"checkin.oneClick": "Check in all",
				"checkin.signingNow": "Checking in…",
				"checkin.doneCount": "Checked in {n}",
				"checkin.failCount": "Failed {n}",
				"checkin.pendingCount": "Unconfirmed {n}",
				"checkin.requestFailed": "Check-in request failed",
				"checkin.noUnchecked": "No unchecked accounts",
				"checkin.statusUnknown": "Check-in status unknown",
				"checkin.statusQueryFailed": "Could not query check-in status",
				// —— token 构成瓦片 ——
				"tile.input": "New Input",
				"tile.output": "Output",
				"tile.cacheHit": "Cache Hit",
				"tile.cacheWrite": "Cache Write",
				"tile.total": "Total",
				"tile.hitRate": "Cache Hit Rate",
				// —— 用量页通用 ——
				"usage.tab": "Usage",
				"usage.loading": "Loading…",
				"usage.loadFailed": "Failed to load",
				"usage.retry": "Retry",
				"usage.refreshing": "Refreshing…",
				"usage.refresh": "Refresh",
				"usage.noWindowData": "No data in this window",
				"usage.noRecords": "No records",
				"usage.totalRecords": "{n} records total",
				"usage.windowToday": "Today",
				"usage.windowYesterday": "Yesterday",
				"usage.windowThisMonth": "This month",
				"usage.windowAll": "All",
				"usage.windowDays": "{d}d",
				"usage.windowCustom": "Custom",
				"usage.rangeApply": "Apply",
				"usage.rangeTip": "Custom range (both ends inclusive)",
				"usage.rangeDays": "{n} days",
				"usage.rangeOneDay": "1 day",
				"usage.rangePrevMonth": "Previous month",
				"usage.rangeNextMonth": "Next month",
				"usage.rangePrevYear": "Previous year",
				"usage.rangeNextYear": "Next year",
				"usage.weekdays": "Mo,Tu,We,Th,Fr,Sa,Su",
				"usage.rangePickEnd": "pick an end date",
				"usage.rangeThisWeek": "This week",
				"usage.rangeLastWeek": "Last week",
				"usage.rangeLastMonth": "Last month",
				"usage.rangeLast90": "90d",
				"usage.rangeThisYear": "This year",
				"usage.rangeLastYear": "Last year",
				// —— 统计卡 ——
				"stat.totalTokens": "Total Tokens",
				"stat.requests": "Requests",
				"stat.cost": "Est. Cost",
				"stat.avgTps": "Avg TPS",
				"stat.input": "New Input",
				"stat.cacheHit": "Cache Hit",
				"stat.output": "Output",
				"stat.hitRate": "Cache Hit Rate",
				// —— 趋势图 ——
				"trend.title": "Usage Trend",
				"trend.note": "（live increment · affected by filters · cache-hit dwarfs input/output so the latter are nearly invisible）",
				"note.noFilter": "（not affected by filters）",
				"trend.series.input": "New Input",
				"trend.series.cacheRead": "Cache Hit",
				"trend.series.output": "Output",
				"trend.series.cost": "Est. Cost",
				"trend.tooltipTotal": "Total",
				"bars.tooltipTotal": "Total",
				"trend.series.requests": "Requests",
				"trend.series.tps": "Avg TPS",
				// —— 供应商统计 ——
				"prov.title": "Provider Stats",
				"prov.note": "（all-time · not affected by filters）",
				"prov.times": " req",
				// —— 热力 ——
				"heat.title": "Consumption Heatmap",
				"heat.note": "（last year · not affected by filters · hover shows requests + tokens）",
				"heat.noteMobile": "（not affected by filters）",
				"heat.low": "Low",
				"heat.high": "High",
				"heat.day0": "Sun",
				"heat.day1": "Mon",
				"heat.day2": "Tue",
				"heat.day3": "Wed",
				"heat.day4": "Thu",
				"heat.day5": "Fri",
				"heat.day6": "Sat",
				// —— 请求记录 ——
				"rec.title": "Request Records",
				"rec.note": "（all-time · not affected by filters）",
				"rec.col.time": "Time",
				"rec.col.session": "Session",
				"rec.col.model": "Model",
				"rec.col.input": "New Input",
				"rec.col.output": "Output",
				"rec.col.cacheRead": "Cache Read",
				"rec.col.cost": "Est. Cost",
				"rec.col.tps": "TPS",
				"rec.col.client": "Client",
				"rec.col.provider": "Provider",
				"rec.col.source": "Source",
				"rec.sourceDsh": "DSH Logs",
				"rec.pagePlaceholder": "Page",
				"rec.perPage": "{n}/page",
				"rec.perPagePlaceholder": "/page",
				"rec.go": "Go",
				// —— 排行 ——
				"rank.title": "Usage Ranking",
				"rank.note": "（all-time · not affected by filters · ranked by model by default）",
				"rank.col.model": "Model",
				"rank.col.provider": "Provider",
				"rank.col.client": "Client",
				"rank.col.input": "New Input",
				"rank.col.output": "Output",
				"rank.col.cacheRead": "Cache Read",
				"rank.col.tps": "Avg TPS",
				"rank.cost": "Est. Cost",
				"rank.noData": "No data",
				"rank.combo.models": "Model",
				"rank.combo.providers": "Provider",
				"rank.combo.clients": "Client",
				"rank.totalTokens": "Total Tokens",
				"rank.requests": "Requests",
				"rank.totalRows": "{n} total",
				// —— 筛选 ——
				"filter.client": "Client",
				"filter.provider": "Provider",
				"filter.model": "Model",
				"filter.all": "All",
				// —— 数据来源 ——
				"src.title": "Data Sources",
				"src.note": "（DSH records: import/export for cross-device sync · CC records: auto import or manual db upload · data sync every 5 minutes）",
				"src.noteMobile": "（data sync every 5 minutes）",
				"src.foldWarn.title": "Log format change detected: ",
				"src.foldWarn.hint": "This is usually caused by a DSH update; support will follow in a later plugin version. Data already recorded is unaffected — you can keep using it.",
				"src.foldWarn.noHeader": "{n} session log(s) could not be read (format may have changed)",
				"src.foldWarn.unreadable": "{n} log file(s) contain corrupt or oversized frames",
				"src.foldWarn.unrecognized": "{n} log file name(s) unrecognized (DSH may have renamed them)",
				"src.foldWarn.emptyUsage": "{n} session(s) produced events but no usage rows (record format may have changed)",
				"src.col.source": "Source",
				"src.col.desc": "Description",
				"src.col.dir": "Directory",
				"src.col.lastUpdate": "Latest update",
				"src.col.lastSync": "Latest sync",
				"src.syncRows": "{n} rows",
				"src.col.action": "Action",
				"src.dshLogs": "DSH Session Logs",
				"src.dshDesc": "This tool's session logs (auto incremental collection; manual import/export for cross-device sync)",
				"src.ccDesc": "Other client request records aggregated by CC (manually imported, DSH data excluded)",
				"src.openDir": "Open Folder",
				"src.export": "Export",
				"src.import": "Import",
				"src.exporting": "Exporting DSH usage…",
				"src.exported": "Exported {n} records · {m} days aggregated",
				"src.exportFailed": "Export failed",
				"src.importingDsh": "Importing DSH usage…",
				"src.dshImported": "Imported {n} records ({s} duplicates skipped)",
				"src.dshImportedRollup": "Merged {m} historical rollup rows (no new detail)",
				"src.dshImportedDup": "No new records: all {s} in the file already exist here",
				"src.dshImportedEmpty": "The file contains no usage records to import",
				"src.importDshFailed": "Import failed",
				"src.delete": "Delete",
				"src.importing": "Importing CC usage records…",
				"src.deleting": "Deleting CC data…",
				"src.confirmDelete": "Delete all imported CC data? This cannot be undone.",
				"src.confirm": "Confirm",
				"src.cancel": "Cancel",
				"src.imported": "Imported {n} records",
				"src.importSameDevice": "This is this machine's own database file; nothing to import",
				"src.importedRollup": "Merged {m} historical rollup rows (detail already purged on the CC side)",
				"src.importedRollupExtra": ", plus {m} merged rollup rows",
				"src.importSkipped": " · {n} unknown app(s) skipped",
				"src.deleted": "Deleted {n} CC records",
				"src.deleteFailed": "Delete failed",
				"src.confirmDeleteDsh": "Delete all DSH data? Includes manual imports (re-import needed). Local logs rescan automatically. Cannot be undone.",
				"src.deletingDsh": "Deleting DSH log data…",
				"src.deletedDsh": "Deleted {n} DSH log records",
				"src.importFailed": "Import failed",
				// —— 聚焦横幅 ——
				"focus.current": "Current session",
				"focus.clear": "Clear focus",
				// —— 说明文案 ——
				"note.costFormula": "Est. cost = token usage × model pricing (maintainable below) · for reference only, not an actual bill · current rate 1 USD ≈ {rate} CNY",
				// Vendor display names come from the mapping registry (zh/en), not i18n keys
				// —— 图表加载 ——
				"chart.loading": "Loading chart…",
				"chart.loadFailed": "Chart library failed to load (/token-monitor/echarts.min.js unavailable)",
				// —— Settings ——
				"settings.title": "Token Monitor",
				"settings.defaultDays": "Default window",
				"settings.defaultDays.hint": "Default time range when opening the Usage tab",
				"settings.pollMs": "Quota refresh interval",
				"settings.pollMs.hint": "Quota is re-fetched every {sec} seconds",
				"settings.retentionDays": "Request record retention",
				"settings.retentionDays.hint": "Request records older than this are pruned periodically, aggregates and totals are unaffected",
				"settings.save": "Save",
				"settings.reset": "Discard changes",
				"settings.saved": "Saved successfully",
				"settings.saveFailed": "Save failed",
				// —— Adapted providers ——
				"settings.adapters.title": "Adapted providers",
				"settings.adapters.hint": "Provider list adapted by the plugin (adaptation & real-response verification), click to expand",
				"settings.adapters.loading": "Loading…",
				"settings.adapters.colVendor": "Vendor",
				"settings.adapters.colProvider": "Provider",
				"settings.adapters.colAdapted": "Adapted",
				"settings.adapters.colVerified": "Verified",
				"settings.adapters.yes": "Yes",
				"settings.adapters.verified": "Verified",
				"settings.adapters.pending": "Pending",
				"settings.adapters.note": "“Verified” only means whether the developer has actually tested the provider with real credentials.",
				// —— Model pricing ——
				"settings.pricing.title": "Model Pricing",
				"settings.pricing.hint": "(priced per million tokens; pi-ai list price is used as fallback; applies only to new records; existing costs are not recalculated)",
				"settings.pricing.hintMobile": "（unit price / million tokens）",
				"settings.pricing.loading": "Loading…",
				"settings.pricing.noData": "No prices yet",
				"settings.pricing.colAction": "Actions",
				"settings.pricing.colModel": "Model",
				"settings.pricing.colMode": "Pricing",
				"settings.pricing.colCurrency": "Currency",
				"settings.pricing.colCacheHit": "Input·hit",
				"settings.pricing.colInput": "Input·miss",
				"settings.pricing.colOutput": "Output",
				"settings.pricing.colSince": "Start",
				"settings.pricing.colPeak": "Peak hours",
				"settings.pricing.colMultiplier": "Peak rate",
				"settings.pricing.modeFixed": "Fixed",
				"settings.pricing.modeTime": "Peak-valley",
				"settings.pricing.add": "Add",
				"settings.pricing.edit": "Edit",
				"settings.pricing.save": "Save",
				"settings.pricing.cancel": "Cancel",
				"settings.pricing.saved": "Saved",
				"settings.pricing.saveFailed": "Failed to save",
				"settings.pricing.namePlaceholder": "model id (e.g. k3)",
				"settings.version.title": "Version",
				"settings.version.current": "Current version v{v}",
				"plugins.backToChat": "Back to chat",
				"plugins.openSettings": "Open settings",
				"settings.version.newInline": "new version v{v} detected",
				"settings.version.downloaded": "downloaded v{v}",
				"settings.version.latest": "Already on the latest version",
				"settings.version.upgrade": "Update",
				"settings.version.upgrading": "Updating…",
				"settings.version.upgradingPct": "Updating… {pct}%",
				"settings.version.restartHint": "To restart: quit the current process and start it again (desktop: quit the app and reopen it).",
				"settings.version.okDesktop": "✓ Updated. Restart the desktop app to take effect",
				"settings.version.okHosted": "✓ Updated. Restart dsh web to take effect",
				"settings.version.failed": "Update failed",
				"settings.version.channelLink": "Local mount",
			},
		};

		/* ------------------------------ 格式化 ------------------------------ */

		/** token 数字的大数格式：中文 万 → 亿 → 万亿 压缩；英文 K/M/B 压缩。整数部分恒 ≤4 位 + 两位小数，不挤压瓦片。 */
		function fmtTokens(n) {
			if (typeof n !== "number" || !isFinite(n)) return "—";
			if (LANG === "en") {
				if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
				if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
				if (n >= 1e3) return (n / 1e3).toFixed(2) + "K";
				return String(n);
			}
			if (n >= 1e12) return (n / 1e12).toFixed(2) + t("unit.trillion");
			if (n >= 1e8) return (n / 1e8).toFixed(2) + t("unit.hundredMillion");
			if (n >= 1e4) return (n / 1e4).toFixed(2) + t("unit.tenThousand");
			return String(n);
		}

		/** 时间窗是否带绝对值额度（如剩余 Credits），与余额/百分比无关。 */
		function hasQuotaAmount(w) {
			if (!w || typeof w.unit !== "string" || !w.unit.trim()) return false;
			return (typeof w.remaining === "number" && isFinite(w.remaining))
				|| (typeof w.total === "number" && isFinite(w.total)
					&& typeof w.used === "number" && isFinite(w.used));
		}

		function quotaRemainingAmount(w) {
			if (!w) return null;
			if (typeof w.remaining === "number" && isFinite(w.remaining)) return w.remaining;
			if (typeof w.total === "number" && isFinite(w.total)
				&& typeof w.used === "number" && isFinite(w.used)) {
				return Math.max(0, w.total - w.used);
			}
			return null;
		}

		function quotaAmountText(w) {
			if (!hasQuotaAmount(w)) return null;
			var remaining = quotaRemainingAmount(w);
			if (remaining === null) return null;
			return remaining.toFixed(2) + " " + w.unit.trim();
		}

		function fmtQuotaPct(value, win) {
			return hasQuotaAmount(win) ? Number(value).toFixed(2) : String(value);
		}

		function fmtTime(ts) {
			if (!ts) return "—";
			var d = new Date(ts);
			var pad = function (x) { return String(x).padStart(2, "0"); };
			return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
		}

		function fmtDate(ts) {
			var d = new Date(ts);
			if (!isFinite(d.getTime())) return "";
			var pad = function (x) { return String(x).padStart(2, "0"); };
			return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
		}

		/** 秒级倒计时：1h 44min 56s；天级别不带秒（太长）。归零即触发刷新，故显示"正在刷新…"。 */
		function formatLiveCountdown(ms) {
			if (!isFinite(ms) || ms <= 0) return t("countdown.refreshing");
			var s = Math.floor(ms / 1000);
			var d = Math.floor(s / 86400); s %= 86400;
			var hh = Math.floor(s / 3600); s %= 3600;
			var mm = Math.floor(s / 60);
			var ss = s % 60;
			if (d > 0) return d + "d " + hh + "h " + mm + "min";
			if (hh > 0) return hh + "h " + mm + "min " + ss + "s";
			return mm + "min " + ss + "s";
		}

		/**
		 * 徽标文字的状态色：**只有"告急红"一档**，正常/无数据一律用默认字色。
		 *
		 * 先看快照的 `status`：
		 *   1 成功 → 按 `billingType` 判：
		 *     quota：任一窗口已用 >95% 报红；长周期（7d/30d/month）已用 ≥90% 提前报红
		 *     balance：余额 ≤ 阈值（快照的 alertThreshold，缺省 BALANCE_ERR_AMOUNT）报红
		 *   2 未配置 / 3 未适配 / 7 无订阅 → 灰（muted）：不能落进告警色
		 *   4 凭证被拒 / 5 请求失败 / 6 无有效数据 → 红（err）
		 *
		 * 已过重置时刻的窗口按"已用 0"计（新窗口刚开，颜色不应报红）；刷新拿到真实新值后自然重渲染。
		 * 返回 "none" = 用默认字色。
		 */
		function badgeTextState(p) {
			if (!p) return "muted";
			var status = p.status;
			if (status === 2 || status === 3 || status === 7) return "muted";
			if (status !== 1) return "err";

			// 已过重置时刻的窗口按 0 已用（避免"刚到点还没刷新"误报红）
			var effUsed = function (w) {
				if (!w || typeof w.usedPct !== "number") return null;
				if (w.resetAt && w.resetAt - Date.now() <= 0) return 0;
				return w.usedPct;
			};

			if (p.billingType === "quota") {
				var windows = (p.quota && p.quota.timeWindows) || [];
				for (var i = 0; i < windows.length; i++) {
					var used = effUsed(windows[i]);
					if (used === null) continue;
					// 与弹层进度条同一阈值：任一窗口（5h/7d/30d/month，含编程用量）≥ RED_PCT 即红
					if (used >= RED_PCT) return "err";
				}
				return "none";
			}

			if (p.billingType === "balance") {
				var b = p.balance || {};
				var amount = typeof b.amount === "number" && isFinite(b.amount) ? b.amount : null;
				if (amount === null) return "none";
				// 余额型：优先用账户自设的预警线（DeepSeek Account 的 balance_alert），
				// 没有该字段的提供方一律按 BALANCE_ERR_AMOUNT（5）判
				var threshold = BALANCE_ERR_AMOUNT;
				if (typeof b.alertThreshold === "number" && isFinite(b.alertThreshold)) {
					threshold = b.alertThreshold;
				}
				return amount <= threshold ? "err" : "none";
			}

			return "none";
		}

		/* ------------------------------ 样式 ------------------------------ */

		/**
		 * 日历热力图"格子间隙"的颜色（= 日格子底层填充/描边，盖住默认浅色底透出的线条）。
		 *
		 * 必须是**渲染期同步取**，不能走 state+effect 实测：早前实现是挂载后
		 * `setBg(computedBg(...))` 存进 state，切主题时 CSS 变量同一帧就换了（卡片整体
		 * 立刻变色），而 state 要等 effect 跑完才更新 —— 那一帧 ECharts 仍用旧主题的
		 * 实测色画间隙，下一帧才换新色，看起来就是"间隙闪一下"。
		 * 优先读主题令牌（随主题即时解析，与卡片底色同源同帧）；拿不到再退回旧的实测法。
		 */
		function heatGapColor(el) {
			var v = cssVar("--dsw-alias-bg-base", "");
			if (v) return v;
			return el ? computedBg(el) : (isDark() ? "#151517" : "#ffffff");
		}

		/**
		 * 浮层实底（弹层 / 下拉 / 气泡 / tooltip 通用）：0.1.7 起
		 * `--dsw-specific-menu` = `--dsw-menu-surface-fill`，是**半透明**色
		 * （亮 α≈58% / 暗 α≈45%），必须同时给 `--dsw-menu-backdrop-filter`
		 * （blur(40px) saturate(150%)）才会显实底——只给 background 不给滤镜，
		 * 浮层就会透出下层内容（下拉/tooltip 看着"透明"）。
		 * 旧版无该滤镜令牌：var(..., none) 回退 none（无滤镜，维持旧版观感）。
		 * 新增浮层请复用它，别再只写 background。
		 */
		var MENU_SURFACE = {
			background: "var(--dsw-specific-menu)",
			backdropFilter: "var(--dsw-menu-backdrop-filter, none)",
			WebkitBackdropFilter: "var(--dsw-menu-backdrop-filter, none)",
		};
		/** tooltip（ECharts 内部 DOM）用的同款实底片段：ECharts 只收 CSS 文本。 */
		var MENU_SURFACE_CSS =
			"backdrop-filter:var(--dsw-menu-backdrop-filter,none);-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,none);";

		var S = {
			// 结构照官方 open-in-app 的 .CAgGvG_split / .CAgGvG_main：
			//   外层胶囊（边框/圆角/overflow:hidden + align-items:stretch）
			//     └ 内层 button（无边框/无圆角，被拉伸填满，自己 align-items:center 居中内容）
			// 为什么必须这样分两层：官方那套里"边框盒子"与"居中盒子"是同一个（stretch 后
			// 内层高度 = 外层内容高度，且 border-box 的 28px 里只有 2×0.5px 边框被外层吃掉），
			// 内层是整数内容盒，居中不会有取整误差；而"边框直接长在按钮上 + 自己带 padding"
			// 时，内容盒高度是 28−1−10=17 这种奇数，再叠上行盒基线，移动端就会看出偏。
			// 文本无法像图标那样"固定高度 + 两端等分"，所以额外在 label 上钉住 line-height，
			// 其余全部交给 flex 居中。
			root: { position: "relative", display: "inline-flex" },
			/** 「有新版本」角标：6px 主色圆点，压在徽标右上角（宿主 DesktopUpdateIndicator
			 *  的 .badge 同款尺寸/颜色）。绝对定位在 root 上而不是 pill 内——pill 有
			 *  overflow:hidden 与 8px 圆角，放里面会被圆角裁掉一角。
			 *  外扩 2px 让圆点骑在描边上；再加一圈与页面底色同色的细环（boxShadow），
			 *  把圆点从描边上"托起来"，避免和边框糊成一片。 */
			updateBadge: {
				position: "absolute", top: "-2px", right: "-2px",
				width: "6px", height: "6px", borderRadius: "50%",
				background: "var(--dsw-alias-state-business-primary)",
				boxShadow: "0 0 0 1.5px var(--dsw-alias-bg-base)",
				pointerEvents: "none", zIndex: 1,
			},
			// 对齐**当前**头部的两个操作按钮（0.2.2-rc.3 起 open-in-app 的文件夹胶囊已移出头部）：
			//   三个点（会话菜单）：共享 Button size="sm" → height 28px、radius 8px、hover 背景色
			//   展开（右侧栏）：    .iconButton           → 28×28、radius 8px、hover 背景色
			// 我们只保留描边（1px，系统那两个按钮没有），其余（高度/圆角/hover 背景）保持一致。
			// 注意**不是**胶囊圆角（999px）：系统这一排的控件都是 radius-sm（8px）的圆角矩形。
			//
			// 盒模型：border-box 下 height 已**含**上下各 0.5px 描边 —— 外沿仍是 28px，
			// 内容区 27px（与系统 28px 无边框按钮只差内侧 0.5px 留白）。
			// **不要**为了"补内容区"改成 29px：那会让外沿比左右按钮高 1px，反而对不齐。
			// 有新版本时描边临时变 1px + 主色（见 pillStyle）：0.5px 太细，主色在上面看不出来。
			pill: {
				height: "28px", boxSizing: "border-box",
				color: "var(--dsw-alias-label-primary)",
				background: "none", border: "0.5px solid var(--dsw-alias-border-l4)",
				borderRadius: "var(--dsw-radius-sm)", alignItems: "stretch", overflow: "hidden",
				fontFamily: "var(--dsw-font-family)",
				display: "inline-flex", whiteSpace: "nowrap",
			},
			// 内层按钮对齐 .OMoRSG_main：gap:4px；padding:3.5px 6px；font-size:11px；line-height:16px；
			// 不设 font-weight（系统同样不设，跟随继承）。
			// 内边距对齐系统两个按钮的图标留白（图标 15px 居中于 28px → 距外沿 6.5px）：
			//   左/右 = 6px padding + 0.5px 描边 = 6.5px；
			//   上/下受盒模型限制恒为 (28 − 1 − 16)/2 + 0.5 = 6px（按钮被 stretch 到 27px，
			//   文字 16px 行高在其中居中），再加大 padding 只会把内容盒压到 16px 以下。
			// 有新版本时描边变 1px，左右 padding 同步减到 5.5px（仍等于 6.5px）。
			trigger: {
				border: 0, background: "none", cursor: "pointer", color: "inherit",
				fontFamily: "inherit", fontSize: "11px", lineHeight: "16px",
				alignItems: "center", justifyContent: "center",
				gap: "4px", padding: "3.5px 6px",
				display: "inline-flex", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap",
			},
			dot: function (state) {
				// 语义色统一走 PALETTE（见文件头部定义）：基色跟随 DSH 主题的 state-*-primary，
				// 兜底为 0.2.1 主题实值；弱化态用 --dsw-alias-label-tertiary（与 stateColor 的 muted 同色）。
				var color = state === "ok" ? PALETTE.success
					: state === "warn" ? PALETTE.warning
					: state === "err" ? PALETTE.error
					: "var(--dsw-alias-label-tertiary)";
				return { width: "6px", height: "6px", borderRadius: "50%", background: color, flex: "none" };
			},
			menu: {
				position: "absolute", top: "calc(100% + 6px)", right: 0, zIndex: 100,
				width: "340px", maxWidth: "min(380px, 100vw - 32px)",
				// 最大高度贴浏览器窗口：视口高 − 顶部徽标偏移(~60px) − 徽标下 6px − 底部留白(~44px)；
				// 内容超出窗口高度时整体出滚动条（overflow auto）。
				// 注意：这是**桌面**口径（徽标在头部 ~58px 处）。移动端头部更高（实测徽标下边
				// 85.5px），且徽标在工具条里靠左，absolute+right:0 会让 340px 的面板从徽标
				// 右边缘向左长出屏幕（实测左出屏 48.5px）——移动端由 .tm-menu 的媒体查询
				// 覆盖成 position:fixed 左右各 16px（见注入样式处）。
				maxHeight: "calc(100vh - 110px)", overflow: "auto",
				boxSizing: "border-box", border: "1px solid var(--dsw-alias-border-l2)",
				...MENU_SURFACE, borderRadius: "12px",
				boxShadow: "var(--dsw-shadow-lv3)", padding: "8px", display: "flex",
				flexDirection: "column", gap: "8px", fontSize: "12px",
				color: "var(--dsw-alias-label-primary)",
			},
			section: {
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "8px",
				padding: "10px", display: "flex", flexDirection: "column", gap: "4px",
			},
			sectionTitle: {
				fontSize: "11px", color: "var(--dsw-alias-label-tertiary)",
				display: "flex", alignItems: "center", gap: "6px", marginBottom: "2px",
			},
			row: { display: "flex", alignItems: "baseline", gap: "8px", lineHeight: "18px" },
			rowLabel: { flex: "none", color: "var(--dsw-alias-label-secondary)" },
			rowValue: { flex: 1, textAlign: "right", fontVariantNumeric: "tabular-nums", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			rowDetail: { color: "var(--dsw-alias-label-tertiary)", fontSize: "11px", textAlign: "right" },
			// 设置页底部胶囊按钮：与三个下拉同款高度/圆角；保存为主 primary、恢复为次级。
			// 设置页底部按钮：对齐官方插件配置卡片的 discard / save（ui-settings-plugins PluginCard）
			btnPrimary: {
				appearance: "none", fontFamily: "inherit", cursor: "pointer",
				border: "1px solid transparent", borderRadius: "8px", padding: "5px 14px",
				fontSize: "13px", lineHeight: "1.5",
				background: "var(--dsw-alias-label-primary)",
				color: "var(--dsw-alias-bg-layer-3)",
			},
			btnGhost: {
				appearance: "none", fontFamily: "inherit", cursor: "pointer",
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "8px", padding: "5px 14px",
				fontSize: "13px", lineHeight: "1.5",
				background: "transparent",
				color: "var(--dsw-alias-label-secondary)",
			},
			// 自定义弹层下拉（设置页）——对齐 DSH PopupSelect 视觉：胶囊按钮 + 圆角浮层菜单。
			popMenu: {
				position: "absolute", top: "calc(100% + 4px)", right: 0, zIndex: 120,
				minWidth: "120px", maxWidth: "220px", maxHeight: "240px", overflow: "auto",
				padding: "4px", listStyle: "none", margin: 0,
				...MENU_SURFACE, border: "1px solid var(--dsw-alias-border-l2)",
				borderRadius: "10px", boxShadow: "var(--dsw-shadow-lv3)",
				display: "flex", flexDirection: "column", gap: "1px",
			},
			popItem: {
				width: "100%", boxSizing: "border-box", textAlign: "left", border: 0, borderRadius: "6px",
				padding: "6px 8px", cursor: "pointer", background: "none",
				fontSize: "13px", lineHeight: "18px", fontFamily: "inherit",
				color: "var(--dsw-alias-label-primary)", display: "flex", alignItems: "center", gap: "6px",
			},
			popItemHover: { background: "var(--dsw-alias-interactive-bg-hover)" },
			popCheck: { flex: "none", color: PALETTE.primary, fontSize: "12px" },
			pickerRoot: { position: "relative", display: "flex", width: "100%" },
			pickerTrigger: {
				// 与"全部提供方"toggle 样式对齐：无边框、同 padding/gap/字号；flex:1 撑满左侧，
				// 把右侧的"↗ 详情"推到最右（标题截断由 pickerTitle 负责，无需 trigger 限宽）
				fontSize: "11px", color: "var(--dsw-alias-label-tertiary)",
				background: "none", border: 0, padding: "2px 0", cursor: "pointer",
				display: "inline-flex", alignItems: "center", gap: "4px",
				textAlign: "left", flex: "1 1 auto", minWidth: "0",
			},
			pickerTitle: {
				// 可收缩：超出剩余空间时省略号截断（只截标题，"当前会话（"前缀保留）
				flex: "1 1 auto", minWidth: "0",
				overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
				lineHeight: "16px", transform: "translateY(-0.5px)",
				color: "var(--dsw-alias-label-secondary)",
			},
			muted: { color: "var(--dsw-alias-label-tertiary)" },
			error: { color: PALETTE.error },
			bar: { height: "6px", borderRadius: "3px", background: "rgba(128, 128, 128, 0.22)", overflow: "hidden", marginTop: "3px" },
			stateColor: function (state) {
				// "none" = 徽标的"正常"档：用默认主字色（不染绿/橙，只有告急才红）。
				// 注意必须显式处理——否则会落进下面 ok 分支变成绿色（曾踩过）。
				if (state === "none") return "var(--dsw-alias-label-primary)";
				// "muted"（未配置凭证 / 未适配 / 加载中）用次级弱化字色。
				// 变量名必须是主题里**真实存在**的：原先写的 --dsw-alias-label-quaternary
				// 在 DSH 主题里不存在，带 fallback 的 var() 在未定义时整条声明作废
				// （invalid at computed-value time），文字会落回按钮的 UA 默认色而非变灰。
				if (state === "muted" || state === "idle") return "var(--dsw-alias-label-tertiary)";
				// ok/err 供弹层进度条与统计瓦片使用；徽标只走 none/muted/err（无黄色档）。
				// warn 分支保留作防御（当前无调用方传入）。
				return state === "err" ? PALETTE.error
					: state === "warn" ? PALETTE.warning
					: PALETTE.success;
			},
			barFill: function (pct, state) {
				return { height: "100%", width: Math.max(0, Math.min(100, pct)) + "%", background: S.stateColor(state), borderRadius: "3px" };
			},
			toggle: {
				background: "none", border: 0, padding: "2px 0", cursor: "pointer",
				color: "var(--dsw-alias-label-tertiary)", fontSize: "11px", textAlign: "left",
				display: "flex", alignItems: "center", gap: "4px",
			},
			providerRow: {
				display: "flex", alignItems: "center", gap: "6px", padding: "4px 6px",
				borderRadius: "6px", lineHeight: "18px",
			},
			statGrid: { display: "flex", flexWrap: "wrap", gap: "6px" },
			statTile: {
				flex: "1 1 calc(50% - 3px)", boxSizing: "border-box",
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "8px",
				background: "rgba(128, 128, 128, 0.08)",
				padding: "6px 9px", display: "flex", alignItems: "center",
				justifyContent: "space-between", gap: "6px",
			},
			statTileLabel: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", lineHeight: "16px" },			statTileValue: function (color) {
				return {
					fontSize: "13px", fontWeight: 600, lineHeight: "18px",
					fontVariantNumeric: "tabular-nums",
					color: color || "var(--dsw-alias-label-primary)",
				};
			},
			footer: {
				display: "flex", alignItems: "center", justifyContent: "space-between",
				fontSize: "11px", color: "var(--dsw-alias-label-tertiary)",
				// 无水平 padding：左侧与"全部提供方"文字（menu 内边距 8px 起）对齐
				padding: "0",
			},
			refreshBtn: {
				background: "none", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "6px",
				padding: "2px 8px", cursor: "pointer", fontSize: "11px",
				color: "var(--dsw-alias-label-secondary)",
			},
			/** 「新版本」入口：沿用宿主 DesktopUpdateIndicator 的配色语言
			 *  （主色文字 + 主色 8% 底 + 主色 20% 描边 + 左侧下载图标），
			 *  但尺寸保持与右侧「刷新」一致（11px 字号 / 2px 8px 内边距 / 6px 圆角），
			 *  避免页脚出现两种高度的按钮。 */
			updateBtn: {
				display: "inline-flex", alignItems: "center", gap: "4px",
				padding: "2px 8px", borderRadius: "6px", cursor: "pointer",
				fontSize: "11px", fontWeight: 500,
				color: "var(--dsw-alias-state-business-primary)",
				background: "color-mix(in srgb, var(--dsw-alias-state-business-primary) 8%, transparent)",
				border: "1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent)",
			},
				/** 提供方名称后的官网按钮（充值 / 续费）：平时浅灰背景，hover 浅蓝背景 + 主题蓝文字。 */
				externalLink: {
					flex: "none", display: "inline-flex", alignItems: "center",
					border: 0, borderRadius: "4px",
					padding: "0 4px", height: "18px",
					fontSize: "11px", lineHeight: "16px", whiteSpace: "nowrap",
					color: "var(--dsw-alias-label-secondary)",
					background: "rgba(128,128,128,0.12)",
					textDecoration: "none", cursor: "pointer",
				},
			// 数据来源表格操作列按钮：小号描边按钮（同 refreshBtn 语言，更紧凑）
			sourceBtn: {
				background: "none", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "5px",
				padding: "1px 8px", cursor: "pointer", fontSize: "11px", lineHeight: "16px",
				color: "var(--dsw-alias-label-secondary)", whiteSpace: "nowrap",
			},
			// 数据来源表格操作列图标按钮：带框（同 sourceBtn 语言），inline-flex 保证图标
			// 在框内上下垂直居中（不受行高/基线影响）；padding 收窄使图标按钮近似正方形；
			// 图标默认 tertiary（安静不抢眼），hover 样式见 tm-source-icon-btn 注入的 CSS。
			sourceIconBtn: {
				background: "none", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "5px",
				padding: "1px 6px", cursor: "pointer", fontSize: "11px", lineHeight: "16px",
				color: "var(--dsw-alias-label-tertiary)", whiteSpace: "nowrap",
				display: "inline-flex", alignItems: "center", justifyContent: "center",
			},
			/* ---- 用量页签（conversation.view 主区数据面板） ---- */
	usageRoot: {
		boxSizing: "border-box", width: "100%", height: "100%",
		// overflow-y:auto 会让 overflow-x 从 visible 变成 auto（CSS 规范），窄屏下头部行一超宽
		// 整页就能横向滚动。这里显式关掉横向滚动；表格自己带 tableLayout:fixed，不会撑破。
		overflowY: "auto", overflowX: "hidden",
		padding: "16px 20px calc(var(--dsh-composer-height, 152px) + 24px)",
		display: "flex", flexDirection: "column", gap: "12px",
		color: "var(--dsw-alias-label-primary)", fontSize: "13px", lineHeight: "20px",
	},
	// 允许折行：手机端一行放不下「3 个筛选 + 5 个时间窗 + 刷新」时自动换到第二行，
	// 而不是把整行撑出可视区（桌面端内容放得下，视觉完全不变）。
	usageHeader: { display: "flex", alignItems: "center", gap: "10px", rowGap: "6px", flex: "none", flexWrap: "wrap" },
			// 用量页视图页签：与 windowBtn 同语言，选中态用中性底 + 主字色，区分“视图切换”。
			// 不加底部分割线：页签条与下方面板之间已有容器 12px 间距，再加线显得多余。
			usageTabs: { display: "flex", flexWrap: "wrap", gap: "4px" },
			usageTab: {
				background: "none", borderWidth: "1px", borderStyle: "solid",
				borderColor: "transparent", borderRadius: "6px", padding: "4px 12px",
				fontSize: "12px", lineHeight: "18px", cursor: "pointer",
				color: "var(--dsw-alias-label-secondary)", boxSizing: "border-box",
				display: "inline-flex", alignItems: "center", justifyContent: "center",
			},
			usageTabActive: {
				background: "var(--dsw-alias-interactive-bg-hover)",
				borderColor: "var(--dsw-alias-border-l2)",
				color: "var(--dsw-alias-label-primary)", fontWeight: 500,
			},
			windowBtn: {
				// border 用长属性而非简写：windowBtnActive 以 borderColor 长属性覆盖，
				// 简写含 var() 时 Chrome 挂起替换，React 移除覆盖后简写随之丢失，
				// 按钮落回 UA 默认黑边框（"点过的标签出现黑框"的根因）
				background: "none", borderWidth: "1px", borderStyle: "solid",
				borderColor: "var(--dsw-alias-border-l2)", borderRadius: "6px",
				padding: "3px 10px", fontSize: "12px", cursor: "pointer",
				color: "var(--dsw-alias-label-secondary)", lineHeight: "18px",
				// 文字/图标垂直居中（含分页箭头 svg）
				display: "inline-flex", alignItems: "center", justifyContent: "center",
				// border-box：设置 height 时含 padding/border，保证按钮实际尺寸与设定一致
				// （分页箭头 svg vs 文字内容高度不同，无此设置会大小不齐）
				boxSizing: "border-box",
				// 去掉点击后的焦点黑框：主题可能用 outline 或 box-shadow 画 :focus 环，都关掉
				outline: "none",
				boxShadow: "none",
			},
			windowBtnActive: {
				// 选中态：跟随主题的业务主色 token（亮色 deepseek-500 / 暗色 deepseek-400），
				// 文字、底色、边框同色相；用 color-mix 而非固定 rgba，切换主题时浏览器自动重算，
				// 不需要 JS 重渲染。暗色下文字对底对比约 7:1（旧的固定深蓝只有约 3:1，不明显）。
				color: "var(--dsw-alias-state-business-primary, rgb(65,118,230))",
				background: "color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent)",
				borderColor: "color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent)",
				fontWeight: 600,
			},
			// "自定义"浮层打开、尚未应用时的按钮态（浅灰底，不用主色，避免和已选中项同时高亮）
			windowBtnOpen: {
				background: "var(--dsw-alias-interactive-bg-hover)",
				color: "var(--dsw-alias-label-primary)",
			},
			// —— 自定义区间日历浮层（DateRangePicker）——
			// 锚在时间窗按钮组右下；左快捷项 + 右单月日历 + 底栏（选区 / 天数 / 应用）
			rangePop: {
				position: "absolute", top: "calc(100% + 6px)", right: 0, zIndex: 130,
				display: "flex", flexDirection: "column",
				...MENU_SURFACE, border: "1px solid var(--dsw-alias-border-l2)",
				borderRadius: "12px", boxShadow: "var(--dsw-shadow-lv3)", overflow: "hidden",
				color: "var(--dsw-alias-label-primary)", fontSize: "12px",
			},
			rangeBody: { display: "flex", alignItems: "stretch" },
			rangeQuick: {
				// 一行一个标签；四边留白一致 6px；列宽由最宽标签自适应（按钮铺满整列）
				display: "flex", flexDirection: "column", gap: "3px", padding: "6px",
				boxSizing: "border-box", flex: "none",
				// 高度自适应：多余空间均分到项与项之间，底部不留空白（按钮本身仍 26px）
				justifyContent: "space-between",
				borderRight: "1px solid var(--dsw-alias-border-l2)",
			},
			// 左栏按钮 = 页面时间窗按钮（S.windowBtn）同款内部样式（padding/行高/边框/圆角全部继承），
			// 只额外要求"铺满整列、文字左对齐、单行"——文字左起点 16px（容器 6 + 内边距 10）
			rangeQuickBtn: {
				width: "100%", textAlign: "left", justifyContent: "flex-start",
				whiteSpace: "nowrap", boxSizing: "border-box",
			},
			// 日历头部左右两组箭头（年 + 月）各自贴合
			calNavGroup: { display: "inline-flex", alignItems: "center", gap: "0px" },
			// 留白与左栏同步（6px）：两列顶部/左右一致，日历不再额外显大
			calWrap: { padding: "6px", display: "flex", flexDirection: "column", gap: "2px" },
			calHead: { display: "flex", alignItems: "center", justifyContent: "space-between", height: "26px", marginBottom: "2px" },
			calTitle: { fontSize: "13px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" },
			calNav: {
				width: "22px", height: "26px", border: 0, borderRadius: "6px", padding: 0, cursor: "pointer",
				display: "inline-flex", alignItems: "center", justifyContent: "center",
				color: "var(--dsw-alias-label-secondary)", outline: "none",
			},
			// 列宽 32 → 30：日历整体收窄（7 列共省 14px）
			calGrid: { display: "grid", gridTemplateColumns: "repeat(7, 30px)", rowGap: "2px" },
			calWeekday: {
				height: "22px", display: "flex", alignItems: "center", justifyContent: "center",
				fontSize: "11px", color: "var(--dsw-alias-label-tertiary)",
			},
			calCell: { height: "28px", display: "flex", alignItems: "center", justifyContent: "center" },
			calDay: {
				width: "26px", height: "26px", padding: 0, border: 0, borderRadius: "50%",
				display: "inline-flex", alignItems: "center", justifyContent: "center",
				fontFamily: "inherit", fontSize: "12px", fontVariantNumeric: "tabular-nums",
				color: "var(--dsw-alias-label-primary)", cursor: "pointer", outline: "none",
			},
			// 端点：实心主色方块（6px 圆角），与区间内的方块同尺寸
			calDayEdge: { background: PALETTE.primary, color: PALETTE.onPrimary, fontWeight: 600, borderRadius: "6px" },
			// 区间内的每一天：浅主色方块，彼此独立不连条
			calDayRange: {
				background: "color-mix(in srgb, var(--dsw-alias-state-business-primary) 15%, transparent)",
				borderRadius: "6px",
			},
			// 悬停预览的那一端：半透明实心，与已点定的端点区分
			calDayEdgePreview: { background: "color-mix(in srgb, var(--dsw-alias-state-business-primary) 55%, transparent)" },
			// "今天"：只靠主色文字 + 加重的描边（不加粗、不铺底色）
			calDayToday: {
				color: "var(--dsw-alias-state-business-primary, rgb(65,118,230))", borderRadius: "6px",
				boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-business-primary) 80%, transparent)",
			},
			rangeFoot: {
				// 左内边距 6px：与左栏标签（按钮外框）左边缘对齐
				display: "flex", alignItems: "center", gap: "12px", padding: "6px",
				borderTop: "1px solid var(--dsw-alias-border-l2)",
			},
			rangeFootText: { flex: 1, minWidth: 0, display: "flex", alignItems: "baseline", gap: "8px", whiteSpace: "nowrap" },
			rangeFootRange: { fontVariantNumeric: "tabular-nums", color: "var(--dsw-alias-label-primary)", fontWeight: 500 },
			rangeFootCount: { color: "var(--dsw-alias-label-tertiary)" },
			rangeFootHint: { flex: 1, color: "var(--dsw-alias-label-tertiary)" },
			rangeApply: {
				flex: "none", background: PALETTE.primary, border: 0, borderRadius: "6px",
				padding: "5px 14px", fontSize: "12px", lineHeight: "16px", fontWeight: 500, cursor: "pointer",
				color: PALETTE.onPrimary, fontFamily: "inherit", outline: "none",
			},
			rangeApplyOff: { opacity: 0.4, cursor: "default" },
			usageCard: {
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "10px",
				padding: "12px", display: "flex", flexDirection: "column", gap: "8px", flex: "none",
			},
			usageCardTitle: { fontSize: "12px", fontWeight: 600, color: "var(--dsw-alias-label-secondary)" },
			// 面板标题行（请求记录/使用排行/供应商统计共用）：minHeight 与右侧 26px 切换按钮
			// （windowBtn 18 行高+6 padding+2 边框）对齐——没有按钮的行靠 minHeight 把标题文本
			// 居中到同一基线，避免切页签时标题上下跳（2026-10-15 修复"标题跳动"）。
			panelTitleRow: { display: "flex", alignItems: "center", gap: "2px", minHeight: "26px" },
	usageStatGrid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px" },
	// 桌面：固定 4 列（8 张正好两排；auto-fit 在宽屏会排成 5、6 列）
	usageStatGridWide: { display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px" },
	// 手机：两列压缩（卡片更矮，8 张分两排 2 行）
	usageStatGridMobile: { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "6px" },
			usageStatCard: {
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "10px",
				background: "rgba(128,128,128,0.06)", padding: "10px 12px",
				display: "flex", flexDirection: "column", gap: "2px",
			},
			usageStatLabel: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" },
			usageStatValue: { fontSize: "20px", fontWeight: 650, fontVariantNumeric: "tabular-nums", lineHeight: "24px" },
			usageNote: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", flex: "none" },
			usageTh: {
				textAlign: "left", fontSize: "11px", color: "var(--dsw-alias-label-tertiary)",
				fontWeight: 500, padding: "4px 8px", borderBottom: "1px solid var(--dsw-alias-border-l2)",
				whiteSpace: "nowrap", lineHeight: "16px",
			},
			usageTd: {
				padding: "5px 8px", borderBottom: "1px solid var(--dsw-alias-border-l1)",
				fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", lineHeight: "18px",
			},
			usageFocusBanner: {
				display: "inline-flex", alignItems: "center", gap: "6px", flex: "none",
				border: "1px solid " + PALETTE.primary,
				// 圆角与筛选下拉（FilterSelect）一致的 6px 直角感（非胶囊 999px）
				borderRadius: "6px", padding: "3px 10px", fontSize: "12px", lineHeight: "18px",
				color: "var(--dsw-alias-label-secondary)", whiteSpace: "nowrap",
			},
			usageFocusClear: {
				background: "none", border: 0, cursor: "pointer", padding: "0 2px",
				color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", lineHeight: "18px",
			},
			/** 同步提示条（§11.3）：类似"有更新"的通知样式（橙黄），有未同步数据时才渲染。 */
			syncBanner: {
				display: "flex", alignItems: "center", gap: "6px",
				// 同 windowBtn：borderColor 会被状态变体覆盖，须用长属性
				borderWidth: "1px", borderStyle: "solid",
				borderColor: PALETTE.warning,
				background: "rgba(249,171,0,0.10)", borderRadius: "8px",
				padding: "6px 8px", fontSize: "11px", lineHeight: "16px",
				color: "var(--dsw-alias-label-secondary)",
			},
			/** CC 导入/删除的操作气泡（按钮下方浮动，复用删除确认气泡的定位与外观）。
			 *  状态色统一由调用方以 Object.assign 覆盖 borderColor/background/color。 */
			ccBubble: {
				position: "absolute", top: "calc(100% + 4px)", right: 0, zIndex: 60,
				...MENU_SURFACE, border: "1px solid var(--dsw-alias-border-l2)",
				borderRadius: "8px", boxShadow: "var(--dsw-shadow-lv3)",
				padding: "6px 8px", display: "flex", alignItems: "center", gap: "6px",
				fontSize: "11px", color: "var(--dsw-alias-label-secondary)", whiteSpace: "nowrap",
			},
			/** CC 操作气泡状态变体：进行中（橙）/ 成功（绿）/ 失败（红）——背景不透明浅色（不透出底部表格边框）、边框同色系略深。 */
			ccBubbleBusy: {
				borderColor: "rgba(249,171,0,0.45)",
				background: "#fdf3d9",
				color: PALETTE.warning,
			},
			ccBubbleOk: {
				borderColor: "rgba(" + PALETTE.successRgb + ",0.45)",
				background: "#e6f5ea",
				color: PALETTE.success,
			},
			ccBubbleErr: {
				borderColor: "rgba(" + PALETTE.errorRgb + ",0.45)",
				background: "#fce8e7",
				color: PALETTE.error,
			},
			/* ---- 用量页签筛选下拉 ---- */
			filterMenu: {
				position: "absolute", top: "calc(100% + 4px)", left: 0, zIndex: 120,
				// box-sizing: border-box：minWidth 100% 包含自身 padding+border，总宽恰好 = 控件宽，
				// 不会因 content-box 在 100% 外再叠加 10px（padding 4×2 + border 1×2）而多出一截
				boxSizing: "border-box",
				// 最小宽度 = 100%（整个控件宽，含"客户端"标题，即按钮整体）；最大 20rem（320px，
				// 比按钮文字上限 180px + 标题约 55px 大，长选项名放得下）；高度不变（240px，超了滚动）
				minWidth: "100%", maxWidth: "20rem", maxHeight: "240px", overflow: "auto",
				margin: 0, padding: "4px", listStyle: "none",
				...MENU_SURFACE, border: "1px solid var(--dsw-alias-border-l2)",
				borderRadius: "6px", boxShadow: "var(--dsw-shadow-lv3)",
				display: "flex", flexDirection: "column", gap: "1px",
			},
			filterItem: {
				width: "100%", boxSizing: "border-box", display: "flex", alignItems: "center", gap: "6px",
				padding: "4px 8px", border: 0, borderRadius: "6px", cursor: "pointer",
				background: "none", fontSize: "12px", lineHeight: "18px", textAlign: "left",
				color: "var(--dsw-alias-label-primary)",
			},
		};

		/* ---------------------------- 子组件 ---------------------------- */

		/**
		 * 徽标额度文案。规则（双重耗尽才切换长周期）：
		 *  1. 5h 有余量 → "5h 余 X%"
		 *  2. 5h 耗尽、长周期还有剩余 → 仍显示 "5h 余 0%"（带 5h 重置倒计时，用户关心何时恢复）
		 *  3. 5h 耗尽 且 长周期（本月/7d）也耗尽 → 显示长周期告急（"本月 余 0%" / "7d 余 0%"）
		 *  4. 无 5h 数据 → 降级显示长周期
		 * 长周期槽位：旧体系 7d（weekly）优先；新体系（Kimi 新套餐）无 7d，用月度（monthly）。
		 */
		/** 毫秒差 → 倒计时短文案："2h 19min"（天/时/分按需列出；过期为 0min）。 */
		function formatResetIn(ms) {
			var totalMin = Math.max(0, Math.floor(ms / 60000));
			var days = Math.floor(totalMin / 1440);
			var hours = Math.floor((totalMin % 1440) / 60);
			var mins = totalMin % 60;
			var parts = [];
			if (days) parts.push(days + "d");
			if (hours) parts.push(hours + "h");
			if (mins) parts.push(mins + "min");
			return parts.join(" ") || "0min";
		}

		/** 余额型徽标文案：金额 + 币种（如 49.59 CNY）。非余额型或无数值返回 null。 */
		function balanceText(p) {
			if (!p || p.status !== 1 || p.billingType !== "balance") return null;
			var b = p.balance || {};
			if (typeof b.amount !== "number" || !isFinite(b.amount)) return null;
			return fmtMoneyWithCurrency(b.amount, b.currency);
		}

		/**
		 * 徽标文案：按快照的时间窗拼「5h 余 88%」（**剩余口径**）。
		 * 选窗：非编程窗口按周期短→长，取**最长的已耗尽窗口**（剩余 ≤0），都不耗尽则取最短窗口。
		 * 没有可显示窗口时返回 null（调用方回退）。short=true（窄屏）：不拼倒计时。
		 */
		function quotaText(p, now, short) {
			if (!p || p.status !== 1 || p.billingType !== "quota") return null;
			var windows = (p.quota && p.quota.timeWindows) || [];
			var shortWin = null;   // 短窗（5h），判空：有的提供方只有 2 个窗口
			var weeklyW = null;    // 7d
			var monthlyW = null;   // 30d / month
			for (var i = 0; i < windows.length; i++) {
				var w = windows[i];
				if (!w || typeof w.usedPct !== "number") continue;
				// 编程专项额度（scope=code）是月总额度的细分计量，不参与徽标选窗
				if (w.scope === "code") continue;
				if (w.period === "7d") weeklyW = w;
				else if (w.period === "30d" || w.period === "month") monthlyW = w;
				else if (!shortWin) shortWin = w;
			}
			var remainOf = function (win) { return 100 - win.usedPct; };
			// 选窗规则（告急优先，兼容"逐级降级"）：候选按周期短→长排列，
			//   从长到短找第一个**已耗尽**（剩余 ≤0）的窗口 → 显示它（最长的耗尽窗口）；
			//   都没有耗尽 → 显示最短窗口。
			// 例：5h 有余 + 7d 耗尽 → 显示 7d（周额度卡死时"5h 余 100%"会严重误导）；
			//     5h 耗尽 + 7d 有余 → 显示 5h；三级全耗尽 → 显示最长的月窗口。
			var ordered = [shortWin, weeklyW, monthlyW].filter(Boolean);
			var picked = ordered[0];
			for (var j = ordered.length - 1; j >= 0; j--) {
				if (remainOf(ordered[j]) <= 0) {
					picked = ordered[j];
					break;
				}
			}
			var src = picked;
			if (!src) return null;
			var amountText = quotaAmountText(src);
			if (amountText) return amountText;
			var label = (PERIOD_LABEL[src.period] || [src.period, src.period])[1];
			// 徽标显示**剩余**（余量监控语义，与改造前 stats 型一致）：快照给的是已用%，这里取反。
			// 已过重置时刻 → 新窗口刚开，按满额 100% 显示（等真实数据回来重渲染）。
			var remain = 100 - src.usedPct;
			var ms = src.resetAt ? src.resetAt - now : NaN;
			if (isFinite(ms) && ms <= 0) remain = 100;
			var cd = "";
			if (!short && isFinite(ms) && ms > 0) {
				// 剩余不足 5 分钟才启用秒级走字，其余用静态文案
				cd = " · " + (ms <= 5 * 60 * 1000 ? formatLiveCountdown(ms) : formatResetIn(ms));
			}
			// 文案与改造前一致："5h 余 88%"（英文 "5h left 88%"）
			return t("card.remaining", { label: label }) + fmtQuotaPct(remain, src) + "%" + cd;
		}

		function MetricRow(props) {
			// 带 pct 的指标渲染成粗圆角进度条，百分比用状态色加粗。
			// goodHigh=true（如缓存命中率）：高为绿；默认（用量类）：高为红。
			// 用量类**没有黄色档**（只有绿/红），红线与徽标共用 RED_PCT（90%），所有窗口同一标准。
			// colorValue=false：只给进度条染色，右侧文字保持默认色（如「周期消费 X / Y」这类说明文字）。
			var hasBar = typeof props.pct === "number";
			var barState = hasBar
				? (props.goodHigh
					? (props.pct >= 80 ? "ok" : "err")
					: (props.pct >= RED_PCT ? "err" : "ok"))
				: null;
			var valueStyle = (hasBar && props.colorValue !== false)
				? Object.assign({}, S.rowValue, { color: S.stateColor(barState), fontWeight: 600 })
				: S.rowValue;
			var labelStyle = props.labelStyle ? Object.assign({}, S.rowLabel, props.labelStyle) : S.rowLabel;
			var children = [
				h("div", { key: "row", style: S.row },
					h("span", { style: labelStyle }, props.label),
					h("span", { style: valueStyle }, props.value)),
			];
			if (hasBar) {
				children.push(h("div", {
					key: "bar", style: S.bar,
				}, h("div", { style: S.barFill(props.pct, barState) })));
			}
			// detailLeft：detail 行左侧内容（如账号渠道的"累计消费"），右侧保持 detail；
			// 有 detailLeft 时该行改为两端分布
			if (props.detail || props.detailLeft) {
				children.push(props.detailLeft
					? h("div", { key: "detail", style: Object.assign({}, S.rowDetail, { display: "flex", textAlign: undefined }) },
						h("span", null, props.detailLeft),
						h("span", { style: { marginLeft: "auto" } }, props.detail))
					: h("div", { key: "detail", style: S.rowDetail }, props.detail));
			}
			return h("div", { style: { display: "flex", flexDirection: "column", gap: "2px" } }, children);
		}

		/** 提供方官网按钮（充值/续费）：按量（balance）→ 充值，订阅（quota）→ 续费；url 缺失时不渲染。 */
		function ProviderSiteLink(props) {
			var url = props.url;
			if (!url) return null;
			var _h = React.useState(false), hovered = _h[0], setHovered = _h[1];
			var text = props.kind === "balance" ? t("entry.topUp") : t("entry.renew");
			return h("a", {
				href: url, target: "_blank", rel: "noopener noreferrer",
				"data-tip": t("entry.openSite"),
				style: hovered
					? Object.assign({}, S.externalLink, { color: PALETTE.primary, background: "rgba(" + PALETTE.primaryRgb + ",0.10)" })
					: S.externalLink,
				onMouseEnter: function () { setHovered(true); },
				onMouseLeave: function () { setHovered(false); },
			}, text);
		}

		/* ---- DeepSeek 账号渠道：原生充值入口（桌面版独有） ----
		 * 设计原则：与"自己配置 key"卡片同款胶囊按钮，唯一不同是点击动作——
		 * 不重画页面，而是**触发官方平台页面流程**：从 slots 的 shell.overlay 里找到
		 * 官方账号插件注册的 "account.platform-page" 条目，调其 inject() 拿到
		 * platformPages store，调 store.open("top-up") —— 官方 AccountPlatformHost /
		 * PlatformOverlay 接管渲染（返回栏、原生 webview、边界跟随全是官方实现），
		 * 与设置页"账号与余额 → 充值"完全同源，永远同步。
		 * web 端无该条目（官方仅在 nativePlatform 存在时注册）→ 按钮不渲染。 */
		function accountPlatformPages() {
			var slots = slotsServiceRef.current;
			if (!slots || typeof slots.entries !== "function") return null;
			var list;
			try { list = slots.entries("shell.overlay"); } catch (_e) { return null; }
			for (var i = 0; i < (list || []).length; i++) {
				var e = list[i];
				if (!e || !e.options || e.options.id !== "account.platform-page" || typeof e.inject !== "function") continue;
				try {
					var props = e.inject();
					var pages = props && props.hooks && props.hooks.page;
					if (pages && typeof pages.open === "function") return pages;
				} catch (_e2) { /* 忽略 */ }
			}
			return null;
		}
		function AccountTopUpButton(props) {
			var _h = React.useState(false), hovered = _h[0], setHovered = _h[1];
			var pages = accountPlatformPages();
			// web 端拿不到官方 platform-page 条目（桌面端独有）→ 回退成官网外链，
			// 与"自己配置 API key"的渠道完全同款：新标签页打开充值页。
			// 链接优先用宿主账号服务下发的 links.topUpUrl，缺失时用内置地址。
			if (!pages) return h(ProviderSiteLink, { url: props.url, kind: "balance" });
			return h("button", {
				type: "button",
				"data-tip": t("entry.openSite"),
				style: Object.assign({ border: 0, cursor: "pointer", fontFamily: "inherit" },
					hovered
						? Object.assign({}, S.externalLink, { color: PALETTE.primary, background: "rgba(" + PALETTE.primaryRgb + ",0.10)" })
						: S.externalLink),
				onMouseEnter: function () { setHovered(true); },
				onMouseLeave: function () { setHovered(false); },
				onClick: function () {
					var live = accountPlatformPages();
					// open(page, onClose)：官方流程接管；onClose 无需动作（弹层数据随轮询刷新）
					if (live) live.open("top-up", function () { });
				},
			}, t("entry.topUp"));
		}

		/** 可在界面直出的服务端文案白名单（都是插件自己产出、用户可行动的）：命中即原样显示，
		 *  其余统一显示"查询失败"，避免把网络/解析异常原文暴露给用户。 */
		var SHOWABLE_SERVER_ERROR = /^(API 密钥无效|凭证无效|凭证被拒绝（HTTP \d{3}）|官方暂未提供查询接口|未识别到额度字段|无可用端点|请求超时（\d+ms）|HTTP \d{3}|WorkBuddy2API 未登录|WorkBuddy2API 未添加账号|WorkBuddy2API 额度数据不完整|登录已失效，请重新登录|登录状态刷新失败，请稍后重试|登录授权换取临时凭证失败，请重新登录|登录授权换取临时凭证失败，请稍后重试|读取登录凭证失败)$/;

		/** 提供方凭证声明（来自映射登记表）；没有声明的提供方沿用旧凭证体系。 */
		function providerCredential(p) {
			if (!p || !p.providerId) return null;
			var pid = canonicalProvider(p.billingProviderId || p.providerId);
			var meta = REGISTRY.providers[pid];
			return meta && meta.credential ? meta.credential : null;
		}

		/**
		 * 提供方状态提示：按快照的 `status` 分流。
		 *   2 未配置凭证 / 3 未适配 / 7 无生效套餐 → 各自的固定文案
		 *   4 凭证被拒 / 5 请求失败 / 6 无有效数据 → 白名单 message 直出，否则"查询失败"
		 */
		function providerErrText(p) {
			if (!p) return t("card.queryFailed");
			if (p.status === 2) {
				var cred = providerCredential(p);
				return cred ? (regLabel(cred.missingText) || t("card.noApiKey")) : t("card.noApiKey");
			}
			if (p.status === 3) return t("card.unsupported");
			if (p.status === 7) return t("card.noPlan");
			var msg = typeof p.message === "string" ? p.message.trim() : "";
			return msg && SHOWABLE_SERVER_ERROR.test(msg) ? locServer(msg) : t("card.queryFailed");
		}

		/** 模型路由 id 去供应商前缀：pi-ai 形态 "provider/model"（如 deepseek/deepseek-v4.1-flash，
		 *  Command Code 路由 DeepSeek 模型即此形态）→ 只留纯净模型名；无前缀原样返回。
		 *  只切 provider 段（到最后一个 "/" 为止），模型名本体一个字符不少；
		 *  畸形输入（"/x"、尾斜杠、空串）一律原样返回，宁留全名不误切。 */
		function shortModelName(name) {
			var s = String(name == null ? "" : name);
			var i = s.lastIndexOf("/");
			var r = i > 0 ? s.slice(i + 1) : s;
			return r || s;
		}

		/** 快照状态码 → 圆点色：1 成功（绿）/ 2·3·7 稳定非成功（空闲灰）/ 其余（红）。 */
		function statusDot(p) {
			if (!p) return "idle";
			if (p.status === 1) return "ok";
			if (p.status === 2 || p.status === 3 || p.status === 7) return "idle";
			return "err";
		}

		/** 套餐/等级名（快照 quota.plan） */
		function planOf(p) {
			return (p && p.quota && typeof p.quota.plan === "string") ? p.quota.plan : "";
		}

		/** 金额展示：千分位 + 两位小数，带币种（如 49.59 CNY / $12.50）。 */
		function fmtMoneyWithCurrency(amount, currency) {
			if (typeof amount !== "number" || !isFinite(amount)) return "—";
			var fixed = Math.abs(amount).toFixed(2);
			var intLen = fixed.length - 3;
			var noGrouping = currency === "积分" || currency === "Credits";
			var head = noGrouping ? fixed.slice(0, intLen) : fixed.slice(0, intLen).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
			var text = head + fixed.slice(intLen);
			return (amount < 0 ? "-" : "") + text + (currency ? " " + currency : "");
		}

		/**
		 * 快照 → 弹层明细行。按 billingType 分两条：
		 *  quota：每个时间窗一行（已用% + 重置倒计时），附加额度（结转/加油包）各一行
		 *  balance：主余额 + 各账户明细（充值/赠送/累计消费）+ 消耗统计
		 * 只做展示，不参与判色（判色只读 status/usedPct/amount）。
		 */
		function providerRows(p) {
			var rows = [];
			if (p.billingType === "quota") {
				var windows = (p.quota && p.quota.timeWindows) || [];
				for (var i = 0; i < windows.length; i++) {
					var w = windows[i];
					if (!w || typeof w.usedPct !== "number") continue;
					var lab = PERIOD_LABEL[w.period] || [w.period, w.period];
					// 编程专项额度：用独立名称（如"编程额度"）与总额度区分，同一 period 会有两行
					var baseLabel = w.scope === "code" ? SCOPE_CODE_LABEL : lab[0];
					// 倒计时拼在标签里（与改造前一致：`5小时用量（2h 44min后重置）`）
					var labelText = baseLabel;
					if (w.resetAt) {
						var left = w.resetAt - Date.now();
						labelText = baseLabel + "（" + formatResetIn(Math.max(0, left)) + "后重置）";
					}
					var amountDetail;
					if (typeof w.used === "number" && typeof w.total === "number"
						&& typeof w.unit === "string" && w.unit.trim()) {
						var fmtAmount = function (value) {
							return Number(value).toFixed(2);
						};
						amountDetail = t("card.amountDetail", {
							used: fmtAmount(w.used),
							total: fmtAmount(w.total),
							unit: w.unit.trim(),
						});
					}
					rows.push(h(MetricRow, {
						key: "w" + i, label: locServer(labelText), value: fmtQuotaPct(w.usedPct, w) + "%", pct: w.usedPct,
						detail: amountDetail,
					}));
				}
				var extras = (p.quota && p.quota.extraQuotas) || [];
				for (var j = 0; j < extras.length; j++) {
					var q = extras[j];
					if (!q) continue;
					var qLabel = locServer(q.label);
					var qValue = fmtMoneyWithCurrency(q.amount, q.currency);
					var qPct;
					var qColorValue;
					// progress（如 Kimi 加油包）分两种形态：
					//   有上限 → 保持改造前的一行式：`加油包（余额 ¥0.00，周期消费 ¥0.00 / ¥30.00）` + 百分比 + 进度条
					//   无上限 → 左右分栏：左 `加油包（余额 ¥0.00）`，右 `周期消费 ¥0.00 / 无限制`（不画进度条、文字不染色）
					if (q.progress && typeof q.progress.used === "number") {
						var progCur = q.progress.currency || q.currency;
						var moneySym = function (n, cur) {
							if (cur === "CNY") return "¥" + n.toFixed(2);
							if (cur === "USD") return "$" + n.toFixed(2);
							return fmtMoneyWithCurrency(n, cur);
						};
						var hasLimit = typeof q.progress.limit === "number" && q.progress.limit > 0;
						if (hasLimit) {
							qPct = Math.max(0, Math.min(100, Math.round((q.progress.used / q.progress.limit) * 100)));
							qLabel = t("extra.withProgress", {
								label: qLabel,
								amount: moneySym(q.amount, q.currency),
								used: moneySym(q.progress.used, progCur),
								limit: moneySym(q.progress.limit, progCur),
							});
							qValue = qPct + "%";
						} else {
							qLabel = t("extra.withBalance", { label: qLabel, amount: moneySym(q.amount, q.currency) });
							qValue = t("extra.progressText", {
								used: moneySym(q.progress.used, progCur),
								limit: t("extra.unlimited"),
							});
							qColorValue = false;
						}
					}
					rows.push(h(MetricRow, {
						key: "q" + j, label: qLabel, value: qValue,
						detail: q.detail ? locServer(q.detail) : undefined,
						pct: qPct,
						colorValue: qColorValue,
					}));
				}
			} else if (p.billingType === "balance") {
				var b = p.balance || {};
				var accounts = b.accounts || [];
				// 有账户明细时按账户分行（DeepSeek 多币种 / 账号渠道 充值+赠送 / Moonshot 现金+代金券）；
				// 只有"总额"没有明细时才单独显示一行，避免总额与账户行重复。
				if (accounts.length) {
					for (var k = 0; k < accounts.length; k++) {
						var a = accounts[k];
						if (!a) continue;
						// 明细优先用结构化 parts（各家自己的分项名，如现金/代金券），
						// 没有则回退到充值/赠送（DeepSeek 系）。
						var detailText;
						if (Array.isArray(a.parts) && a.parts.length) {
							var segs = [];
							for (var pi = 0; pi < a.parts.length; pi++) {
								var pp = a.parts[pi];
								if (!pp) continue;
								segs.push(locServer(pp.label) + " " + fmtMoneyWithCurrency(pp.amount, ""));
							}
							detailText = segs.length ? segs.join(" · ") : undefined;
						} else {
							var parts = [];
							if (typeof a.recharged === "number") parts.push("充值 " + fmtMoneyWithCurrency(a.recharged, ""));
							if (typeof a.granted === "number") parts.push("赠送 " + fmtMoneyWithCurrency(a.granted, ""));
							detailText = parts.length ? parts.join(" · ") : undefined;
						}
						var acctLabel = locServer(a.label);
						if (typeof a.expiresAt === "number" && isFinite(a.expiresAt)) {
							var expiryDate = fmtDate(a.expiresAt);
							if (expiryDate) {
								acctLabel = h(React.Fragment, null, acctLabel,
									h("span", {
										style: {
											fontSize: "10px", fontWeight: 400,
											color: "var(--dsw-alias-label-tertiary)",
										},
									}, t("card.expiresSuffix", { date: expiryDate })));
							}
						}
						rows.push(h(MetricRow, {
							key: "a" + k, label: acctLabel, value: fmtMoneyWithCurrency(a.amount, a.currency),
							detail: detailText,
							detailLeft: typeof a.spent === "number" ? "累计消费 " + fmtMoneyWithCurrency(a.spent, "") : undefined,
						}));
					}
				} else {
					rows.push(h(MetricRow, {
						key: "amount", label: "可用余额", value: fmtMoneyWithCurrency(b.amount, b.currency),
					}));
				}
				var sp = b.spending || {};
				if (typeof sp.thisMonth === "number") {
					rows.push(h(MetricRow, { key: "spendM", label: "本月消耗", value: fmtMoneyWithCurrency(sp.thisMonth, sp.currency) }));
				}
				if (typeof sp.total === "number") {
					rows.push(h(MetricRow, { key: "spendT", label: "总消耗", value: fmtMoneyWithCurrency(sp.total, sp.currency) }));
				}
			}
			if (!rows.length) return h("div", { style: S.muted }, t("card.noProviderData"));
			return rows;
		}

/** 未适配供应商：拼 GitHub issue 申请链接（预填供应商名 / 提供方 id / 环境）。 */
function adapterIssueUrl(label, providerId, baseURL) {
	var ver = (overviewCache && overviewCache.version) || "";
	var isDesktop = typeof window !== "undefined" && !!window.dshDesktop;
	var ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "") : "";
	var os = /Windows/i.test(ua) ? "Windows"
		: /Mac OS X|Macintosh/i.test(ua) ? "macOS"
			: /Linux/i.test(ua) ? "Linux" : "";
	var env = (isDesktop ? t("entry.feedbackEnvDesktop") : t("entry.feedbackEnvWeb"))
		+ (os ? " / " + os : "");
	var safeBaseURL = "";
	if (typeof baseURL === "string" && baseURL.trim()) {
		try {
			var parsedBaseURL = new URL(baseURL.trim());
			parsedBaseURL.username = "";
			parsedBaseURL.password = "";
			parsedBaseURL.search = "";
			parsedBaseURL.hash = "";
			safeBaseURL = parsedBaseURL.toString();
		} catch {
			safeBaseURL = baseURL.trim();
		}
	}
	return "https://github.com/licyer/dsh-token-monitor/issues/new"
		+ "?title=" + encodeURIComponent(t("entry.applyAdapterTitle", { name: label || "" }))
		+ "&body=" + encodeURIComponent(t("entry.applyAdapterBody", {
			name: label || "—",
			id: providerId || "—",
			baseURL: safeBaseURL,
			version: ver ? "v" + ver : "—",
			env: env,
		}));
}

		/** 点击“申请适配”先在站内说明维护范围，再由用户决定是否继续到 GitHub。 */
		function AdapterRequestDialog(props) {
			var title = t("adapter.dialogTitle");
			var arrowIcon = h("svg", {
				width: 13, height: 13, viewBox: "0 0 24 24",
				fill: "none", stroke: "currentColor", strokeWidth: 2,
				strokeLinecap: "round", strokeLinejoin: "round",
				"aria-hidden": "true", style: { flex: "none" },
			},
				h("path", { d: "M13 5h6v6" }),
				h("path", { d: "M19 5 5 19" }));
			var buttonStyle = {
				height: "30px", padding: "0 12px", borderRadius: "8px",
				border: "1px solid var(--dsw-alias-border-l3, #d0d5dd)",
				background: "transparent", color: "inherit",
				fontFamily: "inherit", fontSize: "12px", cursor: "pointer",
				boxSizing: "border-box",
			};
			function close(event) {
				if (event && event.target !== event.currentTarget) return;
				if (typeof props.onClose === "function") props.onClose();
			}
			return h("div", {
				style: {
					position: "fixed", inset: 0, zIndex: 100000,
					display: "flex", alignItems: "center", justifyContent: "center",
					padding: "16px", boxSizing: "border-box",
					background: "rgba(0, 0, 0, 0.35)",
				},
				onMouseDown: close,
			},
				h("div", {
					style: {
						width: "min(440px, 100%)", maxHeight: "calc(100vh - 32px)",
						overflow: "auto", boxSizing: "border-box",
						padding: "18px", borderRadius: "12px",
						background: "var(--dsw-alias-bg-module-platform, #ffffff)",
						color: "var(--dsw-alias-label-primary, #111827)",
						boxShadow: "0 12px 40px rgba(0, 0, 0, 0.22)",
						display: "flex", flexDirection: "column", gap: "12px",
						fontFamily: "inherit", fontSize: "13px", lineHeight: "20px",
					},
					role: "dialog", "aria-modal": "true", "aria-label": title,
				},
					h("div", { style: { fontSize: "15px", lineHeight: "22px", fontWeight: 600 } }, title),
					h("p", {
						style: {
							margin: 0, fontSize: "13px", lineHeight: "21px",
							color: "var(--dsw-alias-label-secondary, #4b5563)",
						},
					}, t("adapter.dialogIntro")),
					h("p", {
						style: {
							margin: 0, fontSize: "13px", lineHeight: "21px",
							color: "var(--dsw-alias-label-secondary, #4b5563)",
						},
					}, t("adapter.dialogLimitations")),
					h("div", {
						style: {
							display: "flex", flexDirection: "column", gap: "4px",
							padding: "10px 12px", borderRadius: "8px",
							background: "rgba(65, 118, 230, 0.06)",
							border: "1px solid rgba(65, 118, 230, 0.18)",
						},
					},
						h("div", { style: { fontSize: "12.5px", lineHeight: "18px", fontWeight: 600, color: PALETTE.primary } },
							t("adapter.dialogSelfTitle")),
						h("p", { style: { margin: 0, fontSize: "12.5px", lineHeight: "20px" } },
							t("adapter.dialogSelf"), " ",
							h("a", {
								href: "https://github.com/licyer/dsh-token-monitor/blob/main/CONTRIBUTING.md",
								target: "_blank", rel: "noopener noreferrer",
								style: {
									display: "inline-flex", alignItems: "center", gap: "3px",
									verticalAlign: "text-bottom",
									fontSize: "12px", lineHeight: "18px", fontWeight: 500,
									color: PALETTE.primary, textDecoration: "underline",
									textUnderlineOffset: "2px",
								},
							}, t("adapter.guide"), arrowIcon))),
					h("div", { style: { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: "8px", marginTop: "4px" } },
						h("button", { type: "button", onClick: close, style: buttonStyle }, t("adapter.cancel")),
						h("a", {
							href: adapterIssueUrl(props.label, props.providerId, props.baseURL),
							target: "_blank", rel: "noopener noreferrer",
							onClick: function () { if (typeof props.onClose === "function") props.onClose(); },
							style: Object.assign({}, buttonStyle, {
								display: "inline-flex", alignItems: "center", textDecoration: "none",
								background: PALETTE.primary, borderColor: PALETTE.primary, color: PALETTE.onPrimary,
							}),
						}, t("adapter.continue")))));
		}

		/** 插件凭证配置弹窗：字段由提供方的 credential 声明驱动；OAuth 与 AccessKey 二选一。 */
		function AliyunOAuthPanel(props) {
			var phaseState = React.useState("idle");
			var phase = phaseState[0], setPhase = phaseState[1];
			var authUrlState = React.useState("");
			var authUrl = authUrlState[0], setAuthUrl = authUrlState[1];
			var errorState = React.useState("");
			var errorCode = errorState[0], setErrorCode = errorState[1];
			var copiedState = React.useState(false);
			var copied = copiedState[0], setCopied = copiedState[1];
			var timerRef = React.useRef(null);
			var flowIdRef = React.useRef("");

			function stopPolling() {
				if (timerRef.current) {
					clearTimeout(timerRef.current);
					timerRef.current = null;
				}
			}

			function cancelServerFlow() {
				var flowId = flowIdRef.current;
				flowIdRef.current = "";
				if (!flowId) return;
				fetch("/token-monitor/auth/aliyun/cancel", {
					method: "POST",
					headers: { "content-type": "application/json", accept: "application/json" },
					body: JSON.stringify({ flowId: flowId }),
				}).catch(function () { /* 关闭弹窗不影响本地登录流程清理 */ });
			}

			function errorTextFor(code) {
				if (code === "expired") return t("credential.oauthExpired");
				if (code === "denied") return t("credential.oauthDenied");
				return t("credential.oauthFailed");
			}

			function schedulePoll(flowId) {
				timerRef.current = setTimeout(function () {
					timerRef.current = null;
					if (flowIdRef.current !== flowId) return;
					fetch("/token-monitor/auth/aliyun/poll?flowId=" + encodeURIComponent(flowId), {
						headers: { accept: "application/json" },
					})
						.then(function (r) { return r.json().catch(function () { return {}; }); })
						.then(function (data) {
							if (flowIdRef.current !== flowId) return;
							if (data && data.status === "pending") {
								schedulePoll(flowId);
								return;
							}
							flowIdRef.current = "";
							if (data && data.status === "done") {
								setPhase("success");
								if (typeof props.onSaved === "function") props.onSaved(props.providerId);
								return;
							}
							setPhase("error");
							setErrorCode((data && data.error) || (data && data.status === "expired" ? "expired" : "failed"));
						})
						.catch(function () {
							if (flowIdRef.current !== flowId) return;
							setPhase("error");
							setErrorCode("failed");
						});
				}, 1200);
			}

			function openAuthUrl(url) {
				try { window.open(url, "_blank", "noopener,noreferrer"); } catch { /* 浏览器拦截时仍显示链接 */ }
			}

			function start() {
				if (phase === "starting" || phase === "waiting") return;
				stopPolling();
				cancelServerFlow();
				setPhase("starting");
				setErrorCode("");
				setAuthUrl("");
				setCopied(false);
				fetch("/token-monitor/auth/aliyun/start", {
					method: "POST",
					headers: { "content-type": "application/json", accept: "application/json" },
					body: JSON.stringify({ providerId: props.providerId }),
				})
					.then(function (r) { return r.json().catch(function () { return {}; }).then(function (data) { return { ok: r.ok, data: data }; }); })
					.then(function (res) {
						if (!res.ok || !res.data || !res.data.ok || !res.data.authUrl || !res.data.flowId) {
							setPhase("error");
							setErrorCode("failed");
							return;
						}
						flowIdRef.current = res.data.flowId;
						setAuthUrl(res.data.authUrl);
						setPhase("waiting");
						openAuthUrl(res.data.authUrl);
						schedulePoll(res.data.flowId);
					})
					.catch(function () {
						setPhase("error");
						setErrorCode("failed");
					});
			}

			function copyAuthUrl() {
				if (!authUrl) return;
				try {
					Promise.resolve(navigator.clipboard && navigator.clipboard.writeText(authUrl))
						.then(function () { setCopied(true); })
						.catch(function () { /* 复制失败时链接仍可点击 */ });
				} catch { /* 忽略 Clipboard API 不可用 */ }
			}

			React.useEffect(function () {
				return function () {
					stopPolling();
					cancelServerFlow();
				};
			}, []);

			var primaryStyle = {
				height: "30px", padding: "0 12px", borderRadius: "8px", border: 0,
				background: PALETTE.primary, color: "#ffffff", fontFamily: "inherit", fontSize: "12px",
				cursor: "pointer", textDecoration: "none", display: "inline-flex", alignItems: "center",
			};
			var secondaryStyle = {
				height: "30px", padding: "0 12px", borderRadius: "8px",
				border: "1px solid var(--dsw-alias-border-l3, #d0d5dd)",
				background: "transparent", color: "inherit",
				fontFamily: "inherit", fontSize: "12px", cursor: "pointer",
			};
			var linkStyle = {
				color: PALETTE.primary, textDecoration: "none", display: "inline-flex",
				alignItems: "center", fontSize: "12px", lineHeight: "18px", fontWeight: 500,
			};

			if (phase === "waiting") {
				return h("div", { style: { display: "flex", flexDirection: "column", gap: "10px" } },
					h("div", { style: { fontSize: "12px", lineHeight: "18px" } }, t("credential.oauthWaiting")),
					h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px" } },
						authUrl ? h("a", {
							href: authUrl, target: "_blank", rel: "noopener noreferrer", style: linkStyle,
						}, t("credential.oauthReopen")) : null,
						authUrl ? h("button", { type: "button", onClick: copyAuthUrl, style: secondaryStyle },
							t(copied ? "credential.oauthCopied" : "credential.oauthCopy")) : null),
					h("div", { style: { display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "2px" } },
						h("button", { type: "button", onClick: function () { if (typeof props.onClose === "function") props.onClose(); }, style: secondaryStyle }, t("credential.cancel"))));
			}

			if (phase === "success") {
				return h("div", { style: { fontSize: "12px", lineHeight: "18px" } }, t("credential.oauthWaiting"));
			}

			if (phase === "starting") {
				return h("div", { style: { display: "flex", flexDirection: "column", gap: "10px" } },
					h("div", { style: { fontSize: "12px", lineHeight: "18px" } }, t("credential.oauthStarting")),
					h("div", { style: { display: "flex", justifyContent: "flex-end" } },
						h("button", { type: "button", onClick: function () { if (typeof props.onClose === "function") props.onClose(); }, style: secondaryStyle }, t("credential.cancel"))));
			}

			return h("div", { style: { display: "flex", flexDirection: "column", gap: "10px" } },
				h("div", { style: { fontSize: "12.5px", lineHeight: "20px", color: "var(--dsw-alias-label-secondary)" } }, t("credential.oauthIntro")),
				errorCode ? h("div", { style: { fontSize: "12px", lineHeight: "18px", color: PALETTE.error } }, errorTextFor(errorCode)) : null,
				h("div", { style: { display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "2px" } },
					h("button", { type: "button", onClick: function () { if (typeof props.onClose === "function") props.onClose(); }, style: secondaryStyle }, t("credential.cancel")),
					h("button", { type: "button", onClick: start, style: primaryStyle }, t("credential.oauthOpen"))));
		}

		function CredentialDialog(props) {
			var schema = props.schema || {};
			var fields = Array.isArray(schema.fields) ? schema.fields : [];
			var initial = {};
			for (var fi = 0; fi < fields.length; fi += 1) {
				if (fields[fi] && fields[fi].key) initial[fields[fi].key] = "";
			}
			var valuesState = React.useState(initial);
			var values = valuesState[0], setValues = valuesState[1];
			var uiState = React.useState({ saving: false, error: "" });
			var ui = uiState[0], setUi = uiState[1];
			var revealState = React.useState({});
			var revealed = revealState[0], setRevealed = revealState[1];
			var authMethods = Array.isArray(schema.authMethods) ? schema.authMethods.filter(function (method) {
				return method && (method.id === "oauth" || method.id === "accessKey");
			}) : [];
			var defaultAuthMethod = authMethods.find(function (method) { return method.recommended; }) || authMethods[0] || null;
			var authMethodState = React.useState(defaultAuthMethod ? defaultAuthMethod.id : "");
			var activeAuthMethod = authMethodState[0], setActiveAuthMethod = authMethodState[1];
			var isOAuth = activeAuthMethod === "oauth";
			React.useEffect(function () {
				if (authMethods.length <= 1 || !authMethods.some(function (method) { return method.id === "accessKey"; })) return;
				fetch("/token-monitor/credentials", { headers: { accept: "application/json" } })
					.then(function (r) { return r.ok ? r.json() : null; })
					.then(function (data) {
						var stored = data && data.ok && data.providers && data.providers[props.providerId];
						if (stored && stored.configured && stored.kind === "accessKey") setActiveAuthMethod("accessKey");
					})
					.catch(function () { /* 读取已存凭证类型失败时保持默认 OAuth tab */ });
			}, [props.providerId]);

			function setField(key, value) {
				setValues(function (prev) {
					var next = Object.assign({}, prev);
					next[key] = value;
					return next;
				});
			}

			function toggleReveal(key) {
				setRevealed(function (prev) {
					var next = Object.assign({}, prev);
					next[key] = !next[key];
					return next;
				});
			}

			function submit(event) {
				if (event && event.preventDefault) event.preventDefault();
				if (ui.saving) return;
				for (var i = 0; i < fields.length; i += 1) {
					var field = fields[i];
					if (!field || !field.key) continue;
					var value = typeof values[field.key] === "string" ? values[field.key].trim() : "";
					if (field.required && !value) {
						setUi({ saving: false, error: t("credential.required", { field: regLabel(field.label) || field.key }) });
						return;
					}
				}
				setUi({ saving: true, error: "" });
				fetch("/token-monitor/credentials", {
					method: "POST",
					headers: { "content-type": "application/json", accept: "application/json" },
					body: JSON.stringify({
						providerId: props.providerId,
						kind: schema.kind,
						fields: values,
					}),
				})
					.then(function (r) {
						return r.json().catch(function () { return {}; }).then(function (data) {
							return { ok: r.ok, data: data };
						});
					})
					.then(function (res) {
						if (res.ok && res.data && res.data.ok) {
							setUi({ saving: false, error: "" });
							if (typeof props.onSaved === "function") props.onSaved(props.providerId);
						} else {
							setUi({ saving: false, error: (res.data && res.data.error) || t("credential.saveFailed") });
						}
					})
					.catch(function () {
						setUi({ saving: false, error: t("credential.saveFailed") });
					});
			}

			function close(event) {
				if (event && event.target !== event.currentTarget) return;
				if (ui.saving) return;
				if (typeof props.onClose === "function") props.onClose();
			}

			function eyeIcon(visible) {
				var svgProps = {
					width: 16, height: 16, viewBox: "0 0 24 24",
					fill: "none", stroke: "currentColor", strokeWidth: 2,
					strokeLinecap: "round", strokeLinejoin: "round",
					"aria-hidden": "true", style: { display: "block" },
				};
				if (visible) {
					return h("svg", svgProps,
						h("path", { d: "M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" }),
						h("path", { d: "M14.084 14.158a3 3 0 0 1-4.242-4.242" }),
						h("path", { d: "M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" }),
						h("path", { d: "m2 2 20 20" }));
				}
				return h("svg", svgProps,
					h("path", { d: "M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" }),
					h("circle", { cx: 12, cy: 12, r: 3 }));
			}

			var title = regLabel(schema.title) || t("credential.title");
			var helpParts = Array.isArray(schema.helpParts) ? schema.helpParts : [];
			var helpNote = regLabel(schema.helpNote);
			var arrowIcon = h("svg", {
				width: 13, height: 13, viewBox: "0 0 24 24",
				fill: "none", stroke: "currentColor", strokeWidth: 2,
				strokeLinecap: "round", strokeLinejoin: "round",
				"aria-hidden": "true", style: { display: "inline-block", marginLeft: "3px", verticalAlign: "-2px" },
			},
				h("path", { d: "M13 5h6v6" }),
				h("path", { d: "M19 5 5 19" }));
			return h("div", {
				style: {
					position: "fixed", inset: 0, zIndex: 100000,
					display: "flex", alignItems: "center", justifyContent: "center",
					padding: "16px", boxSizing: "border-box",
					background: "rgba(0, 0, 0, 0.35)",
				},
				onMouseDown: close,
			},
				h("form", {
					style: {
						width: "min(420px, 100%)", boxSizing: "border-box",
						padding: "18px", borderRadius: "12px",
						background: "var(--dsw-alias-bg-module-platform, #ffffff)",
						color: "var(--dsw-alias-label-primary, #111827)",
						boxShadow: "0 12px 40px rgba(0, 0, 0, 0.22)",
						display: "flex", flexDirection: "column", gap: "12px",
						fontFamily: "inherit", fontSize: "13px", lineHeight: "20px",
					},
					role: "dialog", "aria-modal": "true", "aria-label": title,
					onSubmit: submit,
				},
					h("div", { style: { fontSize: "15px", lineHeight: "22px", fontWeight: 600 } }, title),
					authMethods.length > 1 ? h("div", {
						role: "tablist", "aria-label": title,
						style: { display: "flex", gap: "18px", borderBottom: "1px solid var(--dsw-alias-border-l3, #e5e7eb)", marginTop: "-2px" },
					}, authMethods.map(function (method) {
						var active = activeAuthMethod === method.id;
						return h("button", {
							key: method.id, type: "button", role: "tab",
							"aria-selected": active,
							onClick: function () { setActiveAuthMethod(method.id); setUi({ saving: false, error: "" }); },
							style: {
								border: 0, background: "transparent", padding: "0 0 7px 0",
								fontFamily: "inherit", fontSize: "12px", lineHeight: "18px",
								fontWeight: active ? 600 : 400,
								color: active ? PALETTE.primary : "var(--dsw-alias-label-secondary, #4b5563)",
								borderBottom: active ? "2px solid " + PALETTE.primary : "2px solid transparent",
								marginBottom: "-1px", cursor: "pointer", whiteSpace: "nowrap",
							},
						}, regLabel(method.label), method.recommended
							? h("span", { style: { marginLeft: "4px", fontSize: "10px", fontWeight: 500, opacity: 0.8 } }, t("credential.recommended"))
							: null);
					})) : null,
					isOAuth ? h(AliyunOAuthPanel, {
						providerId: props.providerId,
						onSaved: props.onSaved,
						onClose: props.onClose,
					}) : h(React.Fragment, null,
					fields.map(function (field) {
						if (!field || !field.key) return null;
						var fieldLabel = regLabel(field.label) || field.key;
						var isPassword = field.type === "password";
						var visible = !!revealed[field.key];
						var inputId = "tm-credential-" + props.providerId + "-" + field.key;
						return h("div", { key: field.key, style: { display: "flex", flexDirection: "column", gap: "5px" } },
							h("label", {
								htmlFor: inputId,
								style: { fontSize: "12px", lineHeight: "18px", color: "var(--dsw-alias-label-secondary, #4b5563)" },
							}, fieldLabel + (field.required ? " *" : "")),
							h("div", { style: { position: "relative" } },
								h("input", {
									id: inputId,
									type: isPassword && !visible ? "password" : "text",
									value: typeof values[field.key] === "string" ? values[field.key] : "",
									onChange: function (event) { setField(field.key, event.target.value); },
									autoComplete: "off",
									spellCheck: false,
									style: {
										width: "100%", height: "34px", boxSizing: "border-box",
										padding: isPassword ? "0 36px 0 9px" : "0 9px",
										borderRadius: "8px",
										border: "1px solid var(--dsw-alias-border-l3, #d0d5dd)",
										background: "var(--dsw-alias-bg-module-platform, transparent)",
										color: "inherit", fontFamily: "inherit", fontSize: "13px",
										outline: "none",
									},
								}),
								isPassword ? h("button", {
									type: "button",
									"aria-label": visible ? t("credential.hideSecret") : t("credential.showSecret"),
									onClick: function () { toggleReveal(field.key); },
									style: {
										position: "absolute", right: "4px", top: "50%",
										transform: "translateY(-50%)", width: "28px", height: "28px",
										display: "inline-flex", alignItems: "center", justifyContent: "center",
										border: 0, background: "transparent", padding: 0,
										color: "var(--dsw-alias-label-tertiary, #6b7280)", cursor: "pointer",
									},
								}, eyeIcon(visible)) : null));
					}),
					helpParts.length ? h("div", { style: { fontSize: "11px", lineHeight: "17px", color: "var(--dsw-alias-label-tertiary, #6b7280)" } },
						helpParts.map(function (part, index) {
							if (!part) return null;
							var partText = regLabel(part.text);
							if (!Object.prototype.hasOwnProperty.call(part, "url")) {
								return h("span", { key: index }, partText);
							}
							return h("a", {
								key: index,
								href: part.url || undefined,
								target: part.url ? "_blank" : undefined,
								rel: part.url ? "noopener noreferrer" : undefined,
								style: {
									color: PALETTE.primary, textDecoration: "none",
									cursor: part.url ? "pointer" : "default",
								},
							}, partText, part.arrow ? arrowIcon : null);
						})) : null,
					helpNote ? h("div", { style: { fontSize: "11px", lineHeight: "17px", color: "var(--dsw-alias-label-tertiary, #6b7280)" } }, helpNote) : null,
					h("div", { style: { fontSize: "11px", lineHeight: "17px", color: "var(--dsw-alias-label-tertiary, #6b7280)" } }, t("credential.storageNote")),
					ui.error ? h("div", { style: { fontSize: "12px", lineHeight: "18px", color: PALETTE.error } }, ui.error) : null,
					h("div", { style: { display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "2px" } },
						h("button", {
							type: "button", disabled: ui.saving, onClick: close,
							style: {
								height: "30px", padding: "0 12px", borderRadius: "8px",
								border: "1px solid var(--dsw-alias-border-l3, #d0d5dd)",
								background: "transparent", color: "inherit",
								fontFamily: "inherit", fontSize: "12px", cursor: ui.saving ? "default" : "pointer",
							},
						}, t("credential.cancel")),
						h("button", {
							type: "submit", disabled: ui.saving,
							style: {
								height: "30px", padding: "0 12px", borderRadius: "8px", border: 0,
								background: "var(--dsw-alias-state-business-primary, #4176e6)",
								color: "#ffffff", fontFamily: "inherit", fontSize: "12px",
								cursor: ui.saving ? "default" : "pointer", opacity: ui.saving ? 0.7 : 1,
							},
						}, ui.saving ? t("credential.saving") : t("credential.save"))))));
		}

		function checkinStatusOf(checkin) {
			if (!checkin || typeof checkin !== "object") return "";
			if (typeof checkin.status === "string" && checkin.status) return checkin.status;
			if (checkin.checked === true) return "checked";
			if (checkin.checked === false) return "unchecked";
			return "unknown";
		}

		function checkinTagInfo(checkin) {
			var status = checkinStatusOf(checkin);
			if (!status) return null;
			var keys = {
				checked: "checkin.checked", unchecked: "checkin.unchecked",
				unknown: "checkin.unknown", checking: "checkin.checking",
				signing: "checkin.signing", error: "checkin.error",
				device_checked: "checkin.deviceChecked",
			};
			var label = keys[status] ? t(keys[status]) : status;
			var color = status === "checked" || status === "device_checked" ? PALETTE.success
				: status === "unchecked" ? PALETTE.primary
					: status === "error" ? PALETTE.error
						: "var(--dsw-alias-label-tertiary, #6b7280)";
			var tip = (checkin && (checkin.error || checkin.message)) || "";
			return { status: status, label: label, color: color, tip: typeof tip === "string" ? tip : "" };
		}

		function isUncheckedCheckin(checkin) {
			var status = checkinStatusOf(checkin);
			return status === "unchecked" || (checkin && checkin.checked === false);
		}

		function CheckinTag(props) {
			var info = checkinTagInfo(props.checkin);
			if (!info) return null;
			return h("span", {
				"data-tip": info.tip || undefined,
				style: {
					display: "inline-flex", alignItems: "center", height: "18px",
					padding: "0 6px", boxSizing: "border-box",
					border: "1px solid color-mix(in srgb, currentColor 32%, transparent)",
					borderRadius: "999px",
					background: "color-mix(in srgb, currentColor 8%, transparent)",
					color: info.color, fontSize: "10px", fontWeight: 400,
					lineHeight: "16px", whiteSpace: "nowrap", flexShrink: 0,
				},
			}, info.label);
		}

		function WorkBuddyCheckinEntry(props) {
			return h("div", { style: S.section },
				h("div", { style: { display: "flex", alignItems: "center", gap: "8px" } },
					h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-secondary)" } },
						props.count > 0 ? t("checkin.pending", { n: props.count }) : t("checkin.allChecked")),
					h("span", { style: { flex: 1 } }),
					h("button", {
						type: "button", disabled: props.busy, onClick: props.onCheckin,
						style: {
							background: PALETTE.primary, border: 0, borderRadius: "6px",
							padding: "3px 9px", cursor: props.busy ? "default" : "pointer",
							fontFamily: "inherit", fontSize: "11px", lineHeight: "16px",
							color: PALETTE.onPrimary, opacity: props.busy ? 0.65 : 1, flexShrink: 0,
						},
					}, props.busy ? t("checkin.signingNow") : t("checkin.oneClick"))));
		}

		function checkinSkippedSummary(skipped) {
			var checkedCount = 0;
			var reasons = [];
			var seen = {};
			for (var i = 0; i < skipped.length; i++) {
				var r = skipped[i] || {};
				if (r.status === "checked" || r.status === "device_checked") {
					checkedCount += 1;
					continue;
				}
				var text = r.message ? String(r.message)
					: r.status === "error" ? t("checkin.statusQueryFailed")
						: r.status === "checking" ? t("checkin.checking")
							: r.status === "signing" ? t("checkin.signing")
								: r.status && r.status !== "unknown" ? String(r.status) : t("checkin.statusUnknown");
				if (!seen[text]) {
					seen[text] = true;
					reasons.push(text);
				}
			}
			if (reasons.length) return reasons.join(" · ");
			return checkedCount > 0 ? t("checkin.noUnchecked") : t("checkin.statusUnknown");
		}

		function ProviderCard(props) {
			var p = props.provider;
			var cred = p && (p.status === 2 || p.status === 4) ? providerCredential(p) : null;
			if (!p) {
				return h("div", { style: S.section },
					h("div", { style: S.sectionTitle }, t("card.currentModel")),
					h("div", { style: S.muted }, props.model
						? t("card.routeUnmonitored", { p: props.model.provider, m: shortModelName(props.model.model) })
						: t("card.modelNotIdentified")));
			}
			// 已配置但未适配的当前提供方（status 3）：占位提示
	if (p.status === 3) {
				return h("div", { style: S.section },
					h("div", { style: S.sectionTitle },
						h("span", { style: S.dot("idle") }),
						h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
							h("span", null, p.label),
							h(ProviderSiteLink, { url: providerUrl(p.billingProviderId || p.providerId, p.billingType), kind: p.billingType })),
						h("span", { style: { flex: 1 } }),
						h("span", { style: S.muted }, props.model && shortModelName(props.model.model))),
				// 整句即入口：普通点击先打开站内说明弹窗；Ctrl/Cmd 点击仍保留直接打开 GitHub 的能力。
				h("a", {
					href: adapterIssueUrl(p.label, p.providerId, p.baseURL),
					target: "_blank",
					rel: "noopener noreferrer",
					onClick: function (event) {
						if (event && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) return;
						if (typeof props.onApplyAdapter === "function") {
							event.preventDefault();
							props.onApplyAdapter(p);
						}
					},
					"data-tip": t("entry.applyAdapterTip"),
				style: {
					display: "inline-flex", alignItems: "center", gap: "3px",
					fontSize: "11px", lineHeight: "16px", textDecoration: "none",
					color: "var(--dsw-alias-state-business-primary, #4176e6)",
				},
			},
				t("entry.applyAdapter"),
				h("svg", {
					width: 13, height: 13, viewBox: "0 0 24 24",
					fill: "none", stroke: "currentColor", strokeWidth: 2,
					strokeLinecap: "round", strokeLinejoin: "round",
					"aria-hidden": "true", style: { flex: "none" },
				},
					h("path", { d: "M13 5h6v6" }),
					h("path", { d: "M19 5 5 19" }))));
	}
		var titleRight = cardTitleRight(p, props.model);
		var checkinInfo = p.status === 1 ? checkinTagInfo(p.checkin) : null;
		return h("div", { style: S.section },
				h("div", { style: S.sectionTitle },
					h("span", { style: S.dot(statusDot(p)) }),
					h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px", minWidth: 0, flexShrink: 1 } },
						h("span", { style: { display: "inline-flex", alignItems: "center", gap: "4px", minWidth: 0 } },
							h("span", { style: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, p.label),
						planOf(p) ? h("span", { style: { display: "inline-flex", alignItems: "center", lineHeight: 1, color: "var(--dsw-alias-label-tertiary)", fontWeight: 400, flex: "none" } }, "· " + planOf(p)) : null,
							props.showCurrentMark && isCurrentUpstreamSnapshot(p, props.model)
								? h("span", { style: { display: "inline-flex", alignItems: "center", justifyContent: "center", lineHeight: 0, color: PALETTE.success, flex: "none" } },
									h("svg", {
										width: 12, height: 12, viewBox: "0 0 24 24",
										fill: "none", stroke: "currentColor", strokeWidth: 2,
										strokeLinecap: "round", strokeLinejoin: "round",
										"aria-hidden": "true", style: { display: "block", verticalAlign: "middle" },
									},
										h("circle", { cx: 12, cy: 12, r: 10 }),
										h("path", { d: "m16 9-5.5 5.5L8 12" })))
								: null),
						// 账号渠道：桌面端走官方原生充值页（platform-page）；
						// web 端没有该条目时回退成官网外链（链接优先用快照 links.topUpUrl）
						p.providerId === "deepseek-account"
							? h(AccountTopUpButton, {
								url: (p.links && p.links.topUpUrl) || providerUrl(p.billingProviderId || p.providerId, p.billingType),
							})
							: h(ProviderSiteLink, { url: providerUrl(p.billingProviderId || p.providerId, p.billingType), kind: p.billingType })),
					h("span", { style: { flex: 1, minWidth: 0 } }),
					checkinInfo ? h(CheckinTag, { checkin: p.checkin }) : titleRight ? h("span", {
						style: Object.assign({}, S.muted, {
							minWidth: 0, maxWidth: "48%", flexShrink: 0,
							overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
						}),
						"data-tip": titleRight,
					}, titleRight) : null),
				// 无订阅/未配置等状态标题栏已给文案，不再在正文重复；成功才出窗口/余额行
				p.status === 1 ? providerRows(p) : ((p.status === 2 || p.status === 4) && cred && props.onConfigureCredential
					? h("button", {
						type: "button",
						onClick: function () { props.onConfigureCredential(p); },
						style: {
							display: "inline-flex", alignItems: "center", gap: "3px",
							alignSelf: "flex-start",
							border: 0, background: "none", padding: 0,
							fontFamily: "inherit", fontSize: "11px", lineHeight: "16px",
							cursor: "pointer", color: "var(--dsw-alias-state-business-primary, #4176e6)",
						},
					}, p.status === 2
						? (regLabel(cred.actionLine) || providerErrText(p))
						: (providerErrText(p) + t("credential.reconfigureSuffix")),
						h("svg", {
							width: 13, height: 13, viewBox: "0 0 24 24",
							fill: "none", stroke: "currentColor", strokeWidth: 2,
							strokeLinecap: "round", strokeLinejoin: "round",
							"aria-hidden": "true", style: { flex: "none" },
						},
							h("path", { d: "M13 5h6v6" }),
							h("path", { d: "M19 5 5 19" })))
					: null));
		}


		/** 卡片标题右侧：只放模型名（仅当前上游卡显示）；无订阅直接在这栏显示错误短句。
		 *  套餐已挪到标题名后面（见 ProviderCard 标题内）。
		 */
	function cardTitleRight(p, model) {
			if (!p) return "";
			if (p.status === 7) return providerErrText(p);
			var modelText = "";
			if (model && model.model) {
				var raw = String(model.model);
				var slash = raw.indexOf("/");
				var up = slash > 0 ? raw.slice(0, slash) : "";
				// 多快照条目：只在当前上游卡片显示模型名
				var show = !p.upstream || (up && up.toLowerCase() === String(p.upstream).toLowerCase());
				if (show) modelText = shortModelName(raw);
			}
		return modelText;
	}

	/** 多快照卡片：当前模型是否属于该快照的上游（淡绿底高亮用）。 */
	function isCurrentUpstreamSnapshot(s, model) {
		if (!s || !s.upstream || !model || !model.model) return false;
		var raw = String(model.model);
		var slash = raw.indexOf("/");
		if (slash <= 0) return false;
		return raw.slice(0, slash).toLowerCase() === String(s.upstream).toLowerCase();
	}

		/** 指标瓦片：左标签、右数值；wide=true 通栏。 */
		function StatTile(props) {
			var style = props.wide ? Object.assign({}, S.statTile, { flex: "1 1 100%" }) : S.statTile;
			return h("div", { style: style },
				h("span", { style: S.statTileLabel }, props.label),
				h("span", { style: S.statTileValue(props.color) }, props.value));
		}

		/** 比率瓦片：通栏，数值带状态色，进度条内嵌瓦片底缘（方案 2）。只有绿/红两档，无黄色。 */
		function RateTile(props) {
			var state = props.pct >= 80 ? "ok" : "err";
			var style = Object.assign({}, S.statTile, {
				flex: "1 1 100%", flexDirection: "column", alignItems: "stretch",
				justifyContent: undefined, gap: "4px",
			});
			return h("div", { style: style },
				h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
					h("span", { style: S.statTileLabel }, props.label),
					h("span", { style: S.statTileValue(S.stateColor(state)) }, props.value)),
				h("div", { style: S.bar }, h("div", { style: S.barFill(props.pct, state) })));
		}

		/** 当前会话标识行（只读）：▸ 符号 + 当前会话标题 + 右侧"用量详情"按钮。
		 *  弹层只支持查看当前会话，已取消会话切换下拉；布局与原先保持一致。 */
		function CurrentSessionRow(props) {
			var title = props.title || props.sessionId || "";
			return h("div", { style: S.pickerRoot },
				h("div", { style: Object.assign({}, S.pickerTrigger, { cursor: "default" }) },
					h("span", { style: { flex: "none", color: "var(--dsw-alias-label-tertiary)" } }, "▸"),
					h("span", { style: S.pickerTitle }, t("entry.currentSession", { title: title }))),
				h("button", {
					type: "button", style: S.refreshBtn,
					"data-tip": t("entry.openUsage"),
					onClick: function () {
						if (props.onDetail && props.sessionId) props.onDetail({ id: props.sessionId, title: title });
					},
				}, t("entry.usageDetail")));
		}

		function UsageSection(props) {
			// 弹层只展示当前会话的累计用量：数据来自框架 tokenUsage 投影（props.usage，
			// 会话条目 kit 的 useProjection 读取，0.1.1 / 0.1.2 均可用）。已无会话切换。
			var usage = props.usage;
			var body = null;
			if (!usage) {
				body = h("div", { style: S.muted }, t("card.noSessionData"));
			} else {
				var input = usage.uncachedInputTokens;
				var output = usage.outputTokens;
				var cacheRead = usage.cacheReadTokens;
				var cacheWrite = usage.cacheWriteTokens;
				// 命中率 = 命中 ÷（命中 + 新增输入），分母为 0（还没跑过请求）时不显示。
				var hitDenom = cacheRead + input;
				var hitPct = hitDenom > 0 ? Math.round((cacheRead / hitDenom) * 10000) / 100 : null;
				// 总输入（未缓存 + 命中 + 创建），只用于"总消耗"瓦片
				var totalInput = input + cacheRead + cacheWrite;
				var defs = [
					// 输入 = 未缓存（新增）部分；总消耗 = 全四桶合计
					{ key: "in", label: t("tile.input"), value: fmtTokens(input) },
					{ key: "out", label: t("tile.output"), value: fmtTokens(output) },
					{ key: "hit", label: t("tile.cacheHit"), value: fmtTokens(cacheRead) },
				];
				// 缓存创建恒 0 不占位，出现非 0（如接 Anthropic）时自动补一块瓦片
				if (cacheWrite > 0) defs.push({ key: "cw", label: t("tile.cacheWrite"), value: fmtTokens(cacheWrite) });
				// 第四块：总消耗（总输入 + 输出），与其他三块同为 token 维度
				defs.push({ key: "total", label: t("tile.total"), value: fmtTokens(totalInput + output) });
				// 奇数块时最后一块通栏，网格不留半空位
				var tiles = defs.map(function (d, i) {
					return h(StatTile, {
						key: d.key, label: d.label, value: d.value,
						wide: i === defs.length - 1 && defs.length % 2 === 1,
					});
				});
				body = h("div", { style: S.statGrid },
					hitPct !== null
						? tiles.concat([h(RateTile, { key: "rate", label: t("tile.hitRate"), value: hitPct + "%", pct: hitPct })])
						: tiles);
			}
			// 标题行（当前会话）在卡片外；卡片只包统计瓦片
			return h("div", { style: { display: "flex", flexDirection: "column", gap: "4px" } },
				h(CurrentSessionRow, {
					sessionId: props.sessionId, title: props.title, onDetail: props.onDetail,
				}),
				h("div", { style: S.section }, body));
		}

function AllProviders(props) {
	var providers = props.providers || [];
	if (!providers.length) return h("div", { style: S.muted }, t("card.noProviderData"));
	// 多快照（Magpie / WorkBuddy2API 网关）：把带 snapshots 的 provider 展开成多行，
	// 每行标签加网关 Provider 名前缀，与直连的同名供应商区分。
	var rows = [];
	providers.forEach(function (p) {
		if (p && Array.isArray(p.snapshots) && p.snapshots.length > 1) {
			var baseLabel = providerLabel(p.providerId) || p.providerId || "";
			p.snapshots.forEach(function (s) {
				var snapLabel = s.displayLabel || s.label || "";
				var label = baseLabel && snapLabel.indexOf(baseLabel) !== 0
					? baseLabel + " · " + snapLabel : (snapLabel || baseLabel);
				rows.push(Object.assign({}, s, {
					label: label,
					_key: p.providerId + ":" + (s.displayLabel || s.label || ""),
				}));
			});
		} else if (p) {
			rows.push(p);
		}
	});
	return rows.map(function (p) {
		var cred = p && (p.status === 2 || p.status === 4) ? providerCredential(p) : null;
		// 已配置但未适配（status 3）：占位提示（文案与正常行的 value 同列右侧对齐）
		if (p.status === 3) {
		return h("div", { key: p._key || p.providerId, style: S.providerRow },
				h("span", { style: S.dot("idle") }),
				h("span", { style: S.rowLabel }, p.label),
				h("span", { style: Object.assign({}, S.rowValue, S.muted) }, t("entry.unsupported")));
		}
				// 一行概览：quota 型按窗口列**剩余**%。规则与改造前一致：
				//   7d（weekly）见底 → 不再显示 5h，只显示 7d；
				//   30d/month（monthly）**始终追加**（即使 7d 见底）；
				//   只有 5h + month 的体系（Kimi 新套餐）→ 5h + month 都显示。
				var summary = null;
				if (p.status === 1) {
					if (p.billingType === "quota") {
						var windows = (p.quota && p.quota.timeWindows) || [];
						var shortW = null;
						var weeklyW = null;
						var monthlyW = null;
						for (var i = 0; i < windows.length; i++) {
							var w = windows[i];
							if (!w || typeof w.usedPct !== "number") continue;
							// 编程专项额度不进「全部提供方」概览行（与徽标一致，只在弹层明细看）
							if (w.scope === "code") continue;
							if (w.period === "7d") weeklyW = w;
							else if (w.period === "30d" || w.period === "month") monthlyW = w;
							else if (!shortW) shortW = w;
						}
						var labOf = function (win) {
							return (PERIOD_LABEL[win.period] || [win.period, win.period])[1];
						};
						var remainOf = function (win) { return 100 - win.usedPct; };
						var fmtRemain = function (win) { return fmtQuotaPct(remainOf(win), win); };
						var selected = [];
						if (weeklyW && remainOf(weeklyW) <= 0) {
							// 周额度见底：只显示周 0%（告急优先，不显示滚动窗口）
							selected.push(weeklyW);
						} else {
							if (shortW) selected.push(shortW);
							if (weeklyW) selected.push(weeklyW);
						}
						// 月窗口永远追加（opencode 30d / Kimi 新套餐 month）
						if (monthlyW) selected.push(monthlyW);
						var amountCount = 0;
						for (var ai = 0; ai < selected.length; ai += 1) {
							if (hasQuotaAmount(selected[ai])) amountCount += 1;
						}
						// 绝对值额度（如 Credits）直接显示剩余量；只有一个时间窗时不再重复周期名。
						var parts = selected.map(function (win) {
							var amount = quotaAmountText(win);
							if (amount) return (amountCount > 1 ? labOf(win) + " " : "") + amount;
							return labOf(win) + " " + fmtRemain(win) + "%";
						});
						if (parts.length) summary = parts.join(" · ");
					} else if (p.billingType === "balance") {
						var b = p.balance || {};
						summary = fmtMoneyWithCurrency(b.amount, b.currency);
					}
				}
		var valueNode;
		if (p.status === 1) {
			valueNode = summary || "—";
		} else if ((p.status === 2 || p.status === 4) && cred && props.onConfigureCredential) {
			valueNode = h("span", { style: { display: "inline-flex", alignItems: "center", gap: "8px" } },
				h("span", null, providerErrText(p)),
				h("button", {
					type: "button",
					onClick: function () { props.onConfigureCredential(p); },
					style: {
						border: 0, background: "transparent", padding: 0,
						fontFamily: "inherit", fontSize: "11px", lineHeight: "16px",
						cursor: "pointer", color: PALETTE.primary,
					},
				}, regLabel(p.status === 2 ? cred.actionText : cred.reauthActionText) || t("credential.configure")));
		} else {
			valueNode = providerErrText(p);
		}
		return h("div", { key: p._key || p.providerId, style: S.providerRow },
			h("span", { style: S.dot(statusDot(p)) }),
			h("span", { style: S.rowLabel }, p.label),
			h("span", { style: p.status === 1 ? S.rowValue : Object.assign({}, S.rowValue, p.status === 2 ? S.muted : S.error) }, valueNode));
			});
		}

		/* ---------------------------- 主组件 ---------------------------- */

		/**
		 * 解析“当前会话所用模型”：{ provider, model } 或 null（回调式）。
		 * 取值以新版（0.1.2+）优先，不支持时再回退旧版：
		 *  - 0.1.2+：remote.session.control() 流首帧 baseline 里
		 *      projections[sessionId].values.modelSelection.next（投影视图 = pending ?? lastUsed，
		 *      与官方 model-selection UI 同口径）；该会话尚无选择时退回
		 *      remote.session.modelCatalog().default（部署默认模型）。
		 *  - 新版不可用/无结果（未升级 ≤0.1.1）：ctx.connection.api.sessions.models({sessionId})
		 *      → result.value.current。
		 * 新版失败（异常/流结束/无选择且 default 不可得）时**立即**回退旧版，不做长等待；
		 * 两代都没有结果时回传 null，由调用方走“未识别”兜底文案。
		 */
		function resolveCurrentModel(sessionId, cb) {
			var called = false;
			var done = function (v) {
				if (called) return;
				called = true;
				try { cb(v); } catch (_e) { /* 忽略 */ }
			};

			// 旧版查询（≤0.1.1）：仅作新版不可用时的回退；0.1.2 下不存在则直接空。
			var legacyApi = apiRef.current;
			var legacy = function () {
				if (!legacyApi || !legacyApi.sessions || typeof legacyApi.sessions.models !== "function") { done(null); return; }
				legacyApi.sessions.models({ sessionId: sessionId }).then(function (res) {
					var r = res && res.result;
					done(r && r.ok && r.value && r.value.current ? r.value.current : null);
				}).catch(function () { done(null); });
			};

			// 新版（0.1.2+）优先：
			//  主路：sessions.binding(sessionId).session.projections.faceOf("modelSelection").getSnapshot().next
			//    （官方 model-selection 同口径；sessions 是普通客户端服务，取模型不依赖 remote 命名空间挂载）
			//  兜底：remote.session.modelCatalog().default（部署默认模型；remote.session 见 apply 处双路获取）
			var adopted = null;
			try {
				var ss = sessionsRef.current;
				if (ss && typeof ss.binding === "function") {
					var binding = ss.binding(sessionId);
					var proj = binding && binding.session && binding.session.projections;
					var ms = proj && typeof proj.faceOf === "function" ? proj.faceOf("modelSelection").getSnapshot() : null;
					if (ms && ms.next && ms.next.provider && ms.next.model) adopted = ms.next;
				}
			} catch (_e) { /* 忽略 */ }
			if (adopted) { done(adopted); return; }

			// 兜底：remote.session.modelCatalog().default
			var rs = remoteSessionRef.current;
			if (rs && typeof rs.modelCatalog === "function") {
				Promise.resolve().then(function () { return rs.modelCatalog(); }).then(function (res) {
					var def = res && res.ok && res.value && res.value.default;
					if (def && def.provider && def.model) done(def); else legacy();
				}).catch(function () { legacy(); });
				return;
			}
			legacy();
		}

		/* ---------------------- 版本检查（设置页与徽标共用同一次请求） ---------------------- */

		/** 最近一次 /token-monitor/version 的结果。设置页的"检查更新"和徽标的"新版本"提示
		 *  读同一份数据：谁先拉到谁写缓存，另一方订阅后立即拿到，不重复请求。
		 *  at 用于节流（默认 60 秒内复用）；失败不回写空值，保留上一次结果。 */
		var versionShared = { at: 0, info: null, inFlight: null, listeners: [] };

		function emitVersionShared() {
			var info = versionShared.info;
			for (var i = 0; i < versionShared.listeners.length; i += 1) {
				try { versionShared.listeners[i](info); } catch (_ignored) { /* 单个订阅者异常不影响其它 */ }
			}
		}

		/** 拉版本信息。force=true 跳过节流；并发调用合并为一次请求。 */
		function fetchVersionShared(force) {
			if (!force && versionShared.info && Date.now() - versionShared.at < 60000) {
				return Promise.resolve(versionShared.info);
			}
			if (versionShared.inFlight) return versionShared.inFlight;
			versionShared.inFlight = fetch("/token-monitor/version", { headers: { accept: "application/json" } })
				.then(function (r) { return r.ok ? r.json() : null; })
				.then(function (d) {
					versionShared.inFlight = null;
					if (d && d.ok) {
						versionShared.info = d;
						versionShared.at = Date.now();
						emitVersionShared();
					}
					return versionShared.info;
				})
				.catch(function () {
					versionShared.inFlight = null;
					return versionShared.info;
				});
			return versionShared.inFlight;
		}

		/** 订阅共享版本：返回最新一次结果（可能为 null=还没拉到）。
		 *  forceOnMount=true 时挂载即强制刷新（设置页用；徽标走节流，避免每次渲染都打接口）。 */
		function useVersionShared(forceOnMount) {
			var _v = React.useState(versionShared.info);
			var info = _v[0], setInfo = _v[1];
			React.useEffect(function () {
				var listener = function (v) { setInfo(v || null); };
				versionShared.listeners.push(listener);
				fetchVersionShared(!!forceOnMount).then(function (v) { if (v) setInfo(v); });
				return function () {
					var idx = versionShared.listeners.indexOf(listener);
					if (idx >= 0) versionShared.listeners.splice(idx, 1);
				};
			}, []);
			return info;
		}

function TokenMonitorEntry(props) {
	var sessionId = props.sessionId;
	// 设备判定：0.3 起 props 上有官方 `useMobile()`（dsh-client-ui-responsive 注入），
	// 优先用它；0.2.2 没有该 prop 时回退到模块级 UA 结论（与 DeviceGate 同一口径）。
	var propMobile = (typeof props.useMobile === "function") ? !!props.useMobile() : null;
	var isMobileDevice = propMobile === null ? IS_MOBILE_UA : propMobile;
	var useProjection = props.useProjection;
			var usage = useProjection ? useProjection("tokenUsage") : undefined;
			// 当前会话标题（只读展示）：信息取自会话投影，取值优先级以新版（0.1.2
			// 会话条目 kit 的 useProjection → title 投影）为准；新版不可用（未升级 /
			// 无该投影）时再按旧版查询（0.1.1 useSessions 会话列表标题），最后回退会话 id。
			var titleProj = useProjection ? useProjection("title") : undefined;
	var sessionOptions = props.useSessions
	? props.useSessions(function (s) {
		return s.ids.map(function (id) { return { id: id, title: (s.byId[id] && s.byId[id].displayTitle) || id }; });
	})
	: [];
	// 当前模型路由只用于徽标/弹层的供应商匹配：三条 Magpie 路由均归一为 magpie
	// （send provider=... 时也走同一个规范 id，见 canonicalProvider）。
			var sessionTitle = (typeof titleProj === "string" && titleProj) ? titleProj : (sessionId || "");
			if (sessionId && (!sessionTitle || sessionTitle === sessionId)) {
				for (var ti = 0; ti < sessionOptions.length; ti++) {
					if (sessionOptions[ti].id === sessionId) { sessionTitle = sessionOptions[ti].title; break; }
				}
			}

			var _a = React.useState(null), overview = _a[0], setOverview = _a[1];
			var _b = React.useState(null), fetchError = _b[0], setFetchError = _b[1];
			var _c = React.useState(null), current = _c[0], setCurrent = _c[1];
			var _d = React.useState(false), openState = _d[0], setOpen = _d[1];
			var open = openState;
			var _e = React.useState(false), showAll = _e[0], setShowAll = _e[1];
			// 当前提供方快速数据（/overview/current 单家抓取）：徽标优先用它，不等全量
			var _cd = React.useState(null), currentData = _cd[0], setCurrentData = _cd[1];
			var _g = React.useState(false), hovered = _g[0], setHovered = _g[1];
			var _h = React.useState(false), refreshing = _h[0], setRefreshing = _h[1];
			var _i = React.useState(function () { return Date.now(); }), now = _i[0], setNow = _i[1];
			var _j = React.useState(null), syncPending = _j[0], setSyncPending = _j[1];
			var _k = React.useState(false), syncing = _k[0], setSyncing = _k[1];
			var _l = React.useState(null), syncDone = _l[0], setSyncDone = _l[1];
			var _m = React.useState(null), syncAutoErr = _m[0], setSyncAutoErr = _m[1]; // 5 分钟自动同步失败（仅失败显示）
			var _cred = React.useState(null), credentialDialog = _cred[0], setCredentialDialog = _cred[1];
			var _ad = React.useState(null), adapterDialog = _ad[0], setAdapterDialog = _ad[1];
			var _ckb = React.useState(false), checkinBusy = _ckb[0], setCheckinBusy = _ckb[1];
			var _ckr = React.useState(null), checkinResult = _ckr[0], setCheckinResult = _ckr[1];
			var checkinResultTimerRef = React.useRef(null);
			// 同步成功摘要的自动关闭定时器（组件卸载时清理，防卸载后 setState）
			var syncTimerRef = React.useRef(null);
			var rootRef = React.useRef(null);

			// 签到结果 5 秒后自动消失；新的结果会重新计时。
			var showCheckinResult = React.useCallback(function (result) {
				if (checkinResultTimerRef.current) {
					clearTimeout(checkinResultTimerRef.current);
					checkinResultTimerRef.current = null;
				}
				setCheckinResult(result ? Object.assign({}, result, { expiresAt: Date.now() + 5000 }) : null);
				if (result) {
					checkinResultTimerRef.current = setTimeout(function () {
						checkinResultTimerRef.current = null;
						setCheckinResult(null);
					}, 5000);
				}
			}, []);

			// 打开某提供方的凭证配置弹窗（由 ProviderCard / 全部提供方里的入口触发）
			var openCredentialDialog = React.useCallback(function (provider) {
				if (!provider) return;
				var cred = providerCredential(provider);
				if (!cred) return;
				var pid = canonicalProvider(provider.billingProviderId || provider.providerId);
				setCredentialDialog({
					providerId: pid,
					providerLabel: provider.label || pid,
					schema: cred,
				});
			}, []);
			// 点击“申请适配”：先打开站内说明，再由用户选择继续到 GitHub 或查看贡献指南。
			var openAdapterDialog = React.useCallback(function (provider) {
				if (!provider) return;
				setAdapterDialog({
					label: provider.label || "",
					providerId: provider.providerId || "",
					baseURL: provider.baseURL || "",
				});
			}, []);

			// CC-switch 未同步探测（DESIGN §11.3）：弹层打开时拉一次；同步完成后再拉。
			var refreshPending = React.useCallback(function () {
				fetch("/token-monitor/sync/pending", { headers: { accept: "application/json" } })
					.then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
					.then(function (d) {
						setSyncPending(d && d.ok ? (d.pending || []) : null);
						// 5 分钟自动同步失败时给失败条；成功/未失败为 null
						setSyncAutoErr(d && d.ok && d.auto ? { error: d.auto.error, at: d.auto.at } : null);
					})
					.catch(function () { setSyncPending(null); });
			}, []);

			// CC-switch 历史导入（用量数据存储设计.md §6）：幂等，重复点击无副作用。
			// 完成后显示结果摘要，3 秒后淡出并重新探测 pending。
			var runSync = React.useCallback(function () {
				setSyncing(true);
				setSyncDone(null);
				if (syncTimerRef.current) { clearTimeout(syncTimerRef.current); syncTimerRef.current = null; }
				fetch("/token-monitor/import/cc-switch", {
					method: "POST", headers: { accept: "application/json" },
				}).then(function (r) { return r.json(); })
					.then(function (d) {
						if (!d || !d.ok) {
							setSyncDone({ error: (d && d.error) || t("src.importFailed") });
						} else {
							setSyncAutoErr(null); // 手动同步成功：最近自动失败随之清除
							// 结果摘要带过期时间：右侧显示 N 秒倒计时后自动关闭并重新探测（§11.3）
							setSyncDone({
								imported: d.imported, skippedUnknownApp: d.skippedUnknownApp || 0,
								expiresAt: Date.now() + 3000,
							});
							// 通知已挂载的用量页全局刷新（与用量页"导入"成功后的效果一致：
							// 静默全量重载含历史图 + 请求记录独立重拉）
							window.dispatchEvent(new CustomEvent("token-monitor:usage-refresh"));
							syncTimerRef.current = setTimeout(function () {
								syncTimerRef.current = null;
								setSyncDone(null);
								refreshPending();
							}, 3000);
						}
					})
					.catch(function (e) { setSyncDone({ error: String((e && e.message) || e) }); })
					.then(function () { setSyncing(false); });
			}, [refreshPending]);

			// 弹层打开时探测一次未同步数据（§11.3）
			React.useEffect(function () {
				if (open) refreshPending();
			}, [open, refreshPending]);

			// 组件卸载清理：同步摘要自动关闭定时器
			React.useEffect(function () {
				return function () {
					if (syncTimerRef.current) { clearTimeout(syncTimerRef.current); syncTimerRef.current = null; }
					if (checkinResultTimerRef.current) { clearTimeout(checkinResultTimerRef.current); checkinResultTimerRef.current = null; }
				};
			}, []);

			// 全量刷新（所有提供方）：耗时由最慢的一家决定（Command Code 冷连接 + 重试实测 20~45s），
			// 所以它默认在后台静默跑——列表与共享缓存落地时自动更新，不占刷新按钮的转圈。
			// silent=true 不转圈；force=true 带 force=1 绕服务端 60s 缓存（缺省 = 非 silent 时绕）
			var refresh = React.useCallback(function (silent, force) {
				var useForce = force === undefined ? !silent : !!force;
				if (!silent) setRefreshing(true);
				fetch(useForce ? OVERVIEW_URL + "?force=1" : OVERVIEW_URL, { headers: { accept: "application/json" } })
					.then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
					.then(function (d) {
						setOverview(d);
						overviewCache = d; // 共享缓存：设置页/用量页复用，避免各自再拉导致的闪帧
						setFetchError(null);
					})
					.catch(function (e) { setFetchError(String((e && e.message) || e)); })
					.then(function () { if (!silent) setRefreshing(false); });
			}, []);

			// 快速通道拿到单家数据后回写全量状态与共享缓存：让「全部提供方」列表里的当前块
			// 与徽标用同一个新值（否则列表要等全量刷新回来才变，看着像"没刷新"）
var patchOverviewProvider = React.useCallback(function (provider) {
	if (!provider || !provider.providerId) return;
	function patch(o) {
		if (!o || !Array.isArray(o.providers)) return o;
		var hit = false;
		var list = o.providers.map(function (p) {
			if (p && p.providerId === provider.providerId) {
				hit = true;
				// 多快照（同 providerId 的不同 displayLabel，如 Magpie 的订阅/余额）：
				// 只替换其中对应 displayLabel 的一条，其余保留。
				if (p.snapshots && provider.snapshots) {
					var next = p.snapshots.map(function (s) {
						if (s && s.displayLabel === provider.displayLabel) return provider;
						return s;
					});
					if (!next.some(function (s) { return s && s.displayLabel === provider.displayLabel; })) next.push(provider);
					return Object.assign({}, p, { snapshots: next });
				}
				return provider;
			}
			return p;
		});
		return hit ? Object.assign({}, o, { providers: list }) : o;
	}
				overviewCache = patch(overviewCache);
				setOverview(function (o) { return patch(o); });
			}, []);

			// 当前提供方快速刷新：只抓当前会话所用提供方（徽标优先，不等全量）。
			// 返回 { provider, pluginSettings, usdCnyRate }；provider 为单个 payload。
			// force=true：带 force=1 绕过服务端 60s 缓存（手动刷新链路用）
			var refreshCurrent = React.useCallback(function (pid, silent, force) {
				if (!pid) return;
				if (!silent) setRefreshing(true);
				fetch("/token-monitor/overview/current?provider=" + encodeURIComponent(pid) + (force ? "&force=1" : ""), { headers: { accept: "application/json" } })
					.then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
					.then(function (d) {
						if (d && d.ok) {
							setCurrentData(d);
							patchOverviewProvider(d.provider);
							setFetchError(null);
						}
					})
					.catch(function (e) { setFetchError(String((e && e.message) || e)); })
					.then(function () { if (!silent) setRefreshing(false); });
			}, [patchOverviewProvider]);

			// 逐家并发刷新「全部提供方」：宿主内部虽是 Promise.all 并行，但"一次全量"必须等
			// 最慢一家（Command Code 冷连接+重试可达 45s）才返回；这里改成每家各发一个请求，
			// 谁先回来先回写谁——快家秒更、慢家慢慢补，列表不再被一家拖住（增量而非阻塞）。
			// 名单取自共享缓存（与 overview 状态同步维护）；名单未知时退化成一次全量。
			var refreshAllProviders = React.useCallback(function (force) {
				var list = (overviewCache && overviewCache.providers) || [];
				if (!list.length) { refresh(true, force); return; }
				list.forEach(function (p) {
					if (!p || !p.providerId) return;
					fetch("/token-monitor/overview/current?provider=" + encodeURIComponent(p.providerId) + (force ? "&force=1" : ""), { headers: { accept: "application/json" } })
						.then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
						.then(function (d) { if (d && d.ok && d.provider) patchOverviewProvider(d.provider); })
						.catch(function () { /* 单家失败不影响其余家，下轮轮询自愈 */ });
				});
			}, [refresh, patchOverviewProvider]);

			// 一键签到返回已确认的账号状态后，先乐观更新本地快照，不等余额/用量刷新完成。
			var applyCheckinUpdates = React.useCallback(function (results) {
				var updates = {};
				var changed = false;
				if (Array.isArray(results)) {
					for (var i = 0; i < results.length; i++) {
						var result = results[i];
						if (!result || !result.displayLabel) continue;
						if (result.status !== "checked" && result.status !== "device_checked") continue;
						updates[result.displayLabel] = { status: result.status, checked: true };
						changed = true;
					}
				}
				if (!changed) return;
				var patch = function (provider) {
					if (!provider || provider.providerId !== "workbuddy2api") return provider;
					var hit = false;
					if (Array.isArray(provider.snapshots)) {
						var next = provider.snapshots.map(function (snapshot) {
							var update = snapshot && updates[snapshot.displayLabel];
							if (!update) return snapshot;
							hit = true;
							return Object.assign({}, snapshot, {
								checkin: Object.assign({}, snapshot.checkin, update),
							});
						});
						return hit ? Object.assign({}, provider, { snapshots: next }) : provider;
					}
					var update = updates[provider.displayLabel];
					if (!update) return provider;
					return Object.assign({}, provider, {
						checkin: Object.assign({}, provider.checkin, update),
					});
				};
				if (overviewCache) {
					overviewCache = Object.assign({}, overviewCache, {
						providers: (overviewCache.providers || []).map(patch),
					});
				}
				setOverview(function (currentOverview) {
					return currentOverview ? Object.assign({}, currentOverview, {
						providers: (currentOverview.providers || []).map(patch),
					}) : currentOverview;
				});
				setCurrentData(function (data) {
					return data && data.provider ? Object.assign({}, data, { provider: patch(data.provider) }) : data;
				});
			}, []);

			// WorkBuddy2API 一键签到：调用本地插件的只写路由，由插件转给 WorkBuddy2API 管理接口。
			var runWorkBuddyCheckin = React.useCallback(function () {
				if (checkinBusy) return;
				setCheckinBusy(true);
				showCheckinResult(null);
				fetch("/token-monitor/workbuddy2api/checkin", {
					method: "POST", headers: { accept: "application/json" },
				})
					.then(function (r) {
						return r.json().catch(function () { return {}; }).then(function (d) {
							return { httpOk: r.ok, d: d || {} };
						});
					})
					.then(function (res) {
						var d = res.d;
						if (!res.httpOk) {
							showCheckinResult({ ok: false, text: d.error || t("checkin.requestFailed") });
							return;
						}
						var c = d.counts || {};
						if (d.error && !c.checked && !c.skipped && !c.failed && !c.pending) {
							showCheckinResult({ ok: false, text: d.error });
							return;
						}
						if (!c.checked && !c.failed && !c.pending && c.skipped) {
							var skipped = Array.isArray(d.results) ? d.results : [];
							applyCheckinUpdates(d.results);
							showCheckinResult({ ok: true, text: checkinSkippedSummary(skipped.filter(function (r) {
								return r && r.action === "skipped";
							})) });
							refreshCurrent("workbuddy2api", true, true);
							refreshAllProviders(true);
							return;
						}
						var parts = [];
						if (c.checked) parts.push(t("checkin.doneCount", { n: c.checked }));
						if (c.failed) parts.push(t("checkin.failCount", { n: c.failed }));
						if (c.pending) parts.push(t("checkin.pendingCount", { n: c.pending }));
						applyCheckinUpdates(d.results);
						showCheckinResult({ ok: d.ok !== false, text: parts.join(" · ") || t("checkin.statusUnknown") });
						refreshCurrent("workbuddy2api", true, true);
						refreshAllProviders(true);
					})
					.catch(function (e) {
						showCheckinResult({ ok: false, text: t("checkin.requestFailed") + "：" + String((e && e.message) || e) });
					})
					.then(function () { setCheckinBusy(false); });
			}, [checkinBusy, refreshCurrent, refreshAllProviders, showCheckinResult, applyCheckinUpdates]);

			var handleCredentialSaved = React.useCallback(function (pid) {
				setCredentialDialog(null);
				if (pid) refreshCurrent(canonicalProvider(pid), true, true);
				refreshAllProviders(true);
			}, [refreshCurrent, refreshAllProviders]);

			// 手动刷新：转圈只跟快速通道（当前提供方，通常 0~1s 就有反馈），全量名单逐家并发
			// 在后台跑，谁先回来先更谁——不再让"点刷新"等最慢的一家（CC 可达 45s）。
			var refreshManual = React.useCallback(function () {
				var pid = currentPidRef.current;
				var list = (overviewCache && overviewCache.providers) || [];
				if (!list.length) { refresh(false, true); return; } // 名单未知：一次全量（转圈）
				if (pid) refreshCurrent(pid, false, true);          // 转圈 + 绕缓存：先更徽标与当前块
				refreshAllProviders(true);                          // 逐家并发（静默 + 绕缓存）
			}, [refresh, refreshCurrent, refreshAllProviders]);

			// 轮询周期跟随插件设置（overview/current 的 pluginSettings.pollMs，单位秒，默认 60）；配置变化时重建定时器。
			// pollMs 存的是秒，setInterval 需要毫秒，这里单独 ×1000。
			var pollMsSec = (overview && overview.pluginSettings && overview.pluginSettings.pollMs)
				|| (currentData && currentData.pluginSettings && currentData.pluginSettings.pollMs)
				|| POLL_MS;
			var pollMs = pollMsSec * 1000;
			var currentPidRef = React.useRef(null);
			// 记录当前 provider pid（current 变化时更新）
			React.useEffect(function () {
				// 存原始路由名，用的时候再按登记表归一（登记表可能晚于首帧到达）
				currentPidRef.current = current ? current.provider : null;
			}, [current]);
			// 轮询：快速通道更徽标与当前块；其余家逐家并发静默跟更（不转圈、不互相拖）
			React.useEffect(function () {
				var pid = currentPidRef.current ? canonicalProvider(currentPidRef.current) : null;
				if (pid) { refreshCurrent(pid, false); refreshAllProviders(false); } else { refresh(false); }
				var timer = setInterval(function () {
					var raw = currentPidRef.current;
					if (raw) refreshCurrent(canonicalProvider(raw), true);
					refreshAllProviders(false);
					refresh(true); // 结构同步（非强制，服务端 60s 缓存兜底；同家抓取被单飞合并）
				}, pollMs);
				return function () { clearInterval(timer); };
			}, [refresh, refreshCurrent, refreshAllProviders, pollMs]);
			// 当前 provider 变化（切换会话/模型）：立即刷新徽标
			React.useEffect(function () {
				if (current && current.provider) {
					refreshCurrent(canonicalProvider(current.provider), true);
				}
			}, [current, refreshCurrent]);
			// 映射登记表晚到：重取一次，让徽标/卡片从"原始 id"切到展示名
			React.useEffect(function () {
				function onRegistryReady() {
					var raw = currentPidRef.current;
					if (raw) refreshCurrent(canonicalProvider(raw), true);
					refreshAllProviders(false);
				}
				window.addEventListener("token-monitor:registry-ready", onRegistryReady);
				return function () { window.removeEventListener("token-monitor:registry-ready", onRegistryReady); };
			}, [refreshCurrent, refreshAllProviders]);
			// 弹层打开：先用共享缓存立即渲染（列表 + 当前块，零等待），同时立刻发起真刷新——
			// 当前提供方走快速通道（0~1s），其余家逐家并发（谁先回来先更谁），全程静默不转圈
			React.useEffect(function () {
				if (!open) return;
				if (overviewCache) setOverview(overviewCache);
				var pid = currentPidRef.current;
				if (pid) refreshCurrent(pid, true, true);
				refreshAllProviders(true);
				// 结构同步：全量请求（非强制，走服务端 60s 缓存，通常秒回）负责发现新增/移除的
				// 提供方路由；它对同一家的抓取会被宿主单飞合并，不会与上面的逐家并发重复抓
				refresh(true);
			}, [open, refresh, refreshCurrent, refreshAllProviders]);

			React.useEffect(function () {
				if (!open) {
					if (checkinResultTimerRef.current) {
						clearTimeout(checkinResultTimerRef.current);
						checkinResultTimerRef.current = null;
					}
					setCheckinResult(null);
				}
			}, [open]);

			// 设置保存广播：立即刷新当前（拿新 pollMs，无需等下一轮询），其余家并发跟更一次
			React.useEffect(function () {
				function onSaved() {
					var pid = currentPidRef.current;
					if (pid) refreshCurrent(pid, true);
					refreshAllProviders(false);
				}
				window.addEventListener("token-monitor:settings-saved", onSaved);
				return function () { window.removeEventListener("token-monitor:settings-saved", onSaved); };
			}, [refresh, refreshCurrent, refreshAllProviders]);

			// 徽标秒级倒计时的走时心跳；有 resetAt 时才有可见效果，开销可忽略。
			React.useEffect(function () {
				var timer = setInterval(function () { setNow(Date.now()); }, 1000);
				return function () { clearInterval(timer); };
			}, []);

			// 当前会话的模型选择；弹层每次打开时重读一次。
			// 0.1.2 起 api.sessions.models 已移除，改走 remote.session（control 流投影/modelCatalog）。
			React.useEffect(function () {
				if (!sessionId) return undefined;
				var disposed = false;
				resolveCurrentModel(sessionId, function (model) {
					if (!disposed) setCurrent(model);
				});
				return function () { disposed = true; };
			}, [sessionId, open]);

			// 点击外部 / Esc 关闭弹层。
			React.useEffect(function () {
				if (!open) return undefined;
				var onPointerDown = function (event) {
					if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) setOpen(false);
				};
				var onKeyDown = function (event) {
					if (event.key === "Escape") { event.preventDefault(); setOpen(false); }
				};
				document.addEventListener("pointerdown", onPointerDown);
				document.addEventListener("keydown", onKeyDown);
				return function () {
					document.removeEventListener("pointerdown", onPointerDown);
					document.removeEventListener("keydown", onKeyDown);
				};
			}, [open]);

			var providers = (overview && overview.providers) || [];
			// 当前提供方：优先用快速通道（/overview/current 单家实时），未就绪时退回全量列表里找
			var currentPid = current ? canonicalProvider(current.provider) : null;
			var currentProvider = current
				? ((currentData && currentData.provider && currentData.provider.providerId === currentPid) ? currentData.provider
					: (providers.find(function (p) { return p.providerId === currentPid; }) || null))
				: null;
			var currentSnapshots = currentProvider && Array.isArray(currentProvider.snapshots) && currentProvider.snapshots.length
				? currentProvider.snapshots
				: (currentProvider ? [currentProvider] : []);
			var workbuddyUncheckedCount = 0;
			if (currentProvider && currentProvider.providerId === "workbuddy2api") {
				for (var ci = 0; ci < currentSnapshots.length; ci++) {
					if (currentSnapshots[ci] && isUncheckedCheckin(currentSnapshots[ci].checkin)) workbuddyUncheckedCount += 1;
				}
			}
			var showWorkbuddyCheckinEntry = workbuddyUncheckedCount > 0;
			// 底部"更新于"取两条通道里较新的一次：快速通道更新后时间戳立刻跟上，
			// 不必等后台全量（最慢一家可达 45s）跑完才跳（否则"点了刷新但时间没变"）
			var lastFetchedAt = Math.max(
				(overview && overview.fetchedAt) || 0,
				(currentData && currentData.fetchedAt) || 0
			) || null;

			// 倒计时归零时静默刷新一次（拿新窗口的 resetAt）。
			// 标志位防连发；拿到未来时刻的 resetAt 后自动复位。
			var zeroFiredRef = React.useRef(false);
			React.useEffect(function () {
				// 取当前显示窗口的重置时刻（与 quotaText 同源：短周期优先，否则长周期）
				var resetAt = null;
				if (currentProvider && currentProvider.status === 1 && currentProvider.billingType === "quota") {
					var wins = (currentProvider.quota && currentProvider.quota.timeWindows) || [];
					for (var i = 0; i < wins.length; i++) {
						var w = wins[i];
						if (!w || typeof w.usedPct !== "number") continue;
						var isLong = !!LONG_PERIODS[w.period];
						if (!isLong && w.resetAt) { resetAt = w.resetAt; break; }
						if (isLong && !resetAt && w.resetAt) resetAt = w.resetAt;
					}
				}
				if (!resetAt || resetAt - now > 0) { zeroFiredRef.current = false; return; }
				if (!zeroFiredRef.current) {
					zeroFiredRef.current = true;
					// 先更当前提供方（拿新窗口的 resetAt），其余家逐家并发静默跟随
					var zpid = currentPidRef.current;
					if (zpid) refreshCurrent(zpid, true, true);
					refreshAllProviders(true);
				}
			}, [now, currentProvider, refresh, refreshCurrent, refreshAllProviders]);

			// label       = 桌面文案（只显示余量本身；模型名不再上徽标——
			//   底部对话区已有模型选择器，重复显示是冗余信息）
			// labelShort  = 窄屏文案（同样只留余量，且不带倒计时；fallback 链与桌面一致）
			// 两者同时渲染，由 scoped CSS 的媒体查询切换显隐——不需要 JS 监听窗口宽度。
var label;
var labelShort;
// 文字状态色（原状态圆点已移除）：只有"告急红"一档落到文字上，
// 正常/无数据用默认字色，未配置/未适配用灰；规则见 badgeTextState。
var textState = "muted";
// 多条快照（Magpie 这类统一网关）：按当前模型上游过滤，取第一条作为徽标数据
function pickCurrentSnapshot(provider, model) {
	if (!provider) return null;
	if (provider.snapshots && Array.isArray(provider.snapshots) && provider.snapshots.length) {
		// 网关上同一 Provider 的多个余额账号：徽标显示所有账号的合计（仅全部账号都成功且币种一致时）。
		if (provider.badgeMode === "sum") {
			var list = provider.snapshots;
			var first = list[0];
			var currency = first && first.billingType === "balance" && first.balance && first.balance.currency;
			var allValid = !!currency && list.every(function (s) {
				return s && s.status === 1 && s.billingType === "balance"
					&& s.balance && s.balance.currency === currency
					&& typeof s.balance.amount === "number" && isFinite(s.balance.amount);
			});
			if (allValid) {
				var total = 0;
				for (var bi = 0; bi < list.length; bi++) total += list[bi].balance.amount;
				return Object.assign({}, first, { balance: { amount: total, currency: currency } });
			}
			return first;
		}
		var upstream = null;
		if (model && typeof model.model === "string" && model.model.indexOf("/") > 0) {
			upstream = model.model.slice(0, model.model.indexOf("/"));
		}
	if (upstream) {
		var hit = provider.snapshots.find(function (s) {
			return s && typeof s.upstream === "string"
				&& s.upstream.toLowerCase() === upstream.toLowerCase();
		});
			if (hit) return hit;
		}
		return provider.snapshots[0];
	}
	return provider;
}
if (fetchError && !overview) {
				label = t("entry.quotaMonitor");
				labelShort = label;
				textState = "err";
	} else if (currentProvider) {
		var badgeProvider = pickCurrentSnapshot(currentProvider, current);
		var quotaValue = badgeProvider.status === 1
			? (quotaText(badgeProvider, now) || balanceText(badgeProvider) || "—")
			: providerErrText(badgeProvider);
		// 桌面保留倒计时（空间足够），窄屏不带倒计时（避免超宽）
		label = quotaValue;
		labelShort = badgeProvider.status === 1
			? (quotaText(badgeProvider, now, true) || balanceText(badgeProvider) || "—")
			: quotaValue;
		textState = badgeTextState(badgeProvider);
			} else if (current) {
				// 提供方数据尚未到达（模型已知）：不显示模型名，与徽标常态文案一致
				label = t("entry.quotaMonitor");
				labelShort = label;
			} else {
				label = t("entry.quotaMonitor");
				labelShort = label;
			}

			// "↗ 详情"：交棒聚焦会话 → 关弹层 → 切到"用量"页签。
			// 活跃 view 存在 conversation 插件闭包私有的 chatStore 里，外部插件没有公共
			// setView API；页签按钮的 onClick 走框架自己的 actions.setView 路径，模拟点击即可。
			// 但用量 tab 已激活时模拟点击会被忽略（无渲染）——再补发一个 window 自定义事件，
			// 已挂载的 UsageView 用 useEffect 监听消费（事件驱动，不依赖渲染周期）。
			function openUsageDetail(s) {
				usageFocusRequest = { sessionId: s.id, title: s.title }; // 首挂载/切回 tab 时的渲染期兜底
				window.dispatchEvent(new CustomEvent("token-monitor:focus-session", {
					detail: { sessionId: s.id, title: s.title },
				}));
				setOpen(false);
				var tabs = document.querySelectorAll('button[role="tab"]');
				var tabLabel = t("usage.tab");
				for (var i = 0; i < tabs.length; i++) {
					if (tabs[i].textContent.replace(/\s+/g, " ").trim() === tabLabel) {
						tabs[i].click();
						return;
					}
				}
			}

			// 同步成功倒计时（秒）：右侧显示"N s 后关闭"，由 1s 心跳驱动递减。
			var syncLeft = syncDone && !syncDone.error && syncDone.expiresAt
				? Math.ceil((syncDone.expiresAt - now) / 1000)
				: 0;
			var checkinLeft = checkinResult && checkinResult.expiresAt
				? Math.max(0, Math.ceil((checkinResult.expiresAt - now) / 1000))
				: 0;

			// 触发胶囊：外层负责边框/圆角/拉伸（结构照官方分体按钮），
			// 内层按钮负责居中内容。颜色随状态（正常=默认字色 / 告急=红 / 未配置=灰），
			// hover 叠在内层按钮上（与系统 IconButton 的 hover 背景一致）。
			// 悬浮提示走全局 `data-tip` 委托层（见 installTipLayer），与其它提示同一套气泡样式。

			var triggerStyle = Object.assign({}, S.trigger, { color: S.stateColor(textState) });
			if (hovered) triggerStyle.background = "var(--dsw-alias-interactive-bg-hover)";

			var tipText = (overview && overview.version)
				? t("entry.title") + " · v" + overview.version
				: t("entry.title");
			// 「新版本」提示：数据源与设置页的"检查更新"共用（见 useVersionShared），
			// 有更新才显示 —— 角标、描边、弹层入口三处同一个开关。
			var vinfo = useVersionShared(false);
			var latestVersion = (vinfo && vinfo.latest) || (overview && overview.version) || "";
			var updateTip = latestVersion
				? t("entry.hasUpdateTip", { version: latestVersion })
				: t("entry.hasUpdate");
			var showUpdateEntry = !!(vinfo && vinfo.hasUpdate);

			/** 反馈：跳到 GitHub issues 新建页，预填环境信息，用户只需补描述。
			 *  预填内容只放"用户自己说不清、但排查必需"的字段：类型、版本、提供方、
			 *  模型、运行环境（桌面/web + 系统）。不预填日志路径这类本机内部信息。
			 *  window.open 用 noopener,noreferrer（新页面拿不到本页 window）；
			 *  弹窗被浏览器拦截时静默失败——不打断弹层里其它操作。 */

function openFeedbackIssue() {
				var ver = (overview && overview.version) || "";
				var pid = current && current.provider ? String(current.provider) : "";
				var model = current && current.model ? String(current.model) : "";
				// 运行环境：DSH 桌面端会注入 window.dshDesktop；系统从 UA 粗判（够定位平台差异即可）
				var isDesktop = typeof window !== "undefined" && !!window.dshDesktop;
				var ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "") : "";
				var os = /Windows/i.test(ua) ? "Windows"
					: /Mac OS X|Macintosh/i.test(ua) ? "macOS"
						: /Linux/i.test(ua) ? "Linux" : "";
				var env = (isDesktop ? t("entry.feedbackEnvDesktop") : t("entry.feedbackEnvWeb"))
					+ (os ? " / " + os : "");
				var url = "https://github.com/licyer/dsh-token-monitor/issues/new"
					+ "?title=" + encodeURIComponent(t("entry.feedbackTitle"))
					+ "&body=" + encodeURIComponent(t("entry.feedbackBody", {
						version: ver ? "v" + ver : "—",
						provider: pid || "—",
						model: model || "—",
						env: env,
					}));
				try { window.open(url, "_blank", "noopener,noreferrer"); } catch (_ignored) { /* 被拦截：忽略 */ }
			}

			// 打开弹层时顺手刷新一次版本（节流内直接复用缓存，不会每次都打接口）
			React.useEffect(function () {
				if (open) fetchVersionShared(false);
			}, [open]);

			// 有新版本时描边换成主色并加粗到 1px（常态仍是中性 0.5px border-l4）：
			// 徽标轮廓长，0.5px 的主色在抗锯齿下几乎看不出，必须配合加粗才成立；
			// 同时内层按钮左右 padding 减到 5.5px，保持"文字到外沿 6.5px"不变。
			if (showUpdateEntry) {
				triggerStyle.padding = "3.5px 5.5px";
			}
			var pillStyle = showUpdateEntry
				? Object.assign({}, S.pill, {
					border: "1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, transparent)",
				})
				: S.pill;

			return h("div", { ref: rootRef, style: S.root },
				// 有新版本时在徽标右上角点一个 6px 主色圆点（不占宽度、不影响对齐）
				showUpdateEntry ? h("span", { style: S.updateBadge, "aria-hidden": "true" }) : null,
				h("div", { style: pillStyle },
					h("button", {
						type: "button",
						style: triggerStyle,
						"aria-expanded": open,
						"aria-label": tipText,
						// 悬浮提示交给全局 data-tip 委托层。
						// 位置与右侧「三个点」一致：side=bottom + align=end（气泡右缘对齐徽标右缘），
						// gap 由全局默认 8px 提供（系统 Tooltip 的 gap 默认值）。
						"data-tip": tipText,
						"data-tip-align": "end",
						// 打开动作只切开关：拉数据交给 open 的 effect（先用缓存渲染 + 静默续一次）
						onClick: function () { setOpen(function (v) { return !v; }); },
						onMouseEnter: function () { setHovered(true); },
						onMouseLeave: function () { setHovered(false); },
					},
						h("span", { className: "tm-entry-label tm-entry-label-full" }, label),
						h("span", { className: "tm-entry-label tm-entry-label-short" }, labelShort))),
	open
		? h("div", { className: "tm-menu" + (isMobileDevice ? " tm-menu-mobile" : ""), style: S.menu, role: "dialog", "aria-label": t("entry.title") },
				showWorkbuddyCheckinEntry ? h(WorkBuddyCheckinEntry, {
					count: workbuddyUncheckedCount, busy: checkinBusy, onCheckin: runWorkBuddyCheckin,
				}) : null,
				checkinResult ? h("div", {
					role: "status",
					style: {
						fontSize: "11px", lineHeight: "16px",
						color: checkinResult.ok ? PALETTE.success : PALETTE.error,
					},
				}, checkinResult.text + (checkinLeft > 0 ? " · " + t("entry.syncCloseIn", { n: checkinLeft }) : "")) : null,
				// 多快照（Magpie 这类网关）：每个上游/条目一张卡片（保留各自标题与进度条）
				(currentProvider && currentProvider.snapshots && currentProvider.snapshots.length > 1)
					? currentProvider.snapshots.map(function (s, i) {
						return h("div", {
							key: (s.displayLabel || "") + ":" + i,
						}, h(ProviderCard, { provider: s, model: current, showCurrentMark: true, onConfigureCredential: openCredentialDialog, onApplyAdapter: openAdapterDialog }));
					})
					: h(ProviderCard, { provider: currentProvider, model: current, onConfigureCredential: openCredentialDialog, onApplyAdapter: openAdapterDialog }),
				h(UsageSection, {
							usage: usage, sessionId: sessionId, title: sessionTitle,
							onDetail: openUsageDetail,
						}),
						// 收紧只作用于"全部提供方"按钮与下方邻居（折叠时 8px→4px）；
						// footer 永不动，上下间距恒 8px 对称（提示条存在时也不破坏）
						h("div", { style: { display: "flex", flexDirection: "column", gap: "4px", marginBottom: showAll ? 0 : "-4px" } },
							h("button", {
								type: "button", style: S.toggle,
								"aria-expanded": showAll,
								onClick: function () { setShowAll(function (v) { return !v; }); },
							}, (showAll ? "▾ " : "▸ ") + t("entry.allProviders", { n: allProviderRowCount(providers) })),
							showAll ? h("div", { style: S.section }, h(AllProviders, { providers: providers, onConfigureCredential: openCredentialDialog })) : null),
						h("div", { style: S.footer },
							// 左侧只放状态（更新时间）：页脚分两区——左状态、右操作。
							// 反馈是"操作"，挪到右侧与「新版本」「刷新」并列，用同款小按钮。
							h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 } }, fetchError
								? h("span", { style: S.error }, t("entry.fetchFailed"))
								: t("entry.updatedAt", { time: fmtTime(lastFetchedAt) })),
							// 操作区：gap 4px（与"全部提供方"折叠区的收紧幅度一致）
							h("div", { style: { display: "inline-flex", alignItems: "center", gap: "4px", flex: "none" } },
								// 反馈入口：与「刷新」完全同款按钮（沿用 S.refreshBtn 的描边/圆角/字号），
								// 内容是"图标 + 文字"（图标在左、文字在右），所以补 inline-flex + gap 垂直居中。
								h("button", {
									type: "button",
									style: Object.assign({}, S.refreshBtn, { display: "inline-flex", alignItems: "center", gap: "4px" }),
									"data-tip": t("entry.feedbackTip"),
									onClick: openFeedbackIssue,
								},
									// Lucide `message-square-exclamation-point`（气泡 + 感叹号）：
									// 表达"报告问题"，与「新版本」的 download 同规格（24 视框 / 描边 2 / 圆头）
							// DSH 官方图标集 `paper-plane-outline`（账号菜单「意见反馈」同款）
							h("svg", {
								width: 12, height: 12, viewBox: "0 .5 15 15",
								fill: "none", stroke: "currentColor",
								strokeWidth: "1.2", "aria-hidden": "true", style: { flex: "none" },
							},
							h("path", {
								vectorEffect: "non-scaling-stroke",
								d: "M4.74024 9.11029L1.82882 7.79865C1.75022 7.76323 1.75026 7.65161 1.82889 7.61626L12.9665 2.60943C13.0354 2.57846 13.1125 2.63213 13.1073 2.70749L12.3914 13.1388C12.3864 13.2117 12.3073 13.2548 12.2433 13.2194L6.12677 9.83657",
							}),
							h("path", {
								vectorEffect: "non-scaling-stroke",
								d: "M8.44336 11.0825L6.2832 13.2843C6.22048 13.3482 6.11182 13.3038 6.11182 13.2143V9.86772C6.11182 9.84165 6.122 9.8166 6.1402 9.79793L12.972 2.78748",
							})),
									t("entry.feedback")),
								// 「新版本」入口：文案/配色/图标沿用宿主 DesktopUpdateIndicator，
								// 尺寸与「刷新」一致。更新过程（下载/校验/安装）在设置页里走，这里只做入口。
								showUpdateEntry ? h("button", {
									type: "button",
									className: "tm-update-btn",
									style: S.updateBtn,
									"data-tip": updateTip,
									"data-tip-align": "end",
									onClick: function () { setOpen(false); openOfficialPluginPage(); },
								},
									// Lucide `download`：14 视框、描边 2、圆角端点，与宿主图标同风格
									h("svg", {
										width: 12, height: 12, viewBox: "0 0 24 24",
										fill: "none", stroke: "currentColor",
										strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round",
										"aria-hidden": "true", style: { flex: "none" },
									},
										h("path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }),
										h("path", { d: "m7 10 5 5 5-5" }),
										h("path", { d: "M12 15V3" })),
									t("entry.hasUpdate")) : null,
								h("button", {
									type: "button",
									style: refreshing ? Object.assign({}, S.refreshBtn, { opacity: 0.55, cursor: "default" }) : S.refreshBtn,
									disabled: refreshing,
									onClick: function () { refreshManual(); },
								}, refreshing ? t("entry.refreshing") : t("entry.refresh")))),
						// 同步提示条（DESIGN §11.3）：弹层最底部；有未同步数据才显示，
						// 同步成功在右侧（原按钮位置）显示倒计时，几秒后自动关闭。
						syncDone
							? h("div", {
								style: syncDone.error
									? Object.assign({}, S.syncBanner, { borderColor: PALETTE.error, background: "rgba(" + PALETTE.errorRgb + ",0.08)" })
									: Object.assign({}, S.syncBanner, { borderColor: PALETTE.success, background: "rgba(" + PALETTE.successRgb + ",0.08)" }),
							},
								h("span", { style: { flex: "none" } }, syncDone.error ? "ⓧ" : "✓"),
								h("span", { style: { flex: 1 } },
									syncDone.error
										? t("entry.syncFailed")
										: t("entry.syncDone", { n: syncDone.imported })
											+ (syncDone.skippedUnknownApp ? t("entry.syncSkipped", { n: syncDone.skippedUnknownApp }) : "")),
								syncDone.error
									? h("button", { type: "button", style: S.refreshBtn, onClick: runSync }, t("entry.syncRetry"))
									: h("span", {
										style: { flex: "none", fontSize: "11px", fontVariantNumeric: "tabular-nums",
											color: "var(--dsw-alias-label-tertiary)" },
									}, syncLeft > 0 ? t("entry.syncCloseIn", { n: syncLeft }) : ""))
							: (syncAutoErr
								? h("div", {
									style: Object.assign({}, S.syncBanner, { borderColor: PALETTE.error, background: "rgba(" + PALETTE.errorRgb + ",0.08)" }),
								},
									h("span", { style: { flex: "none" } }, "ⓧ"),
									h("span", { style: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, "data-tip": String(syncAutoErr.error || "") },
										t("entry.syncAutoFailed")),
									h("button", {
										type: "button",
										style: syncing ? Object.assign({}, S.refreshBtn, { opacity: 0.55, cursor: "default" }) : S.refreshBtn,
										disabled: syncing,
										onClick: runSync,
									}, syncing ? t("entry.syncing") : t("entry.syncRetry")))
								: (syncPending && syncPending.length
									? syncPending.map(function (p) {
										return h("div", { key: p.source, style: S.syncBanner },
											h("span", { style: { flex: "none" } }, "ⓘ"),
											h("span", { style: { flex: 1 } },
												p.error
													? p.label + "：" + t("entry.syncFailed")
													: t("entry.syncDetected", { name: p.label, n: p.pending })),
											p.error
												? null
												: h("button", {
													type: "button",
													style: syncing ? Object.assign({}, S.refreshBtn, { opacity: 0.55, cursor: "default" }) : S.refreshBtn,
													disabled: syncing,
													onClick: runSync,
												}, syncing ? t("entry.syncing") : t("entry.sync")));
									})
									: null)))
					: null,
				credentialDialog ? h(CredentialDialog, {
					key: credentialDialog.providerId,
					providerId: credentialDialog.providerId,
					providerLabel: credentialDialog.providerLabel,
					schema: credentialDialog.schema,
					onSaved: handleCredentialSaved,
					onClose: function () { setCredentialDialog(null); },
				}) : null,
				adapterDialog ? h(AdapterRequestDialog, {
					label: adapterDialog.label,
					providerId: adapterDialog.providerId,
					baseURL: adapterDialog.baseURL,
					onClose: function () { setAdapterDialog(null); },
				}) : null);
		}

		/* ---------------------------- 用量页签（conversation.view） ---------------------------- */

		/** Host 用量统计路由（与弹层共用同一套 Host 查询，无口径分叉）。 */
		var USAGE_URLS = {
			daily: "/token-monitor/usage/daily",
			byModel: "/token-monitor/usage/by-model",
			hourly: "/token-monitor/usage/hourly",
			distribution: "/token-monitor/usage/distribution",
			calendar: "/token-monitor/usage/calendar",
			rank: "/token-monitor/usage/rank",
		};

		/** 毫秒时间戳 → 本地时区 'YYYY-MM-DD'（与服务端 dayOf 同口径）。 */
		function localDay(ms) {
			var d = new Date(ms);
			var p = function (x) { return String(x).padStart(2, "0"); };
			return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
		}
		/** 本地日期串 → 本地 Date（避免 new Date(str) 按 UTC 解析的偏差）。 */
		function parseDayStr(s) {
			var p = String(s).split("-");
			return new Date(+p[0], +p[1] - 1, +p[2]);
		}
		/** 本地日期串 + n 天 → 本地日期串（按日历日加减，不受夏令时影响）。 */
		function dayShift(dayStr, n) {
			var d = parseDayStr(dayStr);
			d.setDate(d.getDate() + n);
			return localDay(d.getTime());
		}
		/** 两个本地日期串相差的天数（to - from）：自定义区间的跨度。 */
		function dayGap(from, to) {
			return Math.round((parseDayStr(to) - parseDayStr(from)) / 86400000);
		}
		/** 所在周的周一（"YYYY-MM-DD"）：周聚合的桶起点。 */
		function mondayOf(s) {
			return dayShift(s, -((parseDayStr(s).getDay() + 6) % 7));
		}
		/** 周桶的区间标签 "MM-DD~MM-DD"（周一 ~ 下周一，即区间结束边界）：tooltip 显示。 */
		function weekRangeLabel(mondayStr) {
			return mondayStr.slice(5) + "~" + dayShift(mondayStr, 7).slice(5);
		}
		/** 自定义区间的短标签：都在今年 → "MM-DD~MM-DD"；涉及往年 → 带两位年份
		 *  （否则"去年 3 月"和"今年 3 月"在按钮上一模一样）。单日只显示一个日期。 */
		/** 区间完整文案：单日 YYYY-MM-DD；跨日 YYYY-MM-DD ~ YYYY-MM-DD（含首尾，不省略年份）。 */
		function fmtRangeFull(from, to) {
			return from === to ? from : from + " ~ " + to;
		}

		/** 数字时间窗 → 对应日期文案（与所有标签联动展示用；"全部"没有具体日期，显示标签）。 */
		function windowDateText(v, today) {
			if (v === 1) return today;
			if (v === -1) return dayShift(today, -1);
			if (v === 7) return dayShift(today, -6) + " ~ " + today;
			if (v === 30) return dayShift(today, -29) + " ~ " + today;
			if (v === -2) return today.slice(0, 8) + "01 ~ " + today;
			return t("usage.windowAll");
		}

		/** 数字时间窗 → 区间（日历按标签高亮用；"全部"没有具体区间，返回 null）。 */
		function windowRange(v, today) {
			if (v === 1) return { from: today, to: today };
			if (v === -1) { var y = dayShift(today, -1); return { from: y, to: y }; }
			if (v === 7) return { from: dayShift(today, -6), to: today };
			if (v === 30) return { from: dayShift(today, -29), to: today };
			if (v === -2) return { from: today.slice(0, 8) + "01", to: today };
			return null;
		}

		/** 当前生效时间窗 → 日期文案（自定义走区间，数字窗走预设天数）。 */
		function currentWindowText(v, custom, today) {
			if (v === "custom") return custom ? fmtRangeFull(custom.from, custom.to) : t("usage.windowCustom");
			return windowDateText(v, today);
		}
		/** 取某来源「最近更新」的时刻：与「最近同步」同源——同一条 sync_logs 行的 finished_at。
		 *  服务端不再单独下发 lastUpdated（那是同一个值的重复字段），两列都从 lastSync 读。 */
		function lastSyncAt(sources, source) {
			var row = sources && sources.lastSync ? sources.lastSync[source] : null;
			return row ? row.at : null;
		}
		/** 数据来源卡"最近更新"：yyyy-MM-dd HH:mm:ss；无记录显示 —。 */
		function fmtLastUpd(ts) {
			if (!ts) return "—";
			var d = new Date(ts);
			var p = function (x) { return String(x).padStart(2, "0"); };
			return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate())
				+ " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
		}
		/**
		 * 折叠健康告警文案（数据来源卡）。
		 * 折叠器读不出 header / 兜不住帧 / 认不出日志名 / 有事件却产不出用量行时，
		 * 必须在这里变成用户可见的提示——"页面上显示 0"和"日志根本读不出来"是两回事，
		 * 静默显示 0 正是一次真实故障（DSH 日志换版本命名）没被及时发现的原因。
		 */
		function foldHealthWarning(h) {
			if (!h) return null;
			var parts = [];
			if (h.noHeader && h.noHeader.length) parts.push(t("src.foldWarn.noHeader", { n: h.noHeader.length }));
			if (h.unreadable && h.unreadable.length) parts.push(t("src.foldWarn.unreadable", { n: h.unreadable.length }));
			if (h.unrecognizedLogs && h.unrecognizedLogs.length) parts.push(t("src.foldWarn.unrecognized", { n: h.unrecognizedLogs.length }));
			if (h.emptyUsage && h.emptyUsage.length) parts.push(t("src.foldWarn.emptyUsage", { n: h.emptyUsage.length }));
			if (!parts.length) return null;
			return t("src.foldWarn.title") + parts.join("；");
		}
		/**
		 * 时间窗选项（用量页切换按钮组 + 设置页下拉共用同一份，保证页签标签与下拉数据一致）：
		 * v = 天数；0 = "全部"（无时间上限）。label 为函数，渲染时按当前语言解析。
		 */
		/** 用量页视图页签：[id, 文案 key]；label 在渲染时按当前语言解析。
		 *  第一个页签是默认页：请求记录（2026-10-15 与供应商统计换位）。 */
		var USAGE_VIEWS = [
			["records", "rec.title"],
			["rank", "rank.title"],
			["provider", "prov.title"],
		];


		/** 用量页时间窗按钮：当天 / 昨天 / 近 7 天 / 近 30 天 + 自定义。
		 *  其余（当月 / 全部 / 本周…）收进日历左栏快捷项，两处不重复。 */
		var PAGE_WINDOW_OPTIONS = [
			// "自定义"放最左：它展示区间日期时宽度会变，放最右会让左侧按钮整体位移
			{ v: "custom", label: function () { return t("usage.windowCustom"); } },
			{ v: 1, label: function () { return t("usage.windowToday"); } },
			{ v: -1, label: function () { return t("usage.windowYesterday"); } },
			{ v: 7, label: function () { return t("usage.windowDays", { d: 7 }); } },
			{ v: 30, label: function () { return t("usage.windowDays", { d: 30 }); } },
		];

		/** 可作为「默认时间窗」的值：只用页面按钮里那 4 个数字窗口。 */
		var DEFAULT_DAYS_ALLOWED = [1, -1, 7, 30];

		/** 默认时间窗归一化：不在允许集合里（老配置的当月 -2 / 全部 0、手改等）一律回落到当天 1。 */
		function normalizeDefaultDays(v) {
			var n = Number(v);
			return DEFAULT_DAYS_ALLOWED.indexOf(n) >= 0 ? n : 1;
		}

		/** 该窗口在页面按钮里是否已有独立入口（决定"自定义"按钮是否重复展示日期）。 */
		function onPageWindow(v) {
			return PAGE_WINDOW_OPTIONS.some(function (o) { return o.v === v; });
		}

		/**
		 * 映射登记表（服务端 `lib/util/mapping-registry.js` 下发：GET /token-monitor/mappings）。
		 *
		 * 客户端**不再维护自己的名称表**——数据层保持 id（过滤/分组用 id），展示名一律查这里。
		 * 拉不到时降级：所有 label 回退为原始 id（页面照常可用，不做任何猜测）。
		 */
		var REGISTRY = {
			vendors: {}, providers: {}, clients: {}, models: {}, aliases: {},
		};

		/** label 取值：字符串直出，{ zh, en } 按当前语言取（兜底 zh → en）。 */
		function regLabel(label) {
			if (label === null || label === undefined) return "";
			if (typeof label === "string") return label;
			return label[LANG] || label.zh || label.en || "";
		}

		/** 提供方 id → 规范 id（旧写法归并；未登记原样返回）。 */
		var MAGPIE_ROUTE_IDS = {
			"magpie": 1, "magpie-responses": 1, "magpie-anthropic": 1,
			"magpie-gemini": 1, "routing-groups": 1,
		};
		function canonicalProvider(id) {
			if (!id) return id;
			// Magpie 写入 DSH 的路由：默认协议路由、magpie-by-<provider>[--<protocol>]
			// 按供应商路由、routing-groups 分组路由——都共用同一个网关，归一到 'magpie'。
			if (MAGPIE_ROUTE_IDS[id] || String(id).indexOf("magpie-by-") === 0) return "magpie";
			return REGISTRY.aliases[id] || id;
		}

		/** 客户端 id → 展示名；未登记时原样返回。 */
		function clientLabel(id) {
			var label = REGISTRY.clients[id];
			return label === undefined ? id : (regLabel(label) || id);
		}

		/** 提供方/厂商 id → 展示名：登记表为准（displayAs 优先，如 deepseek-account 统计口径显示 DeepSeek）。
		 *  图表轴/图例传的是 vendor id，明细传的是 provider id，这里两者都认。 */
		function providerLabel(id) {
			var p = REGISTRY.providers[canonicalProvider(id)];
			if (p) return regLabel(p.displayAs) || regLabel(p.label) || id;
			var v = REGISTRY.vendors[id];
			if (v) return regLabel(v.label) || id;
			return id;
		}

		/** 提供方 id → 官网链接（充值 / 续费 / 用量页）。
		 *  链接由映射登记表下发（服务端 PROVIDERS[].urls）；未收录的提供方不显示按钮。
		 *  值可为对象 { balance / quota / usage }，按 kind 取对应页面。 */
		function providerUrl(id, kind) {
			var p = REGISTRY.providers[canonicalProvider(id)];
			if (!p || !p.urls) return "";
			var entry = p.urls;
			if (typeof entry === "string") return entry;
			return entry[kind] || entry.quota || entry.balance || entry.usage || "";
		}
		/** 提供方 id → 供应商 id（筛选选项按供应商归并）；未登记时把自身当厂商。 */
		function vendorOf(id) {
			var p = REGISTRY.providers[canonicalProvider(id)];
			return (p && p.vendor) || id;
		}

		/**
		 * 合并服务端下发的映射登记表（GET /token-monitor/mappings）。
		 * 客户端不保留任何名称表副本：这里填的就是唯一来源；拉取失败则 REGISTRY 保持空，
		 * 所有 label 自动回退为原始 id（页面可用，只是不美化）。
		 */
		function mergeRegistry(data) {
			if (!data || !data.ok) return;
			if (data.vendors) REGISTRY.vendors = data.vendors;
			if (data.providers) REGISTRY.providers = data.providers;
			if (data.clients) REGISTRY.clients = data.clients;
			if (data.models) REGISTRY.models = data.models;
			if (data.aliases) REGISTRY.aliases = data.aliases;
			// 通知已挂载的组件重取一次（首帧可能在登记表到达前就渲染了原始 id）
			try {
				if (typeof window !== "undefined") window.dispatchEvent(new Event("token-monitor:registry-ready"));
			} catch (error) { /* 忽略 */ }
		}
		/** 拉取一次（挂载时调用；静默失败，页面降级为显示原始 id）。 */
		function fetchRegistry() {
			fetch("/token-monitor/mappings", { headers: { accept: "application/json" } })
				.then(function (r) { return r.ok ? r.json() : null; })
				.then(function (d) { if (d && d.ok) mergeRegistry(d); })
				.catch(function () {});
		}

		/** 弹层"↗ 详情"交棒给用量页签的聚焦会话（同模块变量跨组件传递，消费一次即清）。 */
		var usageFocusRequest = null;

		/** USD→CNY 汇率（服务端 sources/overview 接口下发；默认 7.2 兜底）。 */
		var USDUCNY_RATE = 7.2;
		var RATE_FETCHED_AT = 0;

		/** 美元金额展示：中文 × 汇率显示人民币（¥）；英文直接显示美元（$，不做换算）。 */
		function fmtCny(usd) {
			if (typeof usd !== "number" || !isFinite(usd)) return "—";
			if (LANG === "en") {
				if (usd === 0) return "$0";
				if (usd >= 1000) return "$" + Math.round(usd).toLocaleString();
				if (usd >= 1) return "$" + usd.toFixed(2);
				return "$" + usd.toFixed(4);
			}
			var n = usd * USDUCNY_RATE;
			if (n === 0) return "¥0";
			if (n >= 1000) return "¥" + Math.round(n).toLocaleString();
			if (n >= 1) return "¥" + n.toFixed(2);
			return "¥" + n.toFixed(4);
		}

		/* ---- 服务端中文文案 → 英文（展示层适配） ----
		 * 服务端返回的 metrics/headline/error 是中文模板（如 "5小时 82%"、"周用 45%"、
		 * "充值 x · 赠送 y"、"1d 3h 后重置"）。中文界面原样；英文界面按规则表替换。
		 * 规则按"先长后短"排列避免误伤；未命中的原文保留（不空白）。 */
		var SERVER_EN_RULES = [
			[/（(.+?)后重置）/, function (m, p1) { return " (" + String(p1).trim() + " until reset)"; }],
			[/后重置$/, " until reset"],
			[/5小时 /, "5h "],
			[/周用 /, "weekly "],
			[/7天用量/, "7d usage"],
			[/(\d+)分钟用量/, "$1min usage"],
			[/(\d+)小时用量/, "$1h usage"],
			[/频限明细/, "limits"],
			[/人民币账户/, "CNY account"],
			[/([A-Z]{3}) 账户/, "$1 account"],
			[/充值 (.+?) · 赠送 (.+)/, "topped up $1 · granted $2"],
			[/剩余 (.+?) \/ (.+)/, "remaining $1 / $2"],
			[/重置时间/, "reset time"],
			[/状态/, "status"],
			[/端点可用，额度字段未识别（见原始响应）/, "endpoint OK, quota fields unrecognized (see raw response)"],
			// 无订阅套餐（Kimi 账号等级为 Free 且官方无额度数据）：徽标与「全部提供方」列表共用此文案
			[/无订阅/, "no subscription"],
			// Command Code 的 401（该平台用它表示 key 无效/过期）
			[/API 密钥无效/, "invalid API key"],
			[/^凭证无效$/, "invalid credentials"],
			[/已连接/, "connected"],
			[/无可用端点/, "no endpoint"],
			// 可在界面直出的错误文案（与 SHOWABLE_SERVER_ERROR 白名单一一对应）
			[/凭证被拒绝（HTTP (\d{3})）/, "credential rejected (HTTP $1)"],
			[/官方暂未提供查询接口/, "no official quota API"],
			[/未识别到额度字段/, "quota fields unrecognized"],
			[/^WorkBuddy2API 未登录$/, "WorkBuddy2API is not signed in"],
			[/^WorkBuddy2API 未添加账号$/, "WorkBuddy2API has no account"],
			[/^WorkBuddy2API 额度数据不完整$/, "WorkBuddy2API quota data is incomplete"],
			[/^登录已失效，请重新登录$/, "Sign-in expired — please sign in again"],
			[/^登录状态刷新失败，请稍后重试$/, "Could not refresh sign-in — please try again later"],
			[/^登录授权换取临时凭证失败，请重新登录$/, "Could not obtain temporary credentials — please sign in again"],
			[/^登录授权换取临时凭证失败，请稍后重试$/, "Could not obtain temporary credentials — please try again later"],
			[/^读取登录凭证失败$/, "Could not read sign-in credentials"],
			[/请求超时（(\d+)ms）/, "request timed out ($1ms)"],
			[/可用余额/, "available balance"],
			[/可用/, "available"],
			[/^是$/, "yes"],
			[/^否$/, "no"],
			[/未配置 ([A-Z_]+)/, "missing $1"],
			[/额度/, "quota"],
			// —— 余额/套餐类（moonshot / openrouter / minimax / zai）——
			[/账户余额/, "account balance"],
			[/本月消费/, "month spend"],
			[/总消费/, "total spend"],
			[/现金 (.+?) · 代金券 (.+)/, "cash $1 · voucher $2"],
			[/代金券/, "voucher"],
			[/现金/, "cash"],
			[/剩余 /, "remaining "],
			[/重置 /, "reset "],
			[/套餐用量/, "plan usage"],
			// —— Command Code（commandcode 适配新增文案）——
			[/本月用量/, "month usage"],
			[/本月 /, "month "],
			[/^本月$/, "month"],
			[/额外额度（结转）/, "extra credits (carryover)"],
			[/已购 (.+?) · 赠送 (.+)/, "purchased $1 · granted $2"],
			[/^已用 /, "used "],
			[/已用 (.+?) \/ (.+)/, "used $1 / $2"],
			// —— Kimi 新会员体系（30 天周期 + 加油包）——
			[/30天编程用量/, "30d code usage"],
			[/30天用量/, "30d usage"],
			[/加油包（30天）/, "Booster (30d)"],
			[/加油包/, "Booster"],
			[/已开启/, "enabled"],
			[/未开启/, "not enabled"],
			[/当前余额/, "current balance"],
			[/本周期消费/, "current cycle spend"],
			[/累计消费/, "total spend"],
			[/无限制/, "no limit"],
		];
		/** 英文模式下把服务端返回的中文展示文案替换为英文；中文/非字符串原样返回。 */
		function locServer(text) {
			if (LANG !== "en" || typeof text !== "string") return text;
			for (var i = 0; i < SERVER_EN_RULES.length; i++) {
				var rule = SERVER_EN_RULES[i];
				text = text.replace(rule[0], rule[1]);
			}
			return text;
		}

		/** 大数字卡：左标签右数值；color 给出语义色时数值着色 + 同色浅底背景。 */
function UsageStatCard(props) {
	var cardStyle = S.usageStatCard;
	var valueStyle = Object.assign({}, S.usageStatValue, props.valueStyle || {});
	var labelStyle = S.usageStatLabel;
	// 手机：两列压缩尺寸（标签 10px / 数值 16px，内边距 8×10）
	if (props.compact) {
		cardStyle = Object.assign({}, cardStyle, { padding: "8px 10px" });
		labelStyle = Object.assign({}, labelStyle, { fontSize: "10px", lineHeight: "14px" });
		valueStyle = Object.assign({}, valueStyle, { fontSize: "16px", lineHeight: "20px" });
	}
	if (props.color) {
		cardStyle = Object.assign({}, cardStyle, {
			background: props.color.bg,
			borderColor: props.color.border,
		});
		valueStyle.color = props.color.fg;
	}
	return h("div", { style: cardStyle },
		h("span", { style: labelStyle }, props.label),
		h("span", { style: valueStyle }, props.value));
}

		/** 语义色调色板：与趋势图序列同色（卡片和图表说同一种颜色语言）。 */
		var STAT_COLORS = {
			neutral: null,
			input:  { fg: "#1a73e8", bg: "rgba(26,115,232,0.08)", border: "rgba(26,115,232,0.25)" },
			cache:  { fg: "#8e4ec6", bg: "rgba(142,78,198,0.08)", border: "rgba(142,78,198,0.25)" },
			output: { fg: "#34a853", bg: "rgba(52,168,83,0.08)", border: "rgba(52,168,83,0.25)" },
			// 费用 = 红（全局费用色），请求次数 = 青蓝，缓存命中率 = 速率青
			cost:   { fg: "#e5484d", bg: "rgba(229,72,77,0.08)", border: "rgba(229,72,77,0.25)" },
			requests: { fg: "#20a5ba", bg: "rgba(32,165,186,0.08)", border: "rgba(32,165,186,0.25)" },
			rate:   { fg: "#0d9488", bg: "rgba(13,148,136,0.08)", border: "rgba(13,148,136,0.25)" },
			// 琥珀：原「平均TTFT」卡的颜色，2026-10-15 换指标为平均 TPS 时按用户要求保留原色
			// （只换值不换色；与缓存命中率的 rate 青区分开）
			latency: { fg: "#e8910c", bg: "rgba(232,145,12,0.08)", border: "rgba(232,145,12,0.25)" },
		};

		/** 自定义区间上限（天，含首尾）：与服务端 MAX_RANGE_DAYS 同口径；日历最早只能翻到 today-(上限-1)。 */
		var RANGE_MAX_DAYS = 3650;

		/** 日历左栏快捷项（按 日/周/月/年 分组）：
		 *  - days 型走既有数字时间窗语义（昨天=昨天一天、当月=本月 1 号起、全部=无上限）；
		 *  - range 型算出 from/to；
		 *  - 页面按钮已占 当天 / 近 7 天 / 近 30 天，这里不重复这三项。 */
		var RANGE_PRESETS = [
			{ key: "usage.rangeThisWeek", range: function (today) { return { from: mondayOf(today), to: today }; } },
			{ key: "usage.rangeLastWeek", range: function (today) {
				var mon = dayShift(mondayOf(today), -7);
				return { from: mon, to: dayShift(mon, 6) };
			} },
			{ key: "usage.windowThisMonth", days: -2 },
			{ key: "usage.rangeLastMonth", range: function (today) {
				var d = parseDayStr(today);
				return {
					from: localDay(new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime()),
					to: localDay(new Date(d.getFullYear(), d.getMonth(), 0).getTime()), // 本月 0 号 = 上月最后一天
				};
			} },
			{ key: "usage.rangeLast90", range: function (today) { return { from: dayShift(today, -89), to: today }; } },
			{ key: "usage.rangeThisYear", range: function (today) { return { from: today.slice(0, 4) + "-01-01", to: today }; } },
			{ key: "usage.rangeLastYear", range: function (today) {
				var y = String(+today.slice(0, 4) - 1);
				return { from: y + "-01-01", to: y + "-12-31" };
			} },
			{ key: "usage.windowAll", days: 0 },
		];

		/** 线框小图标（stroke 跟随 currentColor）：日历 / 左右箭头。 */
		function lineIcon(size, d, extra) {
			return h("svg", {
				width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
				strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true",
				style: { flex: "none", display: "block" },
			}, extra || null, h("path", { d: d }));
		}

		/**
		 * 区间日历浮层（时间窗"自定义"点开）。交互：
		 *  - 点第一下定起点，悬停预览区间，点第二下定终点（先后顺序无所谓，提交时自动排序）；
		 *  - 只点一下就「应用」= 单日；Enter 应用、Esc / 点外面关闭（由 WindowSwitcher 统一处理）；
		 *  - 未来日期与超出 RANGE_MAX_DAYS 的日期不可点——非法区间根本选不出来，所以没有报错态；
		 *  - 左侧快捷项一点即生效。
		 * props: value({from,to}|null) / onApply(range)
		 */
		function DateRangePicker(props) {
			var today = localDay(Date.now());
			var minDay = dayShift(today, -(RANGE_MAX_DAYS - 1));
			var init = props.value;
			// 草稿：a = 第一下点的日子，b = 第二下（null = 还在等第二下）
			var _a = React.useState(init ? init.from : null), a = _a[0], setA = _a[1];
			var _b = React.useState(init ? init.to : null), b = _b[0], setB = _b[1];
			var _hover = React.useState(null), hover = _hover[0], setHover = _hover[1];
			// 当前显示月（该月 1 号）：已有区间时停在结束日所在月
			var _view = React.useState(function () { return (init ? init.to : today).slice(0, 7) + "-01"; });
			var view = _view[0], setView = _view[1];

			/** 两个日期串排成 {from,to}。 */
			function ordered(x, y) { return x <= y ? { from: x, to: y } : { from: y, to: x }; }
			// sel = 应用时提交的区间；shown = 画在日历上的区间（只点了一下时含悬停预览）
			// 外部把时间窗切到别的标签（非自定义）时，草稿作废，底栏改为展示新标签的日期
			React.useEffect(function () {
				if (props.windowValue !== "custom") { setA(null); setB(null); }
				// 跟随标签把视图翻到区间结束月（只在切标签时跳，手动翻月不受影响）
				var r = props.windowValue === "custom"
					? props.value
					: windowRange(props.windowValue, today);
				if (r) setView(r.to.slice(0, 7) + "-01");
			}, [props.windowValue]);

			// 应用了新的自定义区间：视图停在结束日所在月（单月视图，区间跨月时看尾部即可）
			var appliedKey = props.value ? props.value.from + "|" + props.value.to : "";
			React.useEffect(function () {
				if (props.windowValue === "custom" && props.value) {
					setView(props.value.to.slice(0, 7) + "-01");
				}
			}, [appliedKey]);

			var sel = a ? ordered(a, b || a) : null;
			var previewing = !!(a && !b && hover && hover !== a);
			// 没有草稿时，日历按"当前标签"对应的区间高亮（切标签实时联动；"全部"无区间）
			var baseline = props.windowValue === "custom"
				? (props.value || null)
				: windowRange(props.windowValue, today);
			var shown = previewing ? ordered(a, hover) : (sel || baseline);

			function pick(d) {
				if (!a || b) { setA(d); setB(null); } else { setB(d); }
			}
			function commit(range) { if (range) props.onApply(range); }

			// Enter 应用（Esc / 点外面关闭由外层统一处理）。焦点在按钮上时让按钮自己响应
			// （键盘 Tab 到某天按 Enter 是"选这天"，不是"提交"）
			var selRef = React.useRef(sel);
			selRef.current = sel;
			React.useEffect(function () {
				function onKey(e) {
					if (e.key !== "Enter" || !selRef.current) return;
					if (e.target && e.target.closest && e.target.closest("button,input,select,textarea")) return;
					e.preventDefault();
					commit(selRef.current);
				}
				document.addEventListener("keydown", onKey);
				return function () { document.removeEventListener("keydown", onKey); };
			}, []);

			// —— 月历网格（周一起；月外日子留空，不画"上月尾巴"，避免与选区混淆）——
			var vd = parseDayStr(view);
			var vy = vd.getFullYear(), vm = vd.getMonth();
			var lead = (vd.getDay() + 6) % 7;
			var dim = new Date(vy, vm + 1, 0).getDate();
			var cells = [];
			for (var i = 0; i < lead; i++) cells.push(null);
			for (var dn = 1; dn <= dim; dn++) cells.push(view.slice(0, 8) + String(dn).padStart(2, "0"));
			// 固定补满 42 格（6 行）：月份行数不再随 4/5/6 排变化，浮层高度恒定，切月不跳
			while (cells.length < 42) cells.push(null);
			var minMonth = minDay.slice(0, 7) + "-01";
			var maxMonth = today.slice(0, 7) + "-01";
			/** 月份游标平移 n 个月（会夹在可选范围内）。 */
			function monthShift(n) {
				var d = new Date(vy, vm + n, 1);
				var next = localDay(d.getTime()).slice(0, 7) + "-01";
				return next < minMonth ? minMonth : next > maxMonth ? maxMonth : next;
			}
			var canPrev = view > minMonth;
			var canNext = view < maxMonth;
			var canPrevYear = monthShift(-12) < view;
			var canNextYear = monthShift(12) > view;
			function shiftMonth(n) { setView(monthShift(n)); }
			var title = vd.toLocaleDateString(LANG === "en" ? "en-US" : "zh-CN", { year: "numeric", month: "long" });

			var grid = cells.map(function (d, idx) {
				if (!d) return h("div", { key: "x" + idx, style: S.calCell });
				var disabled = d > today || d < minDay;
				var inRange = !!shown && d >= shown.from && d <= shown.to;
				var isStart = inRange && d === shown.from;
				var isEnd = inRange && d === shown.to;
				var edge = isStart || isEnd;
				// 逐格渲染：每天一个独立圆角方块（不再铺连续底带）
				var dayStyle = S.calDay;
				if (edge) dayStyle = Object.assign({}, S.calDay, S.calDayEdge, previewing && d === hover ? S.calDayEdgePreview : null);
				else if (inRange) dayStyle = Object.assign({}, S.calDay, S.calDayRange);
				else if (d === today) dayStyle = Object.assign({}, S.calDay, S.calDayToday);
				return h("div", { key: d, style: S.calCell },
					h("button", {
						type: "button", className: "tm-cal-day", style: dayStyle, disabled: disabled,
						"data-edge": edge ? "1" : null,
						"aria-pressed": edge,
						"aria-label": d,
						onMouseDown: function (e) { e.preventDefault(); },
						onMouseEnter: function () { setHover(d); },
						onClick: function () { pick(d); },
					}, +d.slice(8)));
			});

			var weekdays = t("usage.weekdays").split(",");
			var cur = props.value;
			var curWindow = props.windowValue;
			// 左栏：按数组顺序平铺（不分组）；按钮样式与页面时间窗标签同款（S.windowBtn）
			var quickItems = [];
			RANGE_PRESETS.forEach(function (p) {
				var r = p.range ? p.range(today) : null;
				var on = p.days !== undefined
					? curWindow === p.days
					: (!!cur && r.from === cur.from && r.to === cur.to);
				quickItems.push(h("button", {
					key: p.key, type: "button", className: "tm-range-quick",
					style: Object.assign({}, S.windowBtn, on ? S.windowBtnActive : null, S.rangeQuickBtn),
					"data-tip": r ? fmtRangeFull(r.from, r.to) : windowDateText(p.days, today),
					"data-tip-align": "start",
					onMouseDown: function (e) { e.preventDefault(); },
					onClick: function () {
						// 应用预设后清掉草稿，底栏立刻反映新的当前时间窗
						setA(null);
						setB(null);
						if (p.days !== undefined) props.onApplyDays(p.days);
						else commit(r);
					},
				}, t(p.key)));
			});

			// 底栏文本优先级：正在选第二端 > 已选待应用 > 当前生效时间窗
			var footText;
			var footCount = null;
			if (previewing) {
				footText = a + " ~ " + t("usage.rangePickEnd");
			} else if (shown) {
				footText = fmtRangeFull(shown.from, shown.to);
				footCount = dayGap(shown.from, shown.to) + 1;
			} else {
				footText = currentWindowText(curWindow, cur, today);
				if (curWindow === "custom" && cur) footCount = dayGap(cur.from, cur.to) + 1;
			}

			return h("div", { className: "tm-range-pop", style: S.rangePop, role: "dialog", "aria-label": t("usage.windowCustom") },
				h("div", { style: S.rangeBody },
					// 左：快捷区间
					h("div", { style: S.rangeQuick }, quickItems),
					// 右：单月日历
					h("div", { style: S.calWrap },
						h("div", { style: S.calHead },
							// 双箭头切年、单箭头切月，各自成组贴近（年箭头不再和月箭头隔开半个标题宽）
							h("div", { style: S.calNavGroup },
								h("button", {
									type: "button", className: "tm-cal-nav", style: S.calNav, disabled: !canPrevYear,
									"aria-label": t("usage.rangePrevYear"),
									onMouseDown: function (e) { e.preventDefault(); },
									onClick: function () { shiftMonth(-12); },
								}, lucideIcon(["m11 17-5-5 5-5", "m18 17-5-5 5-5"])),
								h("button", {
									type: "button", className: "tm-cal-nav", style: S.calNav, disabled: !canPrev,
									"aria-label": t("usage.rangePrevMonth"),
									onMouseDown: function (e) { e.preventDefault(); },
									onClick: function () { shiftMonth(-1); },
								}, lucideIcon(["m15 18-6-6 6-6"]))),
							h("span", { style: S.calTitle }, title),
							h("div", { style: S.calNavGroup },
								h("button", {
									type: "button", className: "tm-cal-nav", style: S.calNav, disabled: !canNext,
									"aria-label": t("usage.rangeNextMonth"),
									onMouseDown: function (e) { e.preventDefault(); },
									onClick: function () { shiftMonth(1); },
								}, lucideIcon(["m9 18 6-6-6-6"])),
								h("button", {
									type: "button", className: "tm-cal-nav", style: S.calNav, disabled: !canNextYear,
									"aria-label": t("usage.rangeNextYear"),
									onMouseDown: function (e) { e.preventDefault(); },
									onClick: function () { shiftMonth(12); },
								}, lucideIcon(["m6 17 5-5-5-5", "m13 17 5-5-5-5"])))),
						h("div", { style: S.calGrid },
							weekdays.map(function (w, wi) { return h("div", { key: "w" + wi, style: S.calWeekday }, w); })),
						h("div", { style: S.calGrid, onMouseLeave: function () { setHover(null); } }, grid))),
				// 底栏：左侧始终显示"当前生效时间窗"的日期（与页面所有标签联动）；
				// 正在选第二端时提示结束日期，选完未应用时显示待应用的草稿区间。
				h("div", { style: S.rangeFoot },
					h("span", { style: S.rangeFootText },
						h("span", { style: S.rangeFootRange }, footText),
						footCount ? h("span", { style: S.rangeFootCount }, t(footCount === 1 ? "usage.rangeOneDay" : "usage.rangeDays", { n: footCount })) : null),
					h("button", {
						type: "button", className: "tm-range-apply",
						style: sel ? S.rangeApply : Object.assign({}, S.rangeApply, S.rangeApplyOff),
						disabled: !sel,
						onClick: function () { commit(sel); },
					}, t("usage.rangeApply"))));
		}

		/**
		 * 时间窗按钮组：最常用的三个窗口 + 自定义；其余窗口在日历浮层左栏。
		 * "自定义"选中时，按钮内直接显示完整区间（YYYY-MM-DD ~ YYYY-MM-DD）。
		 */
		function WindowSwitcher(props) {
			var rootRef = React.useRef(null);
			var _open = React.useState(false), open = _open[0], setOpen = _open[1];

			// 浮层外点击 / Esc 关闭（与设置页 pillSelect 同一套行为）
			React.useEffect(function () {
				if (!open) return undefined;
				function onDown(e) {
					if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
				}
				function onKey(e) { if (e.key === "Escape") setOpen(false); }
				document.addEventListener("mousedown", onDown);
				document.addEventListener("keydown", onKey);
				return function () {
					document.removeEventListener("mousedown", onDown);
					document.removeEventListener("keydown", onKey);
				};
			}, [open]);

			var custom = props.custom;
	// split：手机端拆两段（标签一段、日期一段），由用量页头部网格排到第二/第三行
	var split = props.layout === "split";
	var buttons = PAGE_WINDOW_OPTIONS.map(function (o, oi) {
						var isCustom = o.v === "custom";
						var active = o.v === props.value;
						// "自定义"按钮在展示当前生效区间时（自定义，或只在左栏出现的当月/全部）
						// 与真正选中的标签同一套高亮，否则它看起来像"未选中"的普通按钮。
						var showsCurrent = isCustom && props.value !== "custom" && !onPageWindow(props.value);
						var style = (active || showsCurrent) ? Object.assign({}, S.windowBtn, S.windowBtnActive)
							: isCustom && open ? Object.assign({}, S.windowBtn, S.windowBtnOpen)
								: S.windowBtn;
						// 手机：四个时间标签各占等分容器；日期按钮独占一行、铺满
						// 字号/内边距与页签、筛选保持一致（11px / 3×6）
						if (split) {
							style = Object.assign({}, style, {
								width: "100%", justifyContent: "center",
								padding: "3px 6px", fontSize: "11px", lineHeight: "16px", borderRadius: "5px",
							});
						}
						return h("button", {
							key: o.v, type: "button", className: "tm-window-btn",
							style: style,
							"aria-expanded": isCustom ? open : undefined,
							"aria-haspopup": isCustom ? "dialog" : undefined,
							// 未选中自定义时按钮只显示"自定义"；选中后按钮内显示完整区间
							"data-tip": isCustom && !open ? t("usage.rangeTip") : null,
							// 阻止鼠标点击聚焦，避免主题 :focus 黑框（键盘 Tab 聚焦不受影响）
							onMouseDown: function (e) { e.preventDefault(); },
							onClick: isCustom
								? function () { setOpen(!open); }
								: function () { setOpen(false); props.onChange(o.v); },
						}, isCustom
							? [
								h("span", { key: "i", style: { marginRight: "4px", display: "inline-flex" } },
									lineIcon(12, "M16 3v4M8 3v4M3 10h18", h("rect", { x: 3, y: 5, width: 18, height: 16, rx: 2 }))),
								// 按钮内始终渲染"当前窗口对应的日期"；是否是选中态由 showsCurrent 决定：
								// 只有真自定义区间、或日历左栏选的窗口（当月/全部）才高亮，
								// 页面标签（当天/昨天/7天/30天）选中时它只显示日期、保持未选中样式。
								h("span", { key: "l", style: { fontVariantNumeric: "tabular-nums" } },
									props.value === "custom" && !custom
										? o.label()
										: currentWindowText(props.value, custom, localDay(Date.now()))),
							]
							: o.label());
	});
	var popup = open ? h(DateRangePicker, {
		value: custom,
		windowValue: props.value,
		onApply: function (range) { setOpen(false); props.onApply(range); },
		onApplyDays: function (d) { setOpen(false); props.onChange(d); },
	}) : null;
	if (!split) {
		return h("div", { ref: rootRef, style: { position: "relative", display: "inline-flex", gap: "4px" } }, buttons, popup);
	}
	// 手机：本身不占盒子（contents），两段直接成为头部网格的两项
	return h("div", { ref: rootRef, style: { display: "contents" } },
		// 间距与第一行筛选（filterRow gap 6px）保持一致
		h("div", { className: "tm-window-tabs", style: { gridColumn: "1", order: 1, display: "flex", gap: "6px", alignItems: "stretch", minWidth: 0 } },
			buttons.slice(1).map(function (btn, i) {
				return h("div", { key: i, style: { flex: "1 1 0", minWidth: 0, display: "flex" } }, btn);
			})),
		h("div", { className: "tm-date-cell", style: { gridColumn: "1 / -1", order: 3, position: "relative", display: "flex", alignItems: "center", width: "100%", minWidth: 0 } }, buttons[0], popup));
		}

		/* ---- 使用趋势折线图（echarts） ----
		 * 左轴 token 三序列：总输入 / 缓存命中（浅色面积）/ 输出；右轴费用（红色虚线）。
		 * 时间轴连续铺满窗口（无数据日期补零，由 trend memo 保证）。
		 */

		/** 趋势图序列：左轴 token（新增输入/缓存命中/输出，独立渐变面积），右轴按 metric 切换（费用/请求次数/平均TPS）。 */
		function trendSeries(metric) {
			return [
				{ key: "input", label: t("trend.series.input"), color: "#1a73e8", axis: "token", stack: true },
				{ key: "cacheRead", label: t("trend.series.cacheRead"), color: "#8e4ec6", axis: "token", stack: true },
				{ key: "output", label: t("trend.series.output"), color: "#34a853", axis: "token", stack: true },
			].concat(metric === "cost"
				? [{ key: "cost", label: t("trend.series.cost"), color: "#e5484d", axis: "cost", dashed: true }]
				: metric === "tps"
					// 琥珀：沿用原「平均TTFT」线的颜色，与统计卡平均 TPS 卡同色（卡片与图表同色语言）
					? [{ key: "tps", label: t("trend.series.tps"), color: "#e8910c", axis: "cost" }]
					// 默认（含 requests 与未知值兜底）
					: [{ key: "requests", label: t("trend.series.requests"), color: "#20a5ba", axis: "cost" }]);
		}

		/** hex 颜色加透明度 → rgba()（渐变填充用）。 */
		function alpha(hex, a) {
			var n = parseInt(hex.slice(1), 16);
			return "rgba(" + (n >> 16) + "," + ((n >> 8) & 255) + "," + (n & 255) + "," + a + ")";
		}

		/** 垂直渐变填充描述（ECharts 对象字面量形式，无需 echarts 全局）：上饱和 → 下透明。 */
		function gradientArea(color, top, bottom) {
			return {
				type: "linear", x: 0, y: 0, x2: 0, y2: 1,
				colorStops: [
					{ offset: 0, color: alpha(color, top === undefined ? 0.65 : top) },
					{ offset: 1, color: alpha(color, bottom === undefined ? 0.06 : bottom) },
				],
			};
		}

		/** 轴刻度紧凑 token 格式：中文 万/亿（最多 1 位小数）；英文 K/M/B。 */
		function fmtAxisTokens(n) {
			if (typeof n !== "number" || !isFinite(n) || n <= 0) return "0";
			var trim = function (v) { return v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10); };
			if (LANG === "en") {
				if (n >= 1e9) return trim(n / 1e9) + "B";
				if (n >= 1e6) return trim(n / 1e6) + "M";
				if (n >= 1e3) return trim(n / 1e3) + "K";
				return String(Math.round(n));
			}
			if (n >= 1e8) return trim(n / 1e8) + t("unit.hundredMillion").trim();
			if (n >= 1e4) return trim(n / 1e4) + t("unit.tenThousand").trim();
			return String(Math.round(n));
		}

		/** 右轴成本刻度：中文 ¥ + 自适应精度（× 汇率）；英文 $ + 自适应精度（不换算）。 */
		function fmtAxisUsd(n) {
			if (typeof n !== "number" || !isFinite(n) || n <= 0) return LANG === "en" ? "$0" : "¥0";
			if (LANG === "en") return "$" + (n >= 100 ? String(Math.round(n)) : String(Math.round(n * 100) / 100));
			var c = n * USDUCNY_RATE;
			return "¥" + (c >= 100 ? String(Math.round(c)) : String(Math.round(c * 100) / 100));
		}

		/** 右轴 TPS 刻度：tok/s，整数（桶级加权值，个位精度足够）。 */
		function fmtAxisTps(n) {
			if (typeof n !== "number" || !isFinite(n) || n <= 0) return "0";
			return String(Math.round(n));
		}

		/** TPS tooltip 值：整数 + 单位。 */
		function fmtTps(n) {
			if (typeof n !== "number" || !isFinite(n) || n <= 0) return "0 tok/s";
			return String(Math.round(n)) + " tok/s";
		}

		/* ---- 使用趋势折线图（echarts） ----
		 * echarts 随插件分发（lib/util/echarts.min.js），经 Host 路由 /token-monitor/echarts.min.js
		 * 懒加载（只在用量页签挂载时拉一次，localhost 秒载）；平滑折线、双 Y 轴、
		 * axis 十字 tooltip、图例点击显隐均为库内置能力。
		 */

		var echartsPromise = null;
		/** 懒加载 echarts 全局（只注入一次 <script>；失败清空缓存允许下次重试）。 */
		function loadEcharts() {
			if (window.echarts) return Promise.resolve(window.echarts);
			if (echartsPromise) return echartsPromise;
			echartsPromise = new Promise(function (resolve, reject) {
				var s = document.createElement("script");
				s.src = "/token-monitor/echarts.min.js";
				s.onload = function () {
					if (window.echarts) resolve(window.echarts);
					else { echartsPromise = null; reject(new Error("echarts 全局缺失")); }
				};
				s.onerror = function () { echartsPromise = null; reject(new Error("echarts 脚本加载失败")); };
				document.head.appendChild(s);
			});
			return echartsPromise;
		}

		/** 解析 CSS 变量为具体色值（echarts 配置不接受 var()，主题切换后重挂载即刷新）。 */
		function cssVar(name, fallback) {
			var v = "";
			try { v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); } catch (_e) { }
			return v || fallback;
		}

		/** 图表 tooltip 主题基底：深浅外观自适应（菜单背景 + 边框 + 主文字色全走主题变量），
		 *  confine 防溢出卡片；圆角阴影与系统菜单同风格。各图 Object.assign 覆盖 trigger/formatter。 */
		function baseTooltip() {
			return {
				confine: true,
				backgroundColor: cssVar("--dsw-specific-menu", isDark() ? "#2d333b" : "#ffffff"),
				borderColor: cssVar("--dsw-alias-border-l2", "rgba(128,128,128,0.25)"),
				textStyle: { color: cssVar("--dsw-alias-label-primary", isDark() ? "#e6e6e6" : "#1a1a1a"), fontSize: 11 },
				extraCssText: MENU_SURFACE_CSS + "border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,0.18);padding:6px 10px;line-height:18px;",
			};
		}
		/** tooltip 头部（日期/区间/供应商名）：灰白（深色）/ 中灰（浅色）+ 加粗。 */
		function tooltipHead(text) {
			var c = isDark() ? "#c9ced4" : cssVar("--dsw-alias-label-secondary", "#5a626c");
			return '<div style="color:' + c + ';font-size:11px;font-weight:600;margin-bottom:2px">' + text + '</div>';
		}
		/** tooltip 色块：统一圆角小方块（趋势/柱图同款，替代 ECharts 默认圆点）。 */
		function tooltipSwatch(color) {
			return '<span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:' + color + ';margin-right:4px"></span>';
		}

		/** 从元素向上找第一个非透明的计算背景色（任何主题/皮肤下的"真背景"）。
		 *  用于热力图格子缝隙色：缝隙 = 背景 → 像素级融入，不猜变量名/层级。 */
		function computedBg(el) {
			var node = el;
			while (node && node !== document.documentElement) {
				try {
					var bg = getComputedStyle(node).backgroundColor;
					if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") return bg;
				} catch (_e) { /* 忽略 */ }
				node = node.parentElement;
			}
			return isDark() ? "#1a1a1a" : "#ffffff";
		}

		/**
		 * 桶区间标签：桶标签是"结束时刻"（如 15:30），给定间隔 step 分钟反推起始
		 * （15:00~15:30）。支持 "HH:MM" 与跨天 "MM-DD HH:MM" 两种格式；
		 * 起始跨天回绕时自动换日期前缀，保持可读。
		 */
		function trendRangeLabel(label, stepMin) {
			if (!stepMin) return String(label);
			var m = /^(?:(\d{2})-(\d{2})\s+)?(\d{2}):(\d{2})$/.exec(String(label));
			if (!m) return String(label);
			var pad = function (x) { return String(x).padStart(2, "0"); };
			var fmt = function (d) {
				var hhmm = pad(d.getHours()) + ":" + pad(d.getMinutes());
				var today = new Date();
				if (d.getDate() !== today.getDate() || d.getMonth() !== today.getMonth()) {
					return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + hhmm;
				}
				return hhmm;
			};
			// 结束时刻：有日期前缀用它，否则按今天解析
			var end = m[1]
				? new Date(new Date().getFullYear(), +m[1] - 1, +m[2], +m[3], +m[4])
				: new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate(), +m[3], +m[4]);
			var start = new Date(end.getTime() - stepMin * 60000);
			return fmt(start) + "~" + fmt(end);
		}

		/** 趋势图 option：token 序列走左轴，右轴按 metric 切换（费用/请求次数/平均TPS）。 */
/** compact = 手机：图例更紧凑、X 轴标签防重叠，图表区更省空间。 */
function buildTrendOption(data, metric, compact) {
			var axisColor = cssVar("--dsw-alias-label-tertiary", "#9aa0a6");
			var gridColor = cssVar("--dsw-alias-border-l1", "rgba(128,128,128,0.18)");
			// 单点数据显示圆点：折线至少要 2 个点才画得出来，只有 1 个点时若也隐藏圆点，
			// 图上就完全空白（y 轴却按该点值缩放，看着像"有刻度的空图"）。多点仍是只留线条与渐变面积。
			var showSymbol = data.length < 2;
			var rightFmt = metric === "cost" ? fmtAxisUsd : (metric === "tps" ? fmtAxisTps : fmtAxisTokens);
			// seriesName → 序列 key（语言无关判断：seriesName 随语言变化，key 稳定）
			var seriesKeyOf = {};
			var seriesList = trendSeries(metric);
			for (var si = 0; si < seriesList.length; si++) seriesKeyOf[seriesList[si].label] = seriesList[si].key;
			// 桶刻度 → tooltip 区间：全部窗口的周聚合桶带 range 字段（"MM-DD~MM-DD"）；
			// 当天/按天的桶没有 range，仍走 trendRangeLabel 原逻辑
			var rangeOf = {};
			for (var ri = 0; ri < data.length; ri++) {
				if (data[ri] && data[ri].range) rangeOf[data[ri].day] = data[ri].range;
			}
			// 桶间隔（分钟）：UsageView 在当天窗口把服务端 step 附在数组上；tooltip 头部显示区间
			var stepMin = data.step || 0;
			return {
				animationDuration: 300,
				// containLabel: 轴标签宽度计入 grid，窗口窄时标签也不会被裁掉
				grid: { left: 12, right: 12, top: 16, bottom: 34, containLabel: true },
	legend: {
		icon: "diamond",
		itemWidth: compact ? 8 : 10, itemHeight: compact ? 8 : 10,
		itemGap: compact ? 8 : 16,
		bottom: 0,
		textStyle: { fontSize: compact ? 10 : 11, color: axisColor },
	},
	tooltip: Object.assign(baseTooltip(), {
		trigger: "axis",
		// 手指按在图上时吸附到最近的刻度，不用精确点到数据点
		axisPointer: { snap: true },
					formatter: function (params) {
						if (!params || !params.length) return "";
						// 头部：聚合桶（周/月）用 range 显示区间；否则有 step 显示桶区间（15:00~15:30），否则原样刻度
						var headText = rangeOf[params[0].axisValue] || trendRangeLabel(params[0].axisValue, stepMin);
						var lines = [tooltipHead(headText)];
						var total = 0;
						for (var i = 0; i < params.length; i++) {
							var p = params[i];
							var key = seriesKeyOf[p.seriesName] || p.seriesName;
							var v = key === "cost" ? fmtCny(p.value)
								: key === "tps" ? fmtTps(p.value)
									: fmtTokens(p.value);
							// 色块统一自绘圆角块（替代 ECharts 默认圆点 marker）
							lines.push("<div>" + tooltipSwatch(p.color) + " " + p.seriesName + "：" + v + "</div>");
							// 合计只累加左轴 token 序列（右轴 metric 不计）
							var def = seriesList[p.seriesIndex];
							if (def && def.axis === "token") total += p.value || 0;
						}
						lines.push('<div style="border-top:1px solid ' + cssVar("--dsw-alias-border-l2", "rgba(128,128,128,0.25)") + ';margin-top:4px;padding-top:4px">'
							+ t("trend.tooltipTotal") + "：" + fmtTokens(total) + "</div>");
						return lines.join("");
					},
				}),
				xAxis: {
					type: "category", boundaryGap: false,
					data: data.map(function (d) { return d.day; }),
					// 小时序号（"1h"~"24h"）原样显示；
					// 月桶（"全部"跨度 >180 天时按月聚合，key = YYYY-MM）**保留年份**——
					// 只显示 MM 时跨年分不清是哪年哪月；日/周桶（YYYY-MM-DD）仍截掉年份。
		axisLabel: {
			fontSize: 10, color: axisColor,
			// 窄屏 + 30 天窗口时日期标签会自动跳着显示，不再叠在一起
			hideOverlap: true,
						formatter: function (v) {
							var s = String(v);
							if (!/^\d{4}-\d{2}/.test(s)) return s;
							if (s.length === 7) return s;
							return s.slice(5);
						},
					},
					axisLine: { lineStyle: { color: gridColor, type: "solid" } },
					axisTick: { show: false },
				},
				yAxis: [
					{
						type: "value",
						axisLabel: { fontSize: 10, color: axisColor, formatter: fmtAxisTokens },
						axisLine: { show: true, lineStyle: { color: gridColor, type: "solid" } },
						axisTick: { show: true, lineStyle: { color: gridColor } },
						splitLine: { lineStyle: { color: gridColor, type: "dashed" } },
					},
					{
						type: "value", position: "right",
						axisLabel: { fontSize: 10, color: axisColor, formatter: rightFmt },
						axisLine: { show: true, lineStyle: { color: gridColor } },
						axisTick: { show: true, lineStyle: { color: gridColor } },
						splitLine: { show: false },
					},
				],
				series: trendSeries(metric).map(function (s) {
					var item = {
						name: s.label, type: "line", smooth: true,
						showSymbol: showSymbol, symbolSize: 5,
						lineStyle: { width: 1, color: s.color, type: s.dashed ? "dashed" : "solid" },
						itemStyle: { color: s.color },
						emphasis: { focus: "series" },
						yAxisIndex: s.axis === "cost" ? 1 : 0,
						data: data.map(function (d) { return d[s.key] || 0; }),
					};
					// token 序列：独立渐变面积（不堆叠——缓存命中占 99% 时堆叠会把小构成压成细线；
					// 各从 0 起、半透明叠加，三层都可见）；右轴 metric 也带浅渐变面积
					if (s.stack) {
						item.areaStyle = { color: gradientArea(s.color) };
					} else {
						item.areaStyle = { color: gradientArea(s.color, 0.4, 0.04) };
					}
					return item;
				}),
			};
		}

		/** 通用 echarts 容器：懒加载、init 一次、option 变化 setOption、容器缩放 resize、卸载 dispose。
		 *  props: option（echarts option 对象）、serialized（数据序列化串，作为刷新依赖）、height。 */
		function EChart(props) {
			var boxRef = React.useRef(null);
			var chartRef = React.useRef(null);
			var _st = React.useState("loading"), st = _st[0], setSt = _st[1];

			React.useEffect(function () {
				if (!props.option) return;
				var disposed = false;
				var ro = null;
				loadEcharts().then(function (echarts) {
					if (disposed || !boxRef.current) return;
					var chart = chartRef.current;
					if (!chart) {
						chart = echarts.init(boxRef.current, null, { renderer: "svg" });
						chartRef.current = chart;
					}
					// notMerge：全量替换，避免图例点击隐藏等交互状态跨刷新残留
					chart.setOption(props.option, { notMerge: true });
					// 事件透传（旭日图节点点击下钻等）；每次 option 刷新重绑，避免重复监听
					if (props.onClick) {
						chart.off("click");
						chart.on("click", props.onClick);
					}
					setSt("ready");
					if (typeof ResizeObserver !== "undefined") {
						ro = new ResizeObserver(function () { chart.resize(); });
						ro.observe(boxRef.current);
					}
				}).catch(function () { if (!disposed) setSt("error"); });
				return function () { disposed = true; if (ro) ro.disconnect(); };
			}, [props.serialized]);

			// 组件卸载时销毁 echarts 实例（与数据 effect 分离，避免数据刷新误销毁）
			React.useEffect(function () {
				return function () {
					if (chartRef.current) { chartRef.current.dispose(); chartRef.current = null; }
				};
			}, []);

			return h("div", null,
				h("div", { ref: boxRef, style: { width: "100%", height: (props.height || 300) + "px" } }),
				st === "loading" ? h("div", { style: S.muted }, t("chart.loading")) : null,
				st === "error" ? h("div", { style: S.muted }, t("chart.loadFailed")) : null);
		}

		/** 使用趋势：折线图（右轴指标默认平均TPS，与页签首位一致）。 */
		function DailyTrend(props) {
			// 空态/加载态：手机居中 + 上下留白，不再像表格里挤着的一行
			var mutedS = mobile ? Object.assign({}, S.muted, { textAlign: "center", padding: "16px 0", fontSize: "11px" }) : S.muted;
			var _m = React.useState("tps"), metric = _m[0], setMetric = _m[1];
			// 外观切换时重算 option（tooltip 配色/轴色随主题）
			var _themeRev = React.useState(0), themeRev = _themeRev[0], setThemeRev = _themeRev[1];
			React.useEffect(function () {
				function onTheme() { setThemeRev(function (v) { return v + 1; }); }
				window.addEventListener("token-monitor:theme-change", onTheme);
				return function () { window.removeEventListener("token-monitor:theme-change", onTheme); };
			}, []);
			var data = props.data || [];
			// serialized 含 LANG：语言切换时重建 option（图例/标签随语言刷新）；
			// step（桶间隔）单独取——数组附加属性 JSON 序列化时会丢，须显式纳入依赖
			var stepMin = data.step || 0;
			// dark 编入 serialized：外观切换时 themeRev 触发渲染 → isDark() 变 → serialized 变
			// → EChart 依赖 serialized 重建（tooltip 配色/轴色即时跟随主题）
			var mobile = !!(props && props.mobile);
			var serialized = JSON.stringify({ d: data, m: metric, l: LANG, s: stepMin, dark: isDark(), mobile: mobile });
			var option = React.useMemo(function () {
				return data.length ? buildTrendOption(data, metric, mobile) : null;
			}, [serialized, themeRev]);
			if (!data.length) return h("div", { style: mutedS }, t("usage.noWindowData"));
			var TABS = [["tps", t("trend.series.tps")], ["requests", t("trend.series.requests")], ["cost", t("trend.series.cost")]];
			return h("div", null,
				// 标题行：仿柱状图——标题 + 说明 + 右侧右轴切换按钮
				h("div", { style: { display: "flex", alignItems: "center", gap: "2px" } },
					h("div", { style: S.usageCardTitle }, t("trend.title")),
					// 手机：说明文案隐藏，给右侧切换按钮腾空间
					!mobile
						? h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" } }, t("trend.note"))
						: null,
					h("span", { style: { flex: 1 } }),
					h("div", { style: { display: "inline-flex", gap: "4px" } },
			TABS.map(function (t) {
				var active = t[0] === metric;
				// 手机：按钮与字号一起缩小，三个标签才挤得进标题行
				var tabStyle = mobile
					? Object.assign({}, S.windowBtn, { padding: "2px 6px", fontSize: "10px", lineHeight: "16px", borderRadius: "5px" })
					: S.windowBtn;
				return h("button", {
					key: t[0], type: "button", className: "tm-window-btn",
					style: active ? Object.assign({}, tabStyle, S.windowBtnActive) : tabStyle,
								onMouseDown: function (e) { e.preventDefault(); },
								onClick: function () { setMetric(t[0]); },
							}, t[1]);
						}))),
				h(EChart, { option: option, serialized: serialized, height: mobile ? 200 : 300 }));
		}

		/* ---- 消耗分布柱状图：X=供应商、按模型分柱；左轴 token 消耗，右轴费用/次数可切 ---- */

		/** 颜色变浅：与白色按比例混合（ratio 0.5 = 浅一半）。 */
		function lighten(hex, ratio) {
			var n = parseInt(hex.slice(1), 16);
			var r = n >> 16, g = (n >> 8) & 255, b = n & 255;
			var mix = function (c) { return Math.round(c + (255 - c) * ratio); };
			var to2 = function (c) { return c.toString(16).padStart(2, "0"); };
			return "#" + to2(mix(r)) + to2(mix(g)) + to2(mix(b));
		}

		/**
		 * 厂商基础色由映射登记表下发（服务端 `VENDORS[].color`）。
		 *
		 * 配色原则（在登记表里维护）：**每个厂商一个独立色相**，不用"同色相 + 明暗"来区分；
		 * 唯一保留的蓝色是 DeepSeek 主色。**中转站 / 聚合平台 `color: null`**——它们转发
		 * 别家模型，占了色系会和真厂商撞色；这类 vendor 自动走「按模型取色」：
		 * 柱内每个模型颜色不同，且优先沿用它所属厂商的颜色。
		 *
		 * 模型色只用于左柱（token 堆叠），右柱功能色（请求次数青/费用红）左右分离不冲突。 */
		var MODEL_BAR_PALETTE = ["#1a73e8", "#8e4ec6", "#34a853", "#e8910c", "#0d9488", "#6f42c1", "#20a5ba", "#5c7cfa"];

		/** vendor → 登记表里的基础色；未登记/中转站（color:null）返回 null。 */
		function colorOfVendor(vendor) {
			var v = REGISTRY.vendors[vendor];
			return (v && v.color) || null;
		}

		/** vendor → 基础色：登记表优先；未配置的从调色板哈希取（同名永远同色）。 */
		function vendorColor(vendor) {
			var fixed = colorOfVendor(vendor);
			if (fixed) return fixed;
			var hash = 0;
			var s = String(vendor || "unknown");
			for (var i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) | 0;
			return MODEL_BAR_PALETTE[Math.abs(hash) % MODEL_BAR_PALETTE.length];
		}

		/**
		 * 模型取色：vendor 基础色 + shade 变浅（0=最深，1=最白）。
		 * shade 由调用方按 token 消耗降序排名提供（token 最多 = 0 最深，最少 = 最大浅）。
		 */
		function modelBarColor(vendor, shade) {
			return lighten(vendorColor(vendor), typeof shade === "number" ? Math.min(0.85, Math.max(0, shade)) : 0.3);
		}

		/** 右柱指标色：三者都在原实心色的基础上做「统一减淡」——
		 *  同一个减淡系数把三根柱一起变浅，避免各自调深浅后互相不协调。
		 *  LIGHTEN_TO_WHITE 是向白色混合的比例（0=原色，1=纯白）；
		 *  0.18 的观感：明显比原色浅一档，但仍能压住坐标轴。
		 *  想整体更浅/更深只动这一个数字。 */
		var METRIC_BAR_LIGHTEN = 0.18;
		/** hex → 向白色混合后的 rgba 字符串。 */
		function lightenHex(hex, toWhite) {
			var n = parseInt(hex.slice(1), 16);
			var ch = function (shift) {
				var c = (n >> shift) & 255;
				return Math.round(c + (255 - c) * toWhite);
			};
			return "rgb(" + ch(16) + "," + ch(8) + "," + ch(0) + ")";
		}
		var METRIC_BAR_COLOR = {
			cost: lightenHex("#e5484d", METRIC_BAR_LIGHTEN),
			requests: lightenHex("#20a5ba", METRIC_BAR_LIGHTEN),
			tps: lightenHex("#e8910c", METRIC_BAR_LIGHTEN),
		};

		/** 堆叠柱状图 option：每供应商两根柱——左柱按模型堆叠 token（左轴），右柱合计指标（右轴）。 */
/** compact = 手机：图例挪到顶部，给柱子下方的供应商名留出空间。 */
		function buildModelBarsOption(data, metric, compact) {
			var axisColor = cssVar("--dsw-alias-label-tertiary", "#9aa0a6");
			var gridColor = cssVar("--dsw-alias-border-l1", "rgba(128,128,128,0.18)");
			// 右柱指标：请求次数 / 预估费用 / 平均 TPS（三者共用一根右柱，按 metric 切换）
			var rightFmt = metric === "cost" ? fmtAxisUsd : (metric === "tps" ? fmtAxisTps : fmtAxisTokens);
			var rightLabel = metric === "cost" ? t("trend.series.cost")
				: metric === "tps" ? t("trend.series.tps")
				: t("trend.series.requests");
			var rightKey = metric === "cost" ? "cost" : (metric === "tps" ? "tps" : "requests");
			var series = [];
			// 左柱按段着色，规则两条：
			//  1. **厂商柱**（登记表里的 vendor 带 color）：厂商基础色 + 本柱内 token 降序排名取深浅
			//     —— 柱内同族，用得越多越深。
			//  2. **中转站柱**（登记表里 color 为 null）：每个模型用自己的颜色——优先沿用它在厂商柱里的颜色
			//     （跨柱同色），没有对应厂商柱时按模型名哈希取调色板色（同模型永远同色）。
			//     这样一根中转站柱子里的多个模型颜色明显不同，也不会和真厂商撞色。
			var vendorRank = {}; // vendor -> { arr: [model 降序], model: rank }
			for (var vk in data.tokens) {
				var arr = Object.keys(data.tokens[vk]).sort(function (a, b) {
					return (data.tokens[vk][b] || 0) - (data.tokens[vk][a] || 0);
				});
				vendorRank[vk] = { arr: arr };
				for (var vi2 = 0; vi2 < arr.length; vi2++) vendorRank[vk][arr[vi2]] = vi2;
			}
			/** 厂商柱内的段色：基础色 + 该 vendor 内排名形成的深浅。 */
			function vendorShadeColor(vendor, m) {
				var info = vendorRank[vendor];
				var rank = info && info[m] !== undefined ? info[m] : 0;
				var total = info ? info.arr.length : 1;
				var shade = total > 1 ? (rank / (total - 1)) * 0.7 : 0;
				return modelBarColor(vendor, shade);
			}
			/** 不在色系表里的（中转站 / 未知）模型兜底色：按模型名哈希，同模型永远同色。 */
			function modelHashColor(m) {
				var hash = 0;
				var s = String(m || "unknown");
				for (var hi = 0; hi < s.length; hi++) hash = (hash * 31 + s.charCodeAt(hi)) | 0;
				return lighten(MODEL_BAR_PALETTE[Math.abs(hash) % MODEL_BAR_PALETTE.length], 0.25);
			}
			// 先从厂商柱收集"模型 → 颜色"（中转站柱优先沿用）
			var modelColorFromVendor = {};
			for (var pv in data.tokens) {
				if (!colorOfVendor(pv)) continue;
				for (var pm in data.tokens[pv]) modelColorFromVendor[pm] = vendorShadeColor(pv, pm);
			}
			/** (vendor, model) → 段色。 */
			function segmentColor(vendor, m) {
				if (colorOfVendor(vendor)) return vendorShadeColor(vendor, m);
				return modelColorFromVendor[m] || modelHashColor(m);
			}
			/** 图例色：与柱内段色同源。 */
			function legendColor(m) {
				return modelColorFromVendor[m] || modelHashColor(m);
			}
			for (var i = 0; i < data.models.length; i++) {
				(function (mi) {
					var m = data.models[mi];
					series.push({
						name: m, type: "bar", stack: "tokens", yAxisIndex: 0, barMaxWidth: 36,
						// 逐段求值：params.name = 该段所在柱的 vendor id
						itemStyle: { color: function (params) { return segmentColor(params.name, m); } },
						data: data.providers.map(function (p) { return (data.tokens[p] && data.tokens[p][m]) || 0; }),
					});
				})(i);
			}
			// 右柱：供应商合计指标（stack=metric）；费用红、次数青蓝、平均 TPS 浅琥珀（见 METRIC_BAR_COLOR）
			series.push({
				name: rightLabel, type: "bar", stack: "metric", yAxisIndex: 1, barMaxWidth: 36,
				itemStyle: { color: METRIC_BAR_COLOR[rightKey] || METRIC_BAR_COLOR.requests },
				data: data.providers.map(function (p) { return data.metricTotals[p] || 0; }),
			});
			return {
				animationDuration: 300,
				grid: compact
					? { left: 8, right: 8, top: 10, bottom: 46, containLabel: true }
					: { left: 12, right: 12, top: 16, bottom: 34, containLabel: true },
				legend: {
					icon: "roundRect",
					itemWidth: compact ? 9 : 12, itemHeight: compact ? 9 : 12,
					itemGap: compact ? 8 : 14,
					// 图例仍在底部；手机把 bottom 留白加大，供应商名与图例各占一行不重叠
					bottom: 0, type: "scroll",
					textStyle: { fontSize: compact ? 10 : 11, color: axisColor },
					// 图例顺序用服务端 legendModels（组内按用量降序）；柱子堆叠顺序仍用 models（字母序）。
					// 右柱指标这一项必须**显式给色块**：不写 itemStyle 时依赖 ECharts 从 series 推断，
					// 推断失败就会显示成默认灰块，与柱子（红/青蓝/琥珀）对不上，切换指标时也不跟。
					data: (data.legendModels || data.models).map(function (m) {
						return { name: m, itemStyle: { color: legendColor(m) } };
					}).concat([{ name: rightLabel, itemStyle: { color: METRIC_BAR_COLOR[rightKey] || METRIC_BAR_COLOR.requests } }]),
				},
				tooltip: Object.assign(baseTooltip(), {
					trigger: "axis",
					axisPointer: { type: "shadow" },
					formatter: function (params) {
						if (!params || !params.length) return "";
						// params[0].name = 该柱的 vendor id（xAxis data 用原始 id，标签层映射展示名）
						var vendorId = params[0].name;
						var lines = [tooltipHead(providerLabel(vendorId))];
						// 完整模型构成（含被 Top8 归入"其他"的模型）：vendorModels[vendor] = [{model, tokens}]
						var vms = data.vendorModels && data.vendorModels[vendorId];
						var sumTokens = 0;
						if (vms && vms.length) {
							for (var vi = 0; vi < vms.length; vi++) {
								// 色块与柱内段一致：厂商柱用厂商色系，中转站柱用模型自身颜色
								var mName = vms[vi].model;
								lines.push("<div>" + tooltipSwatch(segmentColor(vendorId, mName))
									+ mName + "：" + fmtTokens(vms[vi].tokens) + "</div>");
								sumTokens += vms[vi].tokens || 0;
							}
						}
						// 右侧合计指标（费用 / 请求次数 / 平均 TPS）
						for (var i = 0; i < params.length; i++) {
							var p = params[i];
							if (p.seriesName === rightLabel) {
								var rv = rightKey === "cost" ? fmtCny(p.value)
									: rightKey === "tps" ? fmtTps(p.value)
									: p.value + t("prov.times");
								lines.push("<div>" + tooltipSwatch(p.color) + " " + p.seriesName + "：" + rv + "</div>");
								break;
							}
						}
						// 累计行放最底（与趋势图同序）：该供应商柱内全部模型 token 之和
						if (vms && vms.length) {
							lines.push('<div style="border-top:1px solid ' + cssVar("--dsw-alias-border-l2", "rgba(128,128,128,0.25)") + ';margin-top:4px;padding-top:4px">'
								+ t("bars.tooltipTotal") + "：" + fmtTokens(sumTokens) + "</div>");
						}
						return lines.join("");
					},
				}),
				xAxis: {
					// 数据层是供应商 vendor id（tooltip 据此查 vendorModels），标签层映射展示名
					type: "category", data: data.providers,
					axisLabel: { fontSize: compact ? 10 : 11, color: axisColor, formatter: providerLabel, interval: 0 },
					axisLine: { lineStyle: { color: gridColor } },
					axisTick: { show: false },
				},
				yAxis: [
					{
						type: "value",
						axisLabel: { fontSize: 10, color: axisColor, formatter: fmtAxisTokens },
						axisLine: { show: true, lineStyle: { color: gridColor } },
						axisTick: { show: true, lineStyle: { color: gridColor } },
						splitLine: { lineStyle: { color: gridColor, type: "dashed" } },
					},
					{
						type: "value", position: "right",
						axisLabel: { fontSize: 10, color: axisColor, formatter: rightFmt },
						axisLine: { show: true, lineStyle: { color: gridColor } },
						axisTick: { show: true, lineStyle: { color: gridColor } },
						splitLine: { show: false },
					},
				],
				series: series,
			};
		}

		/** 消耗分布卡：X=供应商、按模型分组柱；左轴 token，右轴 费用/请求次数 切换。
		 *  聚合（供应商排序/模型 Top8/矩阵）已由服务端完成，这里只按 metric 选右轴合计。 */
function ModelBarsView(props) {
	// 空态/加载态：手机居中 + 上下留白，不再像表格里挤着的一行
	var mutedS = mobile ? Object.assign({}, S.muted, { textAlign: "center", padding: "16px 0", fontSize: "11px" }) : S.muted;
	var mobile = !!(props && props.mobile);
	// 默认指标与趋势图一致：平均 TPS（页签顺序也是 TPS → 请求次数 → 费用）
			var _m = React.useState("tps"), metric = _m[0], setMetric = _m[1];
			// 外观切换时重算 option（tooltip 配色/轴色随主题）
			var _themeRev = React.useState(0), themeRev = _themeRev[0], setThemeRev = _themeRev[1];
			React.useEffect(function () {
				function onTheme() { setThemeRev(function (v) { return v + 1; }); }
				window.addEventListener("token-monitor:theme-change", onTheme);
				return function () { window.removeEventListener("token-monitor:theme-change", onTheme); };
			}, []);

			var src = props.data || {};
			var data = React.useMemo(function () {
				if (!src.providers || !src.providers.length) return null;
				var metricTotals = {};
				var pick = metric === "cost" ? src.costs
					: metric === "tps" ? src.tps
					: src.requests;
				for (var i = 0; i < src.providers.length; i++) {
					var p = src.providers[i];
					metricTotals[p] = (pick && pick[p]) || 0;
				}
				return {
					providers: src.providers, models: src.models, tokens: src.tokens || {},
					metricTotals: metricTotals, vendorModels: src.vendorModels,
					modelVendor: src.modelVendor, legendModels: src.legendModels,
					modelLabels: src.modelLabels, vendorLabels: src.vendorLabels,
				};
			}, [src, metric]);

	var serialized = JSON.stringify({ d: data, m: metric, l: LANG, dark: isDark(), mobile: mobile });
			var option = React.useMemo(function () {
				return data && data.providers.length ? buildModelBarsOption(data, metric, mobile) : null;
			}, [serialized, themeRev]);

			if (!data || !data.providers.length) return h("div", { style: mutedS }, t("usage.noWindowData"));

			var TABS = [["tps", t("trend.series.tps")], ["requests", t("trend.series.requests")], ["cost", t("trend.series.cost")]];
			// 根用 Fragment：标题/图表直接成为外层 usageCard 的 flex 子项，间距统一由卡片
			// gap 管——与排行/请求记录面板同一结构，避免标题到内容的间距口径不一。
			return h(React.Fragment, null,
		// 手机：标题与说明间距和热力图一致（gap 0 + 说明左移 2px）
		h("div", { style: mobile ? Object.assign({}, S.panelTitleRow, { gap: "0px" }) : S.panelTitleRow },
			h("div", { style: S.usageCardTitle }, t("prov.title")),
			// 手机：说明整段去掉
			!mobile
				? h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" } }, t("prov.note"))
				: null,
					h("span", { style: { flex: 1 } }),
					h("div", { style: { display: "inline-flex", gap: "4px" } },
			TABS.map(function (t) {
				var active = t[0] === metric;
				// 手机：按钮与字号一起缩小
				var tabStyle = mobile
					? Object.assign({}, S.windowBtn, { padding: "2px 6px", fontSize: "10px", lineHeight: "16px", borderRadius: "5px" })
					: S.windowBtn;
				return h("button", {
					key: t[0], type: "button", className: "tm-window-btn",
					style: active ? Object.assign({}, tabStyle, S.windowBtnActive) : tabStyle,
					onMouseDown: function (e) { e.preventDefault(); },
					onClick: function () { setMetric(t[0]); },
				}, t[1]);
						}))),
				// 手机：供应商多时柱子会被压扁——给每个供应商留最小宽度，整图横向滚动
				mobile
					? h("div", { className: "tm-bars-scroll", style: { overflowX: "auto", overflowY: "hidden" } },
						h("div", { style: { width: Math.max(320, data.providers.length * 94 + 48) + "px" } },
							h(EChart, { option: option, serialized: serialized, height: 200 })))
					: h(EChart, { option: option, serialized: serialized, height: 320 }));
		}

		/* ---- 消耗热力（GitHub 日历风：每格一天，色深=当天 Token 消耗） ---- */

		/** 两色线性插值（t 0→1），供色阶生成。 */
		function mixHex(c1, c2, t) {
			var a = parseInt(c1.slice(1), 16), b = parseInt(c2.slice(1), 16);
			var ch = function (shift) {
				return Math.round(((a >> shift) & 255) + (((b >> shift) & 255) - ((a >> shift) & 255)) * t);
			};
			var to2 = function (c) { return c.toString(16).padStart(2, "0"); };
			return "#" + to2(ch(16)) + to2(ch(8)) + to2(ch(0));
		}

		/** 热力图色板（零值 + 非零 5 档）：浅色"多=更深"，深色"多=更亮"（GitHub 深色同款）。
		 *  分位数分桶不变，仅按外观切换色板。 */
		var HEAT_COLORS_LIGHT = (function () {
			var arr = ["#ebedf0"]; // 零值浅灰
			for (var i = 0; i < 5; i++) arr.push(mixHex("#c9d6fe", "#3964fe", i / 4));
			return arr;
		})();
		var HEAT_COLORS_DARK = [
			"#2d333b",
			// 低端哑蓝不发光 → 高端深饱和蓝；最高档与次高档之间留明显跳差
			"#9fb0ea", "#8aa1f2", "#7493fa", "#5e85fc", "#2547e0",
		];
		function heatColors() { return isDark() ? HEAT_COLORS_DARK : HEAT_COLORS_LIGHT; }

		/** 日历热力图 option：calendar 坐标 + heatmap 系列，piecewise 六级（0 + 5）。
		 *  分桶走 GitHub 式分位数：非零天按 token 排序，阈值取 20/40/60/80% 位置值，
		 *  每档约 20% 活跃天——峰值只是普通成员，全年节奏恒定可见。
		 *  bgColor：格子缝隙色（= 容器真背景，由调用方实测传入）。
		 *  cell：格子边长（调用方按容器可用宽度 ÷ 周数算出，宽高同值）。
		 *    ⚠️ 实测（ECharts 5.6 + SSR 验证）：只要 option 给了 calendar 的 left/top，
		 *    ECharts 会把对应方向的 cellSize 当 "auto" 处理——格子尺寸完全由**容器尺寸**
		 *    反算（宽 = (容器宽−left−right)/周数，高 = (容器高−top−bottom)/7）。
		 *    所以"格子是否正方形"真正取决于**容器高度**：调用方必须传
		 *    height = cell×7 + top + bottom；cellSize 只作表意（同值传入，防未来语义变化）。 */
		function buildCalendarOption(agg, bgColor, cell, compact) {
			var dayList = agg.dayList, byDay = agg.byDay;
			var axisColor = cssVar("--dsw-alias-label-tertiary", "#9aa0a6");
			// 分位数阈值：非零值升序，20/40/60/80% 位置
			var vals = [];
			for (var day in byDay) {
				var t0 = byDay[day].tokens || 0;
				if (t0 > 0) vals.push(t0);
			}
			vals.sort(function (a, b) { return a - b; });
			var qOf = function (p) {
				return vals.length ? vals[Math.min(vals.length - 1, Math.floor(vals.length * p))] : 1;
			};
			var t1 = qOf(0.2), t2 = qOf(0.4), t3 = qOf(0.6), t4 = qOf(0.8);
			var HC = heatColors();
			return {
				animationDuration: 0,
				tooltip: Object.assign(baseTooltip(), {
					formatter: function (p) {
						var d = p.data[2] || {};
						return p.data[0] + " · " + (d.requests || 0) + t("prov.times") + " · " + fmtTokens(p.data[1]);
					},
				}),
				visualMap: {
					show: false, type: "piecewise", dimension: 1,
					pieces: [
						{ value: 0, color: HC[0] },
						{ gt: 0, lte: t1, color: HC[1] },
						{ gt: t1, lte: t2, color: HC[2] },
						{ gt: t2, lte: t3, color: HC[3] },
						{ gt: t3, lte: t4, color: HC[4] },
						{ gt: t4, color: HC[5] },
					],
				},
				calendar: {
					// 手机：左右留白收紧，格子铺满，两端不留空
					top: compact ? 22 : 26,
					left: compact ? 26 : 44,
					right: compact ? 6 : 12,
					bottom: compact ? 2 : 4,
					// 宽高同值；实际尺寸由容器决定（见本函数头注释），故高度必须按
					// cell×7 + top + bottom 传，否则宽高各算各的 → 格子变形
					cellSize: [cell, cell],
					range: [agg.rangeStart, agg.rangeEnd],
					orient: "horizontal",
					splitLine: { show: false },
					itemStyle: {
						// 底层日格子的填充与描边都 = 容器真背景（实测）：
						// 线条真身是默认浅色填充从系列 rect 边缘透出，不是边框——两层都盖成背景色才融入
						color: bgColor || cssVar("--dsw-alias-bg-base", isDark() ? "#1a1a1a" : "#ffffff"),
						borderColor: bgColor || cssVar("--dsw-alias-bg-base", isDark() ? "#1a1a1a" : "#ffffff"),
						borderWidth: 2,
					},
					dayLabel: { nameMap: [t("heat.day0"), t("heat.day1"), t("heat.day2"), t("heat.day3"), t("heat.day4"), t("heat.day5"), t("heat.day6")], fontSize: compact ? 9 : 10, color: axisColor, firstDay: 1 },
					monthLabel: {
						fontSize: compact ? 9 : 10, color: axisColor,
						// 补周末跨月的那个月份标签隐藏（如尾部跨进 2026-09 时不显示它）
						formatter: function (info) {
							var mm = String((info && (info.MM !== undefined ? info.MM : info.M)) || "").padStart(2, "0");
							var ym = info && info.yyyy !== undefined ? info.yyyy + "-" + mm : mm;
							// 手机只看近半年：月份标签省略年份，只显示月份（中文带「月」）
							var mmNum = parseInt(mm, 10);
							// 头部补齐跨进的上月、尾部补齐跨进的下月：标签都隐藏
							if (ym === agg.overflowYM || ym === agg.leadingYM) return "";
							if (compact) return mmNum > 0 ? String(mmNum) + (LANG === "zh" ? "月" : "") : "";
							return ym;
						},
					},
					yearLabel: { show: false },
				},
				series: [{
					type: "heatmap", coordinateSystem: "calendar",
					// 圆角要加在系列上：格子由 heatmap 系列绘制，calendar 的 itemStyle 只管底层背景
					itemStyle: { borderRadius: 2 },
					data: dayList.map(function (day) {
						var d = byDay[day];
						return [day, d ? d.tokens : 0, { requests: d ? d.requests : 0 }];
					}),
				}],
			};
		}

		/** 消耗热力卡：近 365 天，不受筛选条件影响。
		 *  按天聚合与日期序列已由服务端完成（/usage/calendar），这里只消费渲染。 */
		function CalendarHeatmap(props) {
			// 服务端返回 { byDay, dayList, maxTok, rangeStart, rangeEnd, overflowYM, leadingYM }
			var agg = props.rows || { byDay: {}, dayList: [], maxTok: 0, rangeStart: "", rangeEnd: "", overflowYM: "", leadingYM: "" };
			var mobile = !!(props && props.mobile);
			// 手机只看最近 6 个月（≈26 周）：格子从 ~6.6px 放大到 ~13px，一屏能看清；桌面仍看一整年。
		var viewAgg = React.useMemo(function () {
			if (!mobile) return agg;
			// 以 dayList 末尾为准切 182 天（≈26 周）：比"rangeEnd - 181 天"更稳，
			// 服务端 rangeEnd 缺失/格式异常时也不会退回一整年。
			var days = agg.dayList || [];
			if (!days.length) return agg;
			var start = days.length > 182 ? days[days.length - 182] : days[0];
			var endMs = Date.parse(agg.rangeEnd);
			if (!isFinite(endMs) || localDay(endMs) < start) {
				endMs = Date.parse(days[days.length - 1] + "T00:00:00");
			}
			var byDay = {};
			var maxTok = 0;
			var dayList = [];
				for (var i = 0; i < agg.dayList.length; i += 1) {
					var d = agg.dayList[i];
					if (d < start) continue;
					dayList.push(d);
					if (agg.byDay[d]) {
						byDay[d] = agg.byDay[d];
						maxTok = Math.max(maxTok, agg.byDay[d].tokens || 0);
					}
				}
			return Object.assign({}, agg, {
				byDay: byDay, dayList: dayList, maxTok: maxTok,
				rangeStart: start,
				rangeEnd: isFinite(endMs) ? localDay(endMs) : agg.rangeEnd,
			});
		}, [mobile, agg]);

			// 外观切换（theme/change）时重算色板：浅色/深色两套热力色
			var _themeRev = React.useState(0), themeRev = _themeRev[0], setThemeRev = _themeRev[1];
			React.useEffect(function () {
				function onTheme() { setThemeRev(function (v) { return v + 1; }); }
				window.addEventListener("token-monitor:theme-change", onTheme);
				return function () { window.removeEventListener("token-monitor:theme-change", onTheme); };
			}, []);

			// 容器可用宽度：格子边长由它反算（ECharts 忽略 cellSize，按容器布局——
			// 见 buildCalendarOption 头注释的实测结论）。
			var boxRef = React.useRef(null);
			var _cw = React.useState(0), boxW = _cw[0], setBoxW = _cw[1];
			React.useEffect(function () {
				var el = boxRef.current;
				if (!el) return undefined;
				setBoxW(el.clientWidth || 0);
				if (typeof ResizeObserver === "undefined") return undefined;
				var ro = new ResizeObserver(function (entries) {
					var w = entries[0] && entries[0].contentRect ? entries[0].contentRect.width : el.clientWidth;
					setBoxW(function (prev) { return Math.abs(prev - w) < 0.5 ? prev : w; });
				});
				ro.observe(el);
				return function () { ro.disconnect(); };
			}, []);

			// 周数：range 含首尾，按 7 天/列（calendar horizontal 布局）
			var weeks = React.useMemo(function () {
				var s = Date.parse(viewAgg.rangeStart), e = Date.parse(viewAgg.rangeEnd);
				if (!isFinite(s) || !isFinite(e) || e < s) return 53;
				// 与日历的「周一起始」对齐：范围首日不是周一时，左边会多出半列，
				// 不补这一列按 26 列算格子宽度就会偏大，末尾留白。
				var days = Math.round((e - s) / 86400000) + 1;
				var lead = (new Date(s).getDay() + 6) % 7;   // 周一=0 … 周日=6
				return Math.max(1, Math.ceil((days + lead) / 7));
			}, [viewAgg.rangeStart, viewAgg.rangeEnd]);

			// 格子缝隙色：渲染期同步取（主题令牌优先），不再走 state+effect 实测——
			// 那条路径会在切主题时晚一帧，表现为"间隙闪一下"，详见 heatGapColor 的注释。
			var bg = heatGapColor(boxRef.current);

			// 布局：cell 由容器宽度反算，**图表高度必须 = cell×7 + top + bottom**——
			// 这是让格子成为正方形的唯一开关（ECharts 宽高两个方向各自按容器反算，
			// 高度不配合就一宽一高，必然变形）。
			//  · 常态：内层 100% 宽，格子随容器拉伸（与折线/柱状图一致，不留横向空白）；
			//  · 超窄（cell < 6）：锁下限，内层固定宽 + 横向滚动，保证可读。
			// 不再设上限：侧栏收起 / 宽屏时容器变宽，格子跟着变大、卡片变高，
			// 而不是把图表锁成固定宽再居中（那会在两侧留下对称空白）。
			// 手机：左右留白与 buildCalendarOption 的 calendar.left/right 保持一致，否则格子算宽与画宽不符、两端留白
			var CAL_L = mobile ? 26 : 44, CAL_R = mobile ? 6 : 12;
			var CAL_T = mobile ? 22 : 26, CAL_B = mobile ? 2 : 4, CELL_MIN = 6;
			var layout = React.useMemo(function () {
				if (!boxW) return { cell: 12, height: 12 * 7 + CAL_T + CAL_B, innerW: 0, scroll: false };
				var cell = (boxW - CAL_L - CAL_R) / weeks;
				if (cell < CELL_MIN) {
					return { cell: CELL_MIN, height: CELL_MIN * 7 + CAL_T + CAL_B, innerW: weeks * CELL_MIN + CAL_L + CAL_R, scroll: true };
				}
				return { cell: cell, height: Math.round(cell * 7 + CAL_T + CAL_B), innerW: 0, scroll: false };
				}, [boxW, weeks, mobile]);

			var serialized = JSON.stringify({ b: viewAgg.byDay, l: LANG, d: isDark(), g: bg, c: layout.cell });
			var option = React.useMemo(function () {
						return buildCalendarOption(viewAgg, bg, layout.cell, mobile);
			}, [serialized, themeRev]);

			var legendColors = heatColors();

			return h("div", null,
				h("div", { style: { display: "flex", alignItems: "center", gap: mobile ? "0px" : "2px" } },
					h("div", { style: S.usageCardTitle }, t("heat.title")),
					h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", marginLeft: mobile ? "-2px" : undefined } },
						t(mobile ? "heat.noteMobile" : "heat.note")),
					h("span", { style: { flex: 1 } }),
					// GitHub 风 少→多 图例
					h("span", { style: { display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "10px", color: "var(--dsw-alias-label-tertiary)" } },
						t("heat.low"),
						legendColors.map(function (c, i) {
							return h("span", { key: i, style: { width: "10px", height: "10px", borderRadius: "2px", background: c } });
						}),
						t("heat.high"))),
				// 内层：常态 100% 自适应；上限/下限时才固定宽度（居中或滚动）
				h("div", { ref: boxRef, style: layout.scroll ? { overflowX: "auto" } : undefined },
					h("div", { style: layout.innerW
						? { width: layout.innerW + "px", margin: layout.scroll ? undefined : "0 auto" }
						: undefined },
						h(EChart, { option: option, serialized: serialized, height: layout.height }))));
		}

		/** 时间列格式：完整 yyyy-MM-dd HH:mm:ss。 */
		function fmtRecordTime(ms) {
			var d = new Date(ms);
			var pad = function (x) { return String(x).padStart(2, "0"); };
			return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate())
				+ " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
		}

		/** 通用分页条（请求记录 / 使用排行共用）：左总条数 + 页码序列（缺口 …）+
		 *  上/下页箭头 + 跳页输入 + 每页条数下拉 + 跳转按钮；样式与请求记录原分页一致。 */
		function Pager(props) {
			var page = props.page;
			var totalPages = props.totalPages;
			var pageSize = props.pageSize;
	// 手机：分页整排收紧（24px 高 / 10px 字号），放不下时自动折行
	var mobile = !!props.mobile;
	// dense：再收紧一档（使用排行这类列少的面板用，避免分页比表格还显眼）
	var dense = !!props.dense;
	var btnStyle = mobile
		? Object.assign({}, S.windowBtn, {
			minWidth: dense ? "20px" : "24px",
			height: dense ? "20px" : "24px",
			padding: dense ? "1px 3px" : "2px 4px",
			boxSizing: "border-box", fontSize: "10px", flex: "0 0 auto",
		})
				: Object.assign({}, S.windowBtn, { minWidth: "26px", height: "26px", padding: "3px 6px", boxSizing: "border-box" });
			var _goto = React.useState(""), gotoVal = _goto[0], setGoto = _goto[1];
			var _gotoErr = React.useState(false), gotoErr = _gotoErr[0], setGotoErr = _gotoErr[1];

			// 页码序列：首页 1-3、当前页附近、末页 3 个，缺口用 …（1 2 3 … 169 170 171 风格）。
			// 首三位也以 totalPages 为上界——总页数不足时绝不显示不存在的页码
			// （曾硬编码 {1,2,3}，1~2 页数据也会多出假页码）。
			function pageItems() {
				var set = {};
				for (var i = 1; i <= 3 && i <= totalPages; i++) set[i] = 1;
				for (var d = -1; d <= 1; d++) {
					var p = page + d;
					if (p >= 1 && p <= totalPages) set[p] = 1;
				}
				for (var t = totalPages - 2; t <= totalPages; t++) if (t >= 1) set[t] = 1;
				var nums = Object.keys(set).map(Number).sort(function (a, b) { return a - b; });
				var items = [];
				var prev = 0;
				for (var i = 0; i < nums.length; i++) {
					if (prev && nums[i] - prev > 1) items.push("…");
					items.push(nums[i]);
					prev = nums[i];
				}
		// 手机：默认只显示「1 … N」；dense（使用排行）再加上当前页 → 「1 2 … N」
		if (mobile) {
			if (totalPages <= 2) {
				var simple = [];
				for (var si = 1; si <= totalPages; si += 1) simple.push(si);
				return simple;
			}
			if (dense) {
				// 首页附近显示「1 2 … N」，翻到中间显示「1 … M … N」，
				// 末页附近显示「1 … N-1 N」——始终保留当前页。
				var raw = [1, page, totalPages];
				if (page <= 2) raw.push(2);
				if (page >= totalPages - 1) raw.push(totalPages - 1);
				var nodes = raw.filter(function (v, i, arr) {
					return arr.indexOf(v) === i && v >= 1 && v <= totalPages;
				}).sort(function (a, b) { return a - b; });
				var out = [];
				for (var ni = 0; ni < nodes.length; ni += 1) {
					if (ni > 0 && nodes[ni] - nodes[ni - 1] > 1) out.push("…");
					out.push(nodes[ni]);
				}
				return out;
			}
			return [1, "…", totalPages];
		}
				return items;
			}

			// 校验：只允许输入数字；跳转时页码必须存在于 1..totalPages，否则红框提示不跳转
			function jump() {
				var n = parseInt(gotoVal, 10);
				if (gotoVal !== "" && isFinite(n) && n >= 1 && n <= totalPages) {
					props.onPage(n);
					setGoto("");
					setGotoErr(false);
				} else {
					setGotoErr(true);
				}
			}

			// 上间距 = 卡片 gap(8px) + 此处 4px = 12px，与卡片底部 padding(12px) 相等——
			// 分页在卡内上下呼吸量一致（用户 2026-10-15 要求"与距离底部保持一致"）
return h("div", { style: { display: "flex", alignItems: "center", gap: mobile ? (dense ? "3px" : "4px") : "6px", rowGap: "4px", flexWrap: "nowrap", fontSize: mobile ? "10px" : "11px", color: "var(--dsw-alias-label-tertiary)", marginTop: "4px" } },
				props.totalText ? h("span", null, props.totalText) : null,
				h("span", { style: { flex: 1 } }),
				h("button", {
					type: "button",
					// inline-flex 下高度由内容撑：文字按钮 26px（行高18+padding6+border2），
					// svg 只有 10px，必须显式给 26px 才能与页码按钮等高；
					// box-sizing 固定 border-box，整排（箭头/页码/输入/下拉/跳转）统一 26px
					style: btnStyle,
					disabled: page <= 1,
					onMouseDown: function (e) { e.preventDefault(); },
					onClick: function () { props.onPage(Math.max(1, page - 1)); },
				}, h("svg", {
					width: "6", height: "10", viewBox: "0 0 6 10",
					fill: "none", stroke: "currentColor", strokeWidth: "1.5",
					strokeLinecap: "round", strokeLinejoin: "round",
				}, h("path", { d: "M5 1L1 5l4 4" }))),
				pageItems().map(function (item, i) {
					if (item === "…") return h("span", { key: "e" + i }, "…");
					var active = item === page;
					return h("button", {
						key: item, type: "button",
						// 页码按钮也固定 minWidth + 26px（border-box），与箭头/输入/下拉/跳转整排等高
						style: active
							? Object.assign({}, btnStyle, S.windowBtnActive)
							: btnStyle,
						onMouseDown: function (e) { e.preventDefault(); },
						onClick: function () { props.onPage(item); },
					}, String(item));
				}),
				h("button", {
					type: "button",
					style: btnStyle,
					disabled: page >= totalPages,
					onMouseDown: function (e) { e.preventDefault(); },
					onClick: function () { props.onPage(Math.min(totalPages, page + 1)); },
				}, h("svg", {
					width: "6", height: "10", viewBox: "0 0 6 10",
					fill: "none", stroke: "currentColor", strokeWidth: "1.5",
					strokeLinecap: "round", strokeLinejoin: "round",
				}, h("path", { d: "M1 1l4 4-4 4" }))),
				mobile ? null : h("input", {
					// windowBtn 默认左右 padding 10px，44px 定宽下内容区仅剩 ~22px，
					// "页码"两个 12px 汉字放不下被裁——收窄为 6px（内容区 ~30px），占位与数字完整显示
					style: Object.assign({}, S.windowBtn, { width: "44px", padding: "3px 6px", textAlign: "center", outline: "none" },
						gotoErr ? { borderColor: PALETTE.error, color: PALETTE.error } : {}),
					placeholder: t("rec.pagePlaceholder"),
					value: gotoVal,
					onChange: function (e) {
						setGoto(e.target.value.replace(/\D/g, ""));
						setGotoErr(false);
					},
					onKeyDown: function (e) { if (e.key === "Enter") jump(); },
				}),
				h(FilterSelect, {
					options: [
						{ id: "5", label: "5" },
						{ id: "10", label: "10" },
						{ id: "20", label: "20" },
						{ id: "50", label: "50" },
						{ id: "100", label: "100" },
					],
					value: pageSize,
					buttonText: t("rec.perPage", { n: pageSize }),
					placeholder: t("rec.perPagePlaceholder"),
					// 与分页按钮同尺寸（手机 24px / 10px 字号）
					style: btnStyle,
					minWidth: mobile ? "58px" : "76px",
					onChange: function (v) { props.onPageSize(v || "10"); },
				}),
				mobile ? null : h("button", {
					type: "button", style: S.windowBtn,
					onMouseDown: function (e) { e.preventDefault(); },
					onClick: jump,
				}, t("rec.go")));
		}

		/**
		 * 请求记录卡的分页数据缓存（模块级，跨"页签切走再切回"的重挂载）。
		 * 为什么需要：请求记录现在是页签面板，切走即卸载、组件内的 data 状态随之丢失，
		 * 切回重新请求 → 先渲染"加载中…"再出表，屏幕会闪一下；而供应商统计/使用排行的
		 * 数据来自父组件 state（dist/rank），卸载不丢，所以那两块不闪。
		 * 失效时机：UsageView 的 refreshKey 自增（手动刷新 / 导入 / 删除 CC 或 DSH 数据）
		 * 与筛选条件变化（由父组件重挂载整个卡片，见 key 的用法）。
		 */
		var requestRecordsCache = { key: null, page: 1, pageSize: "10", data: null, err: null };

		/** 请求记录卡：分页明细表（每页 10 条，时间倒序）。 */
		function RequestRecords(props) {
			// 空态/加载态：手机居中 + 上下留白，不再像表格里挤着的一行
			var mutedS = props.mobile ? Object.assign({}, S.muted, { textAlign: "center", padding: "16px 0", fontSize: "11px" }) : S.muted;
			// 初始化即取缓存：重挂载后首帧就有数据，不出现"加载中…"的闪烁；
			// 同时恢复页码/每页条数，避免切回来看到"加载中"与跳回第 1 页。
			var cached = requestRecordsCache.key === props.refreshKey && requestRecordsCache.data
				? requestRecordsCache : null;
			var _page = React.useState(cached ? cached.page : 1), page = _page[0], setPage = _page[1];
			var _size = React.useState(cached ? cached.pageSize : (props.mobile ? "5" : "10")), pageSize = _size[0], setPageSize = _size[1];
			var _data = React.useState(cached ? cached.data : null), data = _data[0], setData = _data[1];
			var _err = React.useState(cached ? cached.err : null), err = _err[0], setErr = _err[1];

			// refreshKey：父组件（UsageView）在刷新/导入/删除后自增 —— 缓存随之失效并重新拉取。
			// refreshKey 变化时清缓存：否则初始化若恰好命中旧 key 会把过期数据当首帧。
			React.useEffect(function () {
				if (requestRecordsCache.key !== props.refreshKey) {
					requestRecordsCache = { key: props.refreshKey, page: 1, pageSize: props.mobile ? "5" : "10", data: null, err: null };
				}
			}, [props.refreshKey]);

			// 拉取后写回缓存（失败也写：切回来至少还看得见上次的错误文案，而不是空屏）
			React.useEffect(function () {
				var disposed = false;
				fetch("/token-monitor/usage/requests?page=" + page + "&size=" + pageSize, { headers: { accept: "application/json" } })
					.then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
					.then(function (j) {
						if (disposed || !j || !j.ok) return;
						setData(j.data);
						requestRecordsCache.data = j.data;
						requestRecordsCache.err = null;
					})
					.catch(function (e) {
						if (disposed) return;
						var msg = String((e && e.message) || e);
						setErr(msg);
						requestRecordsCache.err = msg;
					});
				return function () { disposed = true; };
			}, [page, pageSize, props.refreshKey]);

			// 页码/每页条数写回缓存（切走再切回时原样恢复）
			React.useEffect(function () {
				requestRecordsCache.page = page;
				requestRecordsCache.pageSize = pageSize;
			}, [page, pageSize]);

			var sizeNum = Number(pageSize) || 10;
			var totalPages = data ? Math.max(1, Math.ceil(data.total / sizeNum)) : 1;

			var columns = [
				{ key: "created_at", label: t("rec.col.time"), width: "12%", render: function (r) { return fmtRecordTime(r.created_at); } },
				{ key: "title", label: t("rec.col.session"), width: "15%", align: "left", render: function (r) { return r.title || "—"; } },
				{ key: "model", label: t("rec.col.model"), width: "11%", align: "left" },
				{ key: "input_tokens", label: t("rec.col.input"), width: "7.5%", render: function (r) { return fmtTokens(r.input_tokens); } },
				{ key: "output_tokens", label: t("rec.col.output"), width: "7.5%", render: function (r) { return fmtTokens(r.output_tokens); } },
				{ key: "cache_read_tokens", label: t("rec.col.cacheRead"), width: "7.5%", render: function (r) { return fmtTokens(r.cache_read_tokens); } },
				{ key: "cost_usd", label: t("rec.col.cost"), width: "7.5%", render: function (r) { return r.cost_usd == null ? "—" : fmtCny(r.cost_usd); } },
				{ key: "tps", label: t("rec.col.tps"), width: "7.5%", render: function (r) { return r.duration_ms != null && r.duration_ms > 0 ? fmtTps((r.output_tokens || 0) * 1000 / r.duration_ms) : "—"; } },
				{ key: "client", label: t("rec.col.client"), width: "7.5%", render: function (r) { return clientLabel(r.client); } },
				{ key: "provider", label: t("rec.col.provider"), width: "10%", render: function (r) { return providerLabel(r.provider); } },
				{ key: "source", label: t("rec.col.source"), width: "7%", render: function (r) { return r.source === "dsh-logs" ? t("rec.sourceDsh") : r.source; } },

			];

				// 手机：7 列（时间/模型/新增输入/输出/缓存读/费用/TPS）
				if (props.mobile) {
					var keep = {
						created_at: "24%", model: "20%",
						input_tokens: "10%", output_tokens: "10%", cache_read_tokens: "12%",
						cost_usd: "12%", tps: "12%",
					};
					columns = columns.filter(function (c) { return keep[c.key]; }).map(function (c) {
						return Object.assign({}, c, { width: keep[c.key] });
					});
				}


			// 根用 Fragment：标题/表格/分页直接成为外层 usageCard 的 flex 子项，间距统一由
			// 卡片 gap 管——与排行/供应商统计面板同一结构（间距口径唯一的根源修复）。
			return h(React.Fragment, null,
				h("div", { style: props.mobile ? Object.assign({}, S.panelTitleRow, { gap: "0px" }) : S.panelTitleRow },
					h("div", { style: S.usageCardTitle }, t("rec.title")),
					data
						? h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", marginLeft: props.mobile ? "-2px" : undefined } },
							t(props.mobile ? "note.noFilter" : "rec.note"))
						: null),
				err ? h("div", { style: S.error }, t("usage.loadFailed")) : null,
				!data && !err ? h("div", { style: mutedS }, t("usage.loading")) : null,
				data && data.rows.length
					? h(UsageTable, { columns: columns, rows: data.rows, mobile: props.mobile, mobileMinWidth: "520px" })
					: (data ? h("div", { style: mutedS }, t("usage.noRecords")) : null),
				data
					? h(Pager, {
						totalText: t("usage.totalRecords", { n: data.total }),
							mobile: props.mobile,
							dense: props.mobile,
						page: page,
						totalPages: totalPages,
						pageSize: pageSize,
						onPage: setPage,
						onPageSize: function (v) { setPageSize(v || "10"); setPage(1); },
					})
					: null);
		}
		/** 使用排行表：按 模型/供应商/客户端 三维度聚合（服务端已算好，props.data 一次含三维度），
		 *  切维度零请求；首维占首列，其余两维在尾部，位置随模式互换。 */
		function RankTable(props) {
			// 空态/加载态：手机居中 + 上下留白，不再像表格里挤着的一行
			var mutedS = props.mobile ? Object.assign({}, S.muted, { textAlign: "center", padding: "16px 0", fontSize: "11px" }) : S.muted;
			var dim = props.dim;
			// 服务端返回 { model: [...], provider: [...], client: [...] }，每行含 name + 用量 + models/providers/clients 集合
			var rows = (props.data && props.data[dim]) || [];

			// 排行自身分页（同请求记录的分页条）：维度切换时回到第 1 页。
			var _pg = React.useState(1), page = _pg[0], setPage = _pg[1];
			var _ps = React.useState(props.mobile ? "5" : "10"), pageSize = _ps[0], setPageSize = _ps[1];
			React.useEffect(function () { setPage(1); }, [dim]);
			var sizeNum = Number(pageSize) || 10;
			var totalPages = Math.max(1, Math.ceil(rows.length / sizeNum));
			var cur = page > totalPages ? totalPages : page;
			var pageRows = rows.slice((cur - 1) * sizeNum, cur * sizeNum);

			var METRIC_COLS = [
				{ key: "tokens", label: t("rank.totalTokens"), width: "8.9%", render: function (r) { return fmtTokens((r.input_tokens || 0) + (r.output_tokens || 0) + (r.cache_read_tokens || 0) + (r.cache_write_tokens || 0)); } },
				{ key: "requests", label: t("rank.requests"), width: "8.9%", render: function (r) { return fmtTokens(r.requests); } },
				{ key: "cost_usd", label: t("rank.cost"), width: "8.9%", render: function (r) { return fmtCny(r.cost_usd); } },
				{ key: "input_tokens", label: t("rank.col.input"), width: "8.9%", render: function (r) { return fmtTokens(r.input_tokens); } },
				{ key: "output_tokens", label: t("rank.col.output"), width: "8.9%", render: function (r) { return fmtTokens(r.output_tokens); } },
				{ key: "cache_read_tokens", label: t("rank.col.cacheRead"), width: "8.9%", render: function (r) { return fmtTokens(r.cache_read_tokens); } },
				{ key: "tps", label: t("rank.col.tps"), width: "8.9%", render: function (r) { return r.tps != null ? fmtTps(r.tps) : "—"; } },
			];
			var DIM_LABEL = { model: t("rank.col.model"), provider: t("rank.col.provider"), client: t("rank.col.client") };
			/** 维度名 → 展示名（数据层是 id，展示映射友好名）。 */
			var dimName = function (d, id) {
				// 模型维度展示 id（展示名暂不启用；要启用就取 REGISTRY.models[id].display 并走 regLabel）
				return d === "provider" ? providerLabel(id) : d === "client" ? clientLabel(id) : id;
			};
			/** 名称列截断：超 20 字符才截，显示 17 + "..." = 20 字符；≤20 原样。 */
			var trunc20 = function (s) {
				s = String(s);
				return s.length > 20 ? s.slice(0, 17) + "..." : s;
			};
			/** 名称列统一配置：截断显示 + title 全值。 */
			var nameCol = function (key, label, width) {
				return {
					key: key, label: label, width: width,
					render: function (r) { return trunc20(dimName(key, r.name)); },
					title: function (r) { return dimName(key, r.name); },
				};
			};
			/** 组合列：该组的模型/供应商/客户端 id 集合 → 展示名按"DSH 永远在前、其余首字母"排序拼接。
			 *  preMap（可选）：先对 id 集合做归并映射（如 providers → vendorOf 供应商归并）并去重，
			 *  供应商组合列用它把"提供方集合"显示为"供应商集合"（语义对齐列头）。 */
			var rank2 = function (x) { return x === "DSH" ? "0" : "1" + x; };
			var comboCol = function (key, label, width, labelFn, preMap) {
				var idsOf = function (r) {
					var ids = (r[key] || []).slice();
					if (!preMap) return ids;
					var seen = {};
					var out = [];
					for (var i = 0; i < ids.length; i++) {
						var v = preMap(ids[i]);
						if (!seen[v]) { seen[v] = true; out.push(v); }
					}
					return out;
				};
				var join = function (r) {
					return idsOf(r).sort(function (a, b) {
						return rank2(labelFn(a)).localeCompare(rank2(labelFn(b)));
					}).map(labelFn).join(" | ");
				};
				return {
					key: key, label: label, width: width,
					render: function (r) { return trunc20(join(r)); },
					title: function (r) { return join(r); },
				};
			};
			var cols = [nameCol(dim, DIM_LABEL[dim], "11%")].concat(METRIC_COLS);
			// 手机：只保留 4 列（名称 + 总消耗 + 费用 + 请求次数），组合列与其余指标不渲染
			if (props.mobile) {
				var keepRank = { tokens: "24%", cost_usd: "20%", requests: "20%" };
				cols = [nameCol(dim, DIM_LABEL[dim], "36%")].concat(METRIC_COLS.filter(function (c) { return keepRank[c.key]; })
					.map(function (c) { return Object.assign({}, c, { width: keepRank[c.key] }); }));
			} else if (dim === "model") {
				cols.push(comboCol("providers", t("rank.combo.providers"), "13.3%", providerLabel, vendorOf), comboCol("clients", t("rank.combo.clients"), "13.3%", clientLabel));
			} else if (dim === "provider") {
				cols.push(comboCol("models", t("rank.combo.models"), "13.3%", function (id) { return id; }), comboCol("clients", t("rank.combo.clients"), "13.3%", clientLabel));
			} else {
				cols.push(comboCol("providers", t("rank.combo.providers"), "13.3%", providerLabel, vendorOf), comboCol("models", t("rank.combo.models"), "13.3%", function (id) { return id; }));
			}

			return rows.length
				// Fragment：表格与分页直接成为外层 usageCard 的 flex 子项，间距由卡片 gap 统管
				// （与请求记录面板同一结构；Pager 不自带 margin，避免双机制叠加）
				? h(React.Fragment, null,
			h(UsageTable, { columns: cols, rows: pageRows, mobile: props.mobile, mobileMinWidth: "360px" }),
					h(Pager, {
						dense: props.mobile,
						totalText: t("rank.totalRows", { n: rows.length }),
							mobile: props.mobile,
						page: cur,
						totalPages: totalPages,
						pageSize: pageSize,
						onPage: setPage,
						onPageSize: function (v) { setPageSize(v || "10"); setPage(1); },
					}))
				: h("div", { style: mutedS }, t("rank.noData"));
		}

		/** 通用数据表：列定义 { key, label, render? }，右对齐数值列。
		 *  悬浮提示统一走全局 `data-tip` 委托层（与商标/徽标同一套气泡），不再自建浮层。 */
		function UsageTable(props) {
			var cols = props.columns || [];
			var rows = props.rows || [];
			var mobile = !!props.mobile;
			// 手机：字号 11px、单元格内边距收紧，5 列在窄屏也放得下
			var thStyle = mobile ? Object.assign({}, S.usageTh, { fontSize: "10px", padding: "3px 4px" }) : S.usageTh;
			var tdStyle = mobile ? Object.assign({}, S.usageTd, { fontSize: "11px", padding: "4px 4px", lineHeight: "16px" }) : S.usageTd;
		return h("div", { className: "tm-table-scroll", style: { overflowX: "auto" } },
				// tableLayout fixed：列宽由列定义（width）与均分剩余空间决定，翻页不跳动
				h("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: mobile ? "11px" : "12px", tableLayout: "fixed", minWidth: mobile ? (props.mobileMinWidth || "620px") : undefined } },
					h("thead", null, h("tr", null, cols.map(function (c, i) {
						return h("th", {
							key: c.key || i,
							// 默认：首列左对齐，其余右对齐（数值列）；c.align 可按列覆盖（如会话/模型要左对齐）
							style: Object.assign({}, thStyle, c.align ? { textAlign: c.align } : (i > 0 ? { textAlign: "right" } : {}), c.width ? { width: c.width } : {}),
						}, c.label);
					}))),
					h("tbody", null, rows.map(function (row, ri) {
						return h("tr", {
							key: row.key || ri,
							style: row.highlight ? { background: "rgba(128,128,128,0.14)" } : undefined,
						}, cols.map(function (c, ci) {
							var rendered = c.render ? c.render(row) : String(row[c.key] ?? "");
							// 单元格提示统一走全局 data-tip（与徽标/数据来源同一套气泡样式）；
							// 只有声明了 c.title 的长内容列才挂提示，短数值列不挂。
							var cellProps = c.title ? { "data-tip": c.title(row) } : null;
							return h("td", Object.assign({
								key: c.key || ci,
								style: Object.assign({}, tdStyle, c.align ? { textAlign: c.align } : (ci > 0 ? { textAlign: "right" } : {}),
									{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }),
							}, cellProps), rendered);
						}));
					}))));
		}

		/** 轻量下拉选择（用量页签筛选用）。options: [{id, label}]；value 空串 = "全部"。 */
		function FilterSelect(props) {
			var _o = React.useState(false), open = _o[0], setOpen = _o[1];
			var rootRef = React.useRef(null);

			React.useEffect(function () {
				if (!open) return undefined;
				var onPointerDown = function (e) {
					if (rootRef.current && e.target instanceof Node && !rootRef.current.contains(e.target)) setOpen(false);
				};
				var onKeyDown = function (e) {
					if (e.key === "Escape") {
						e.preventDefault();
						e.stopPropagation();
						setOpen(false);
					}
				};
				document.addEventListener("pointerdown", onPointerDown);
				document.addEventListener("keydown", onKeyDown);
				return function () {
					document.removeEventListener("pointerdown", onPointerDown);
					document.removeEventListener("keydown", onKeyDown);
				};
			}, [open]);

			var opts = props.options || [];
			var current = null;
			for (var i = 0; i < opts.length; i++) {
				if (opts[i].id === props.value) { current = opts[i]; break; }
			}
			var label = props.buttonText || (current ? current.label : (props.placeholder || t("filter.all")));
			var hasLabel = !!props.label;

			// 有 label 时：标题 + 下拉按钮共用一个边框（整体复合控件，按钮融入去自身边框）；
			// 无 label 时：按钮保持 windowBtn 原样
			var rootStyle = Object.assign({ position: "relative", display: "inline-flex", alignItems: "center" }, props.rootStyle || {});
			var btnStyle = Object.assign({}, props.style || S.windowBtn, {
				display: "inline-flex",
				minWidth: props.minWidth || "88px",
				justifyContent: "space-between",
				alignItems: "center",
			});
	// 手机：三个筛选各占等分（父级 filterRow 是 flex 行）
	if (props.mobile) {
		rootStyle.flex = "1 1 0";
		rootStyle.minWidth = 0;
		btnStyle.minWidth = 0;
		btnStyle.flex = "1 1 auto";
		// 标签与按钮的内边距一起收紧，保证「客户端 + 全部 + ⌄」在 1/3 宽里放得下
		btnStyle.padding = "3px 4px";
		// 与左侧标题同字号（否则标题 11px、选项 12px 看起来不齐）
		btnStyle.fontSize = "11px";
		btnStyle.lineHeight = "16px";
	}
			if (hasLabel) {
				rootStyle.border = "1px solid var(--dsw-alias-border-l2)";
				rootStyle.borderRadius = "6px";
				// 注意：不能用 overflow:hidden——会裁掉弹出的下拉菜单（菜单在控件边界外）
				btnStyle.border = 0;
				btnStyle.borderRadius = 0;
				btnStyle.background = "none";
			}

			return h("div", { ref: rootRef, style: rootStyle },
				hasLabel
					? h("span", {
						style: {
							fontSize: props.mobile ? "11px" : "12px",
							// 行高与按钮内文字一致（16px），标题才能与右侧值上下居中对齐
							lineHeight: props.mobile ? "16px" : "18px", whiteSpace: "nowrap",
							color: "var(--dsw-alias-label-secondary)",
							paddingLeft: props.mobile ? "6px" : "10px",
							paddingRight: props.mobile ? "4px" : "8px",
							// 标题与下拉之间竖分隔线，标签感
							borderRight: "1px solid var(--dsw-alias-border-l2)",
						},
					}, props.label)
					: null,
				h("button", {
					type: "button",
					style: btnStyle,
					"aria-expanded": open,
					"data-tip": props.placeholder,
					// 阻止鼠标点击聚焦，避免主题 :focus 边框变色（键盘 Tab 聚焦不受影响）
					onMouseDown: function (e) { e.preventDefault(); },
					onClick: function () { setOpen(function (v) { return !v; }); },
				},
					// 按钮文字上限：120px + 60px（长选项名多显示一点）；超出省略号截断
					h("span", { style: { maxWidth: "180px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, label),
					// SVG 细线 chevron：收起朝下 ∨、打开朝上 ∧；stroke 跟随 currentColor
					h("svg", {
						width: "10", height: "6", viewBox: "0 0 10 6",
						fill: "none", stroke: "currentColor", strokeWidth: "1.5",
						strokeLinecap: "round", strokeLinejoin: "round",
						style: { flex: "none", marginLeft: "8px" },
					}, h("path", { d: open ? "M1 5l4-4 4 4" : "M1 1l4 4 4-4" }))),
				open
					? h("ul", {
				// left: 0 对齐控件左缘；minWidth: 100% = 整个控件宽（含"客户端"标题，即按钮整体）；
				// 不加 right:0，长选项名可撑宽到 maxWidth 20rem
				// 手机：菜单最宽不超过视口，避免贴边被裁
				style: props.mobile
					? Object.assign({}, S.filterMenu, { maxWidth: "calc(100vw - 32px)" })
					: S.filterMenu,
						role: "listbox",
					},
						opts.map(function (o) {
							var active = o.id === props.value;
							return h("li", { key: o.id, role: "option", "aria-selected": active },
								h("button", {
									type: "button",
									// 手机：选项字号与标签/按钮统一 11px
									style: Object.assign(
										{},
										active ? Object.assign({}, S.filterItem, { background: "rgba(128,128,128,0.12)" }) : S.filterItem,
										props.mobile ? { fontSize: "11px", lineHeight: "16px", padding: "3px 8px" } : null,
									),
									onClick: function () { props.onChange(o.id); setOpen(false); },
								},
									h("span", { style: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, o.label),
									active ? h("span", { style: { flex: "none", color: PALETTE.success } }, "✓") : null));
						}))
					: null);
		}

/* ── 环境判定：手机 / 电脑 ──────────────────────────────────────────────
 * 0.3 起每个 Slot 组件的 props 上带 `useMobile()`（官方按 UA 判定，启动算一次）；
 * 0.2.2 及更早没有该 props，这里按官方同一套规则自算，结论一致：
 *   Android/iPhone/iPad/iPod 的 UA，或 MacIntel + 触屏（iPad）。
 *
 * 用途：决定走哪套布局。**当前两套样式完全相同**（先把骨架搭好：
 * DeviceGate → mobile 布尔 → usageLayoutStyles），移动端视觉差异化等指令再做。
 */
function computeMobileUA(nav) {
	try {
		if (!nav) return false;
		if (/Android|iPhone|iPad|iPod/i.test(String(nav.userAgent || ""))) return true;
		return nav.platform === "MacIntel" && nav.maxTouchPoints > 1;
	} catch (_e) { return false; }
}

var IS_MOBILE_UA = (typeof navigator !== "undefined") ? computeMobileUA(navigator) : false;

/* hooks 不能条件调用 → 有 useMobile 用官方口径，没有则用上面的 UA 结论。 */
function DeviceGate(props) {
	return (props && typeof props.useMobile === "function")
		? h(DeviceWithHook, props)
		: h(DeviceWithUA, props);
}
function DeviceWithHook(props) { return props.children(!!props.useMobile()); }
function DeviceWithUA(props) { return props.children(IS_MOBILE_UA); }

/** 用量页布局样式：目前手机与电脑返回同一份（S）；差异化时只改这里。 */
function usageLayoutStyles(mobile) {
	if (!mobile) {
		// 桌面：与改造前完全一致（筛选那一层 display:contents 等于不存在）
		return { usageRoot: S.usageRoot, usageHeader: S.usageHeader, filterRow: { display: "contents" }, spacer: { flex: 1 } };
	}
	// 手机：头部竖排三层 —— ①三个筛选等分 ②只有时间标签 ③日期 + 刷新
	return {
		usageRoot: Object.assign({}, S.usageRoot, {
			overflowX: "hidden",
			// 上/左右 10px；底部预留输入框高度 + 14px
			padding: "10px 10px calc(var(--dsh-composer-height, 152px) + 14px)",
		}),
		usageHeader: Object.assign({}, S.usageHeader, {
			// 两列网格：日期占第 1 列（自然宽），刷新在第 2 列；其余元素跨整行
			display: "grid",
			gridTemplateColumns: "1fr auto",
			alignItems: "center",
			gap: "6px",
		}),
		filterRow: { gridColumn: "1 / -1", order: 0, display: "flex", gap: "6px", alignItems: "center", minWidth: 0 },
		spacer: { display: "none" },
		focus: { gridColumn: "1 / -1", order: -1 },
	};
}

/** Slot 入口：读一次环境（手机 / 电脑）并向下传；布局与样式由 usageLayoutStyles 决定。 */
function UsageView(props) {
	return h(DeviceGate, { useMobile: props && props.useMobile }, function (mobile) {
		return h(UsageBody, { mobile: mobile });
	});
}

/** 「全部提供方」按钮的计数：多快照网关按展开后的上游条目计数。 */
function allProviderRowCount(providers) {
	var n = 0;
	for (var i = 0; i < (providers || []).length; i += 1) {
		var p = providers[i];
		n += (p && Array.isArray(p.snapshots) && p.snapshots.length > 1) ? p.snapshots.length : (p ? 1 : 0);
	}
	return n;
}

/** 主区"用量"数据面板（用量数据存储设计.md §8 终态：时间窗 + 大数字卡 + 趋势 + 排行 + 会话明细 + 费用）。 */
function UsageBody(props) {
	var mobile = !!(props && props.mobile);
	var layout = usageLayoutStyles(mobile);
	// 手机：卡片内边距与块间隙各收一档（标题到内容的距离跟着变短）
	var cardS = mobile ? Object.assign({}, S.usageCard, { padding: "10px", gap: "6px" }) : S.usageCard;
	// 手机：来源表表头 10px / 单元格 11px（与其它手机表格一致）
	var srcTh = mobile ? Object.assign({}, S.usageTh, { fontSize: "10px", padding: "3px 4px" }) : S.usageTh;
	var srcTd = mobile ? Object.assign({}, S.usageTd, { fontSize: "11px", padding: "4px 4px", lineHeight: "16px" }) : S.usageTd;
	var _days = React.useState(1), days = _days[0], setDays = _days[1];
			// 自定义区间：null = 未启用（跟随 days）；{ from, to } = 本地日期串（含首尾）。
			// 与 days 并存而不是把 days 改型：days 还被设置页默认值、聚焦快照、刷新事件共用。
			var _custom = React.useState(null), custom = _custom[0], setCustom = _custom[1];
			// 外观切换时重渲染（头部刷新按钮等按 isDark() 取色的元素）
			var _themeRev = React.useState(0), themeRev = _themeRev[0], setThemeRev = _themeRev[1];
			React.useEffect(function () {
				function onTheme() { setThemeRev(function (v) { return v + 1; }); }
				window.addEventListener("token-monitor:theme-change", onTheme);
				return function () { window.removeEventListener("token-monitor:theme-change", onTheme); };
			}, []);
			// 用户是否手动切过时间窗：手动切过则不再用插件设置覆盖
			var daysTouchedRef = React.useRef(false);
			// 初始时间窗跟随插件设置（overview.pluginSettings.defaultDays，默认当天=1）：
			// 挂载时拉一次 overview，用户未手动切换时用配置值初始化
			React.useEffect(function () {
				var disposed = false;
				fetch("/token-monitor/overview", { headers: { accept: "application/json" } })
					.then(function (r) { return r.ok ? r.json() : null; })
					.then(function (d) {
						if (!disposed && d && d.pluginSettings && d.pluginSettings.defaultDays !== undefined
							&& !daysTouchedRef.current) {
							setDays(normalizeDefaultDays(d.pluginSettings.defaultDays));
						}
					})
					.catch(function () {});
				return function () { disposed = true; };
			}, []);
			// 设置保存广播：用户未手动切过时间窗时，用量页立即采用新默认时间窗（实时感知）
			React.useEffect(function () {
				function onSaved() {
					var ps = overviewCache && overviewCache.pluginSettings;
					if (!daysTouchedRef.current && ps && ps.defaultDays !== undefined) {
						setDays(normalizeDefaultDays(ps.defaultDays));
					}
				}
				window.addEventListener("token-monitor:settings-saved", onSaved);
				return function () { window.removeEventListener("token-monitor:settings-saved", onSaved); };
			}, []);
			var _daily = React.useState(null), daily = _daily[0], setDaily = _daily[1];
			var _byModel = React.useState(null), byModel = _byModel[0], setByModel = _byModel[1];
			// 全量 byModel（仅时间窗，无筛选）：级联下拉选项的数据源
			var _byModelAll = React.useState(null), byModelAll = _byModelAll[0], setByModelAll = _byModelAll[1];
			// 历史全量图表数据（不受筛选条件影响，独立拉取，只挂一次 + 点刷新时重拉）：
			// rank=使用排行（服务端三维度聚合）、dist=消耗分布柱状图、calRows=年度热力图
			var _rank = React.useState(null), rank = _rank[0], setRank = _rank[1];
			var _dist = React.useState(null), dist = _dist[0], setDist = _dist[1];
			var _calRows = React.useState(null), calRows = _calRows[0], setCalRows = _calRows[1];
			// "当天"窗口的渲染就绪趋势数据（服务端封装，仅 days===1 时拉取）
			var _hourly = React.useState(null), hourly = _hourly[0], setHourly = _hourly[1];
			var _error = React.useState(null), error = _error[0], setError = _error[1];
			var _loading = React.useState(true), loading = _loading[0], setLoading = _loading[1];
			// 手动刷新中（静默加载，不闪页面）
			var _refreshing = React.useState(false), refreshing = _refreshing[0], setRefreshing = _refreshing[1];
			var _focus = React.useState(null), focus = _focus[0], setFocus = _focus[1];
			// 级联筛选：客户端（默认全部）→ 供应商 → 模型
			var _client = React.useState(""), client = _client[0], setClient = _client[1];
			var _provider = React.useState(""), provider = _provider[0], setProvider = _provider[1];
			var _model = React.useState(""), model = _model[0], setModel = _model[1];
			// 进入会话聚焦前的筛选快照（client/provider/model/days，关闭会话时全部还原）；
			// latestFiltersRef 供事件回调读"最新"筛选值（避免 useEffect([]) 闭包过期）
			var focusSnapshotRef = React.useRef(null);
			var latestFiltersRef = React.useRef({ client: "", provider: "", model: "", days: 1, custom: null, focus: null });
			latestFiltersRef.current = { client: client, provider: provider, model: model, days: days, custom: custom, focus: focus };
			// 使用排行维度：模型（默认）/ 供应商 / 客户端
			var _rankDim = React.useState("model"), rankDim = _rankDim[0], setRankDim = _rankDim[1];
			// 用量页视图页签：默认落在"供应商统计"（那里放趋势 + 热力 + 柱状图），
			// 统计卡常驻页签条之上，页签只切换下方的重内容面板。
			// 只做条件渲染、不隐藏容器——图表在隐藏容器里 init 会拿到 0×0，条件挂载天然避开；
			// 切走即卸载、EChart 的 cleanup 会 dispose，切回重新 init。
			var _vt = React.useState("records"), usageViewTab = _vt[0], setUsageViewTab = _vt[1];
			// 数据来源路径（页面底部"数据说明"展示用，服务端返回完整路径）
			var _sources = React.useState(null), sources = _sources[0], setSources = _sources[1];
			// 请求记录刷新信号：删除/导入 CC 数据后自增，驱动 RequestRecords 重拉
			var _recordsKey = React.useState(0), recordsKey = _recordsKey[0], setRecordsKey = _recordsKey[1];
			// 数据来源卡刷新信号：导入/删除/刷新成功后自增，驱动 /usage/sources 重拉。
			// 该卡原先只在挂载时拉一次（effect 依赖为空），于是导入完那两列（最近更新 /
			// 最近同步）和折叠健康告警都要刷页才更新——而它们正是"导入成没成"的直接证据。
			var _sourcesKey = React.useState(0), sourcesKey = _sourcesKey[0], setSourcesKey = _sourcesKey[1];
			// CC 数据操作状态：'importing' | 'deleting' | null（按钮禁用 + 文案反馈）
			var _ccBusy = React.useState(null), ccBusy = _ccBusy[0], setCcBusy = _ccBusy[1];
			// 操作结果提示：{ from: 'import'|'delete', ok, text, expiresAt }（成功/失败，4 秒自动消失）；null 不显示
			var _ccResult = React.useState(null), ccResult = _ccResult[0], setCcResult = _ccResult[1];
			// 倒计时剩余秒（显示"N s 后关闭"）；1s 心跳递减，0 时自动清除气泡
			var _ccResultLeft = React.useState(0), ccResultLeft = _ccResultLeft[0], setCcResultLeft = _ccResultLeft[1];
			var ccResultTimer = React.useRef(null);
			var ccResultTick = React.useRef(null);
			function showCcResult(from, ok, text) {
				setCcResult({ from: from, ok: ok, text: text, expiresAt: Date.now() + 4000 });
				setCcResultLeft(4);
				if (ccResultTimer.current) { clearTimeout(ccResultTimer.current); }
				if (ccResultTick.current) { clearInterval(ccResultTick.current); }
				ccResultTimer.current = setTimeout(function () {
					ccResultTimer.current = null;
					if (ccResultTick.current) { clearInterval(ccResultTick.current); ccResultTick.current = null; }
					setCcResult(null);
					setCcResultLeft(0);
				}, 4000);
				// 秒级心跳：剩余 = ceil((expiresAt - now)/1000)，到 0 停止
				ccResultTick.current = setInterval(function () {
					setCcResultLeft(function (v) {
						var left = Math.max(0, v - 1);
						if (left <= 0 && ccResultTick.current) {
							clearInterval(ccResultTick.current);
							ccResultTick.current = null;
						}
						return left;
					});
				}, 1000);
			}
			React.useEffect(function () {
				return function () {
					if (ccResultTimer.current) { clearTimeout(ccResultTimer.current); ccResultTimer.current = null; }
					if (ccResultTick.current) { clearInterval(ccResultTick.current); ccResultTick.current = null; }
				};
			}, []);

			// 弹层"↗ 详情"交棒：聚焦指定会话 + 客户端=dsh（弹层是 DSH 会话）+
			// 供应商/模型=全部（会话可能切换过模型）+ 时间窗=全部（弹层投影=会话历史累计）。
			// 渲染期条件消费（React 官方模式）——覆盖"页签未激活→模拟点击切换→首挂载"；
			// 消费一次即清。
			if (usageFocusRequest) {
				// 快照聚焦前的原始筛选条件（关闭会话时还原）；聚焦中切换会话不覆盖快照
				if (!focusSnapshotRef.current) {
					focusSnapshotRef.current = {
						client: client, provider: provider, model: model, days: days, custom: custom,
						daysTouched: daysTouchedRef.current,
					};
				}
				setFocus(usageFocusRequest);
				setClient("dsh");
				setProvider("");
				setModel("");
				// 时间窗=全部。同时把"用户已主动选过时间窗"置位——否则挂载时那次
				// /overview 拉取（或设置保存广播）会在几十毫秒后按 defaultDays 把它覆盖回
				// "当天"，表现为"从弹层进来时间标签仍是当天"（时序竞态）。
				daysTouchedRef.current = true;
				setDays(0);
				setCustom(null); // 聚焦=会话历史累计，自定义区间让位
				usageFocusRequest = null;
			}

			// 弹层跳转事件监听：用量 tab 已激活时模拟点击不触发渲染，改由事件驱动消费
			// （组件挂载期间一直有效；与渲染期消费互补，两者消费同一请求但互不干扰）
			React.useEffect(function () {
				function onFocusSession(e) {
					var d = e && e.detail;
					if (!d || !d.sessionId) return;
					// 快照聚焦前的原始筛选条件（关闭会话时还原）；聚焦中切换会话不覆盖快照。
					// 事件回调闭包过期，用 latestFiltersRef 读最新值
					if (!focusSnapshotRef.current) {
						focusSnapshotRef.current = { ...latestFiltersRef.current, daysTouched: daysTouchedRef.current };
					}
					setFocus({ sessionId: d.sessionId, title: d.title || d.sessionId });
					setClient("dsh");
					setProvider("");
					setModel("");
					// 同上：聚焦视作"用户已主动选过时间窗"，避免被 defaultDays 覆盖
					daysTouchedRef.current = true;
					setDays(0);
					setCustom(null);
				}
				window.addEventListener("token-monitor:focus-session", onFocusSession);
				return function () { window.removeEventListener("token-monitor:focus-session", onFocusSession); };
			}, []);

			// 弹层 CC 同步成功事件监听：与用量页"导入"成功后的效果一致——
			// 静默全量重载（含历史全量图，forceAllTime）+ 请求记录独立重拉
			React.useEffect(function () {
				function onUsageRefresh() {
					load(days, client, provider, model, focus, true, true, custom);
					setRecordsKey(function (k) { return k + 1; }); // 请求记录表独立重拉
					setSourcesKey(function (k) { return k + 1; }); // 数据来源卡同步重拉（最近更新 / 最近同步 / 折叠健康）
				}
				window.addEventListener("token-monitor:usage-refresh", onUsageRefresh);
				return function () { window.removeEventListener("token-monitor:usage-refresh", onUsageRefresh); };
			}, [load, days, custom, client, provider, model, focus]);

			var load = React.useCallback(function (d, cl, pv, md, fs, silent, forceAllTime, range) {
				// silent=true：条件切换的静默更新（保留旧数据渲染，新数据到达直接替换，不闪加载态）
				// forceAllTime=true：删除/导入等数据变更时强制重拉历史全量图（rank/distribution/calendar），
				//   否则 silent 会跳过它们导致"使用排行"等显示旧数据
				// range={from,to}：自定义区间；为 null 时按 d（天数）走
				if (!silent) setLoading(true);
				if (!silent) setError(null);
				// 展示数据：带筛选参数（会话聚焦、客户端、供应商、模型）
				// 时间窗两种表述：自定义区间优先；否则 days（0 是合法的"无时间上限"，不能落到默认值）
				var winParams = range
					? ["from=" + range.from, "to=" + range.to]
					: ["days=" + (d === 0 ? 0 : (d || 30))];
				var filterParams = [];
				if (fs && fs.sessionId) filterParams.push("session=" + encodeURIComponent(fs.sessionId));
				if (cl) filterParams.push("client=" + encodeURIComponent(cl));
				if (pv) filterParams.push("provider=" + encodeURIComponent(pv));
				if (md) filterParams.push("model=" + encodeURIComponent(md));
				var q = "?" + winParams.concat(filterParams).join("&");
				// 选项数据：非聚焦时全量 byModel（仅时间窗，保证级联选项完整）；
				// 聚焦会话时带 session 参数——选项只显示该会话实际用过的模型/供应商/客户端
				// （否则会看到别的会话/CC 的选项，选了数据为 0）
				var qAll = "?" + winParams.join("&")
					+ (fs && fs.sessionId ? "&session=" + encodeURIComponent(fs.sessionId) : "");
				var ok = function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); };
				var jobs = [
					fetch(USAGE_URLS.daily + q, { headers: { accept: "application/json" } }).then(ok),
					fetch(USAGE_URLS.byModel + q, { headers: { accept: "application/json" } }).then(ok),
					fetch(USAGE_URLS.byModel + qAll, { headers: { accept: "application/json" } }).then(ok),
				];
				// 历史全量图表：非静默加载（首次挂载/手动刷新）或数据变更强制刷新时拉取；
				// 条件切换的静默加载不动它——免得"不受条件影响"的图跟着条件闪
				var includeAllTime = !silent || forceAllTime;
				if (includeAllTime) {
					jobs.push(fetch(USAGE_URLS.rank + "?days=3650", { headers: { accept: "application/json" } }).then(ok));
					jobs.push(fetch(USAGE_URLS.distribution + "?days=3650", { headers: { accept: "application/json" } }).then(ok));
					jobs.push(fetch(USAGE_URLS.calendar, { headers: { accept: "application/json" } }).then(ok));
				}
				// 单日窗口拉渲染就绪的趋势数据（服务端已完成区间/颗粒度/分桶封装；带筛选参数）：
				// "当天"/"昨天"按预设天数，自定义区间只要 from===to 也是单日（含历史某一天）
				var singleDay = range ? range.from === range.to : (d === 1 || d === -1);
				if (singleDay) {
					var dayStr = range
						? range.from
						: localDay(d === 1 ? Date.now() : Date.now() - 86400000);
					var hq = "?day=" + dayStr + (filterParams.length ? "&" + filterParams.join("&") : "");
					jobs.push(fetch(USAGE_URLS.hourly + hq, { headers: { accept: "application/json" } }).then(ok));
				}
				Promise.all(jobs).then(function (results) {
					setDaily(results[0].data || []);
					setByModel(results[1].data || []);
					setByModelAll(results[2].data || []);
					var idx = 3;
					if (includeAllTime) {
						setRank(results[idx++].data || null);
						setDist(results[idx++].data || null);
						setCalRows(results[idx++].data || null);
					}
					setHourly(function () {
						// 非单日窗口强制清空（趋势走按天数据）；单日用服务端分桶结果
						return singleDay && results[idx] ? (results[idx].data || null) : null;
					});
				}).catch(function (e) {
					if (!silent) setError(String((e && e.message) || e));
				}).then(function () {
					if (!silent) setLoading(false);
					setRefreshing(false); // 手动刷新结束（静默时也清）
				});
			}, []);

	// 首次挂载显示加载态；后续条件切换静默更新（不闪）
	var firstRun = React.useRef(true);
	React.useEffect(function () {
		var silent = !firstRun.current;
		// 切换时间窗/筛选时静默更新数据，但按钮要进入「刷新中…」直到加载完成——
		// 否则用户点了标签，页面上没有任何反馈（load 完成时统一 setRefreshing(false)）。
		if (silent) setRefreshing(true);
		load(days, client, provider, model, focus, silent, false, custom);
		firstRun.current = false;
	}, [days, custom, client, provider, model, focus, load]);

			// 页面打开后后台触发一轮日志折叠：读日志 → 更新数据库 → 静默重载渲染。
			// 查询本身纯读数据库（秒开），折叠只在这里、定时器和手动刷新时发生。
			React.useEffect(function () {
				var disposed = false;
				fetch("/token-monitor/fold", { method: "POST" })
					.then(function () {
						// 折叠完成后按"当时最新"的筛选重载：本 effect 只跑一次，
						// 闭包里的 days/custom 是首帧值，用户在折叠期间切窗不能被它覆盖回去
						if (disposed) return;
						var f = latestFiltersRef.current;
						load(f.days, f.client, f.provider, f.model, f.focus, true, false, f.custom);
					})
					.catch(function () {});
				return function () { disposed = true; };
			}, []);

			// 数据来源路径 + 汇率（页面底部"数据说明"用）：只拉一次，路径/汇率都是低频变化
			React.useEffect(function () {
				var disposed = false;
				fetch("/token-monitor/usage/sources", { headers: { accept: "application/json" } })
					.then(function (r) { return r.ok ? r.json() : null; })
					.then(function (d) {
						if (!disposed && d && d.ok) {
							setSources(d);
							// 汇率随 sources 下发：更新模块级变量，费用显示自动换算
							if (typeof d.usdCnyRate === "number" && d.usdCnyRate > 0) {
								USDUCNY_RATE = d.usdCnyRate;
								RATE_FETCHED_AT = d.rateFetchedAt || 0;
							}
						}
					})
					.catch(function () {});
				return function () { disposed = true; };
				// sourcesKey 变化即重拉：导入/删除/刷新成功后自增，
				// 让「最近更新 / 最近同步」与折叠健康告警无需刷页即可反映
			}, [sourcesKey]);

			// 映射登记表下发：显示名/厂商/颜色的唯一权威源（拉不到则降级显示原始 id）
			React.useEffect(function () {
				fetchRegistry();
			}, []);

			// 打开目录：浏览器无法直接打开本地目录，POST 到服务端由 Host 进程代开（explorer/open/xdg-open）
			function openSourceDir(source) {
				fetch("/token-monitor/usage/sources", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ source: source }),
				}).catch(function () {});
			}

			// 导入 CC 历史：点击"导入"选择该设备的 `cc-switch.db` 文件，
			// 按二进制 POST 到服务端（§2.2 跨设备手动入口）。服务端复用本机同步那套逻辑：
			// 明细按 record_id 幂等 + 我们自己的按天聚合，汇总（明细已被 CC 清理的那些天）覆盖写入。
			// 选 db 而不是 SQL 导出：db 里两张表都在，直接 SQLite 读列，不依赖 .dump 文本解析。
			var importFileRef = React.useRef(null);
			function importCc() {
				if (ccBusy) return;
				if (importFileRef.current) importFileRef.current.click();
			}
			function onImportFileChange(e) {
				var file = e.target.files && e.target.files[0];
				e.target.value = ""; // 允许连续选同一个文件
				if (!file) return;
				setCcBusy("importing");
				file.arrayBuffer()
					.then(function (buf) {
						return fetch("/token-monitor/import/cc-switch/db", {
							method: "POST",
							headers: { "content-type": "application/octet-stream" },
							body: buf,
						});
					})
					.then(function (r) {
						return r.json().catch(function () { return { ok: false }; }).then(function (d) {
							return { d: d, status: r.status };
						});
					})
					.then(function (res) {
						var d = res.d;
						if (d && d.ok) {
							// 上传的其实是本机自己的库：服务端已跳过（否则汇总会被算两遍），这里说明原因
							if (d.sameDevice) {
								showCcResult("import", true, t("src.importSameDevice"));
								setCcBusy(null);
								return;
							}
							// 明细 0 条但汇总有：CC 长期不用的机器只剩按天聚合，必须说出来
							var nDetail = d.imported || 0;
							var nRollup = d.rollupDays || 0;
							var msg = nDetail > 0
								? t("src.imported", { n: nDetail })
								: nRollup > 0
									? t("src.importedRollup", { m: nRollup })
									: t("src.imported", { n: 0 });
							if (nDetail > 0 && nRollup > 0) msg += t("src.importedRollupExtra", { m: nRollup });
							if (d.skippedUnknownApp) msg += t("src.importSkipped", { n: d.skippedUnknownApp });
							showCcResult("import", true, msg);
							// silent + forceAllTime：静默全量重载（含使用排行等历史图）
							load(days, client, provider, model, focus, true, true, custom);
							setRecordsKey(function (k) { return k + 1; }); // 请求记录表独立重拉
							setSourcesKey(function (k) { return k + 1; }); // 数据来源卡同步重拉（最近更新 / 最近同步 / 折叠健康）
						} else {
							// 服务端错误（不是 CC 数据库 / 打不开 / 缺表）原样带出，不再只说"导入失败"
							var reason = d && typeof d.error === "string" ? d.error.trim() : "";
							showCcResult("import", false, reason
								? t("src.importFailed") + "：" + reason
								: t("src.importFailed") + "：HTTP " + res.status);
						}
					})
					.catch(function () { showCcResult("import", false, t("src.importFailed")); })
					.then(function () { setCcBusy(null); });
			}

			// 删除 CC 来源数据：按钮旁弹出内联气泡二次确认（提示文字 + 确认/取消），不打断页面
			var _ccDelOpen = React.useState(false), ccDelOpen = _ccDelOpen[0], setCcDelOpen = _ccDelOpen[1];
			// 气泡打开时点击其他区域自动关闭
			React.useEffect(function () {
				if (!ccDelOpen) return undefined;
				function onDown(e) {
					if (!(e.target && e.target.closest && e.target.closest("[data-cc-del]"))) setCcDelOpen(false);
				}
				document.addEventListener("pointerdown", onDown);
				return function () { document.removeEventListener("pointerdown", onDown); };
			}, [ccDelOpen]);
			function deleteCc() {
				if (ccBusy) return;
				setCcDelOpen(true);
			}
			function confirmDeleteCc() {
				setCcDelOpen(false);
				setCcBusy("deleting");
				fetch("/token-monitor/import/cc-switch", { method: "DELETE" })
					.then(function (r) { return r.ok ? r.json() : null; })
					.then(function (d) {
						if (d && d.ok) {
							showCcResult("delete", true, t("src.deleted", { n: d.deleted || 0 }));
							// silent + forceAllTime：静默全量重载（含使用排行等历史图，CC 数据影响它们）
							load(days, client, provider, model, focus, true, true, custom);
							setRecordsKey(function (k) { return k + 1; }); // 请求记录表独立重拉
							setSourcesKey(function (k) { return k + 1; }); // 数据来源卡同步重拉（最近更新 / 最近同步 / 折叠健康）
						} else {
							showCcResult("delete", false, t("src.deleteFailed"));
						}
					})
					.catch(function () { showCcResult("delete", false, t("src.deleteFailed")); })
					.then(function () { setCcBusy(null); });
			}

			/* ---- DSH 用量导出/导入（跨设备手动同步）：状态机与 CC 导入同构 ----
			 * 导出：GET /token-monitor/export/dsh → Blob 下载 JSON 快照；
			 * 导入：选文件 → 读文本 POST /token-monitor/import/dsh → 幂等合并；
			 * 成功后静默全量重载（明细/聚合都变，排行与请求记录一并刷新）。 */
			var _dshBusy = React.useState(null), dshBusy = _dshBusy[0], setDshBusy = _dshBusy[1];
			var _dshResult = React.useState(null), dshResult = _dshResult[0], setDshResult = _dshResult[1];
			var _dshResultLeft = React.useState(0), dshResultLeft = _dshResultLeft[0], setDshResultLeft = _dshResultLeft[1];
			var dshResultTimer = React.useRef(null);
			var dshResultTick = React.useRef(null);
			// from: 'export' | 'import'——导出/导入两个气泡共用结果态，按 from 区分显示位置
			function showDshResult(from, ok, text) {
				setDshResult({ from: from, ok: ok, text: text, expiresAt: Date.now() + 4000 });
				setDshResultLeft(4);
				if (dshResultTimer.current) { clearTimeout(dshResultTimer.current); dshResultTimer.current = null; }
				if (dshResultTick.current) { clearInterval(dshResultTick.current); dshResultTick.current = null; }
				dshResultTimer.current = setTimeout(function () {
					dshResultTimer.current = null;
					if (dshResultTick.current) { clearInterval(dshResultTick.current); dshResultTick.current = null; }
					setDshResult(null);
					setDshResultLeft(0);
				}, 4000);
				dshResultTick.current = setInterval(function () {
					setDshResultLeft(function (v) {
						var left = Math.max(0, v - 1);
						if (left <= 0 && dshResultTick.current) {
							clearInterval(dshResultTick.current);
							dshResultTick.current = null;
						}
						return left;
					});
				}, 1000);
			}
			React.useEffect(function () {
				return function () {
					if (dshResultTimer.current) { clearTimeout(dshResultTimer.current); dshResultTimer.current = null; }
					if (dshResultTick.current) { clearInterval(dshResultTick.current); dshResultTick.current = null; }
				};
			}, []);

			var dshImportFileRef = React.useRef(null);
			function exportDsh() {
				if (dshBusy) return;
				setDshBusy("exporting");
				fetch("/token-monitor/export/dsh", { headers: { accept: "application/json" } })
					.then(function (r) {
						if (r.ok) return r;
						// 失败时后端会回 { ok:false, error }：把具体原因带出来，别只说"导出失败"
						return r.json().catch(function () { return null; }).then(function (d) {
							var reason = d && typeof d.error === "string" ? d.error.trim() : "";
							showDshResult("export", false, reason ? t("src.exportFailed") + "：" + reason : t("src.exportFailed") + "：HTTP " + r.status);
							return null;
						});
					})
					.then(function (resp) {
						if (!resp) return null;
						// 从 content-disposition 取文件名（服务端带本地时间戳），取不到用默认名
						var name = "token-monitor-dsh-export.json";
						var cd = resp.headers.get("content-disposition") || "";
						var m = /filename="?([^";]+)"?/.exec(cd);
						if (m && m[1]) name = m[1];
						return resp.blob().then(function (blob) { return { blob: blob, name: name }; });
					})
					.then(function (file) {
						if (!file) return;
						// 触发浏览器下载
						var url = URL.createObjectURL(file.blob);
						var a = document.createElement("a");
						a.href = url;
						a.download = file.name;
						document.body.appendChild(a);
						a.click();
						document.body.removeChild(a);
						setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
						// 提示导出条数：从 Blob 内容解析（导出文件带 detail/rollups 计数）
						file.blob.text().then(function (text) {
							var d = null;
							try { d = JSON.parse(text); } catch (e) { d = null; }
							showDshResult("export", true, d && Array.isArray(d.detail) && Array.isArray(d.rollups)
								? t("src.exported", { n: d.detail.length, m: d.rollups.length })
								: t("src.exported", { n: "?", m: "?" }));
						}).catch(function () { showDshResult("export", true, t("src.exported", { n: "?", m: "?" })); });
					})
					.catch(function () { showDshResult("export", false, t("src.exportFailed")); })
					.then(function () { setDshBusy(null); });
			}
			function importDsh() {
				if (dshBusy) return;
				if (dshImportFileRef.current) dshImportFileRef.current.click();
			}
			/** 导入失败文案：服务端会给出具体原因（不是本插件文件/版本不支持/JSON 非法等），
			 *  必须原样带出来——否则用户只看到"导入失败"，无法判断是文件选错还是版本不符。 */
			function dshImportErrorText(d, status) {
				var reason = d && typeof d.error === "string" ? d.error.trim() : "";
				var base = t("src.importDshFailed");
				if (reason) return base + "：" + reason;
				if (status) return base + "：HTTP " + status;
				return base;
			}
			function onDshImportFileChange(e) {
				var file = e.target.files && e.target.files[0];
				e.target.value = ""; // 允许连续选同一个文件
				if (!file) return;
				setDshBusy("importing");
				var reader = new FileReader();
				reader.onerror = function () {
					// 读本地文件就失败（权限/编码）：与上传失败区分开
					showDshResult("import", false, dshImportErrorText(null, 0) + "（读取文件失败）");
					setDshBusy(null);
				};
				reader.onload = function () {
					fetch("/token-monitor/import/dsh", {
						method: "POST",
						headers: { "content-type": "application/json; charset=utf-8" },
						body: reader.result,
					})
						.then(function (r) {
							// 用 status 兜底：返回体不是 JSON 时（如 403/500 纯文本）也能给出线索
							return r.json().catch(function () { return { ok: false }; }).then(function (d) {
								return { d: d, status: r.status };
							});
						})
						.then(function (res) {
							var d = res.d;
							if (d && d.ok) {
								var nNew = d.imported || 0;
								var nDup = d.skipped || 0;
								var nRoll = d.rollupDays || 0;
								// 三种"成功"要能区分：真有新明细 / 只合并了历史汇总（明细已在源机清理）/ 全是重复
								var msg = nNew > 0
									? t("src.dshImported", { n: nNew, s: nDup })
									: nRoll > 0
										? t("src.dshImportedRollup", { m: nRoll })
										: nDup > 0
											? t("src.dshImportedDup", { s: nDup })
											: t("src.dshImportedEmpty");
								showDshResult("import", true, msg);
								// silent + forceAllTime：静默全量重载（导入影响明细与历史聚合）
								load(days, client, provider, model, focus, true, true, custom);
								setRecordsKey(function (k) { return k + 1; }); // 请求记录表独立重拉
								setSourcesKey(function (k) { return k + 1; }); // 数据来源卡同步重拉（最近更新 / 最近同步 / 折叠健康）
							} else {
								showDshResult("import", false, dshImportErrorText(d, res.status));
							}
						})
						.catch(function () { showDshResult("import", false, dshImportErrorText(null, 0)); })
						.then(function () { setDshBusy(null); });
				};
				reader.readAsText(file, "utf-8");
			}

			// 删除 DSH 会话日志来源数据（issue #16 存量清理）：与 CC 删除同构的内联气泡二次确认。
			// 删除后下一轮折叠会自动重新扫描日志（幂等），用于清掉 fork 继承前缀造成的重复行。
			var _dshDelOpen = React.useState(false), dshDelOpen = _dshDelOpen[0], setDshDelOpen = _dshDelOpen[1];
			React.useEffect(function () {
				if (!dshDelOpen) return undefined;
				function onDown(e) {
					if (!(e.target && e.target.closest && e.target.closest("[data-dsh-del]"))) setDshDelOpen(false);
				}
				document.addEventListener("pointerdown", onDown);
				return function () { document.removeEventListener("pointerdown", onDown); };
			}, [dshDelOpen]);
			function deleteDsh() {
				if (dshBusy) return;
				setDshDelOpen(true);
			}
			function confirmDeleteDsh() {
				setDshDelOpen(false);
				setDshBusy("deleting");
				fetch("/token-monitor/sources/dsh-logs", { method: "DELETE" })
					.then(function (r) { return r.ok ? r.json() : null; })
					.then(function (d) {
						if (d && d.ok) {
							showDshResult("delete", true, t("src.deletedDsh", { n: d.deleted || 0 }));
							// silent + forceAllTime：静默全量重载（DSH 明细影响所有聚合图）
							load(days, client, provider, model, focus, true, true, custom);
							setRecordsKey(function (k) { return k + 1; }); // 请求记录表独立重拉
							setSourcesKey(function (k) { return k + 1; }); // 数据来源卡同步重拉（最近更新 / 最近同步 / 折叠健康）
						} else {
							showDshResult("delete", false, t("src.deleteFailed"));
						}
					})
					.catch(function () { showDshResult("delete", false, t("src.deleteFailed")); })
					.then(function () { setDshBusy(null); });
			}

			// 大数字卡汇总：总消耗 / 请求次数 / 费用 / 平均TPS + 第二排 token 构成（新增输入/缓存命中/输出）
			// TPS = Σoutput ÷ Σ时长（与趋势图同口径的加权总吞吐；统计卡范围 = 当前时间窗+筛选）
			var totals = React.useMemo(function () {
				var t = { requests: 0, tokens: 0, cost: 0, durSum: 0, durOut: 0, tps: null,
					input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
				var rows = daily || [];
				for (var i = 0; i < rows.length; i++) {
					var r = rows[i];
					t.requests += r.requests || 0;
					t.input += r.input_tokens || 0;
					t.output += r.output_tokens || 0;
					t.cacheRead += r.cache_read_tokens || 0;
					t.cacheWrite += r.cache_write_tokens || 0;
					t.cost += r.cost_usd || 0;
					t.durSum += r.duration_sum_ms || 0;
					t.durOut += r.duration_output_tokens || 0;
				}
				t.tokens = t.input + t.output + t.cacheRead + t.cacheWrite;
				t.tps = t.durSum > 0 ? (t.durOut * 1000) / t.durSum : null;
				return t;
			}, [daily]);

			// 缓存命中率 = 命中 ÷（命中 + 新增输入），分母为 0（没有请求）时不显示
			var hitDenom = totals.cacheRead + totals.input;
			var hitPct = hitDenom > 0 ? Math.round((totals.cacheRead / hitDenom) * 10000) / 100 : null;

			/** 按跨度选粒度分桶（"全部"窗口与自定义区间共用）：跨度 31 天以内按天、32~180 天按周、
			 *  181 天以上按月——几百个天桶挤成一团就看不出趋势。entries 为按日期升序的天桶
			 *  （可含补零项）。周桶刻度 = 下周一，range = 周一~下周一。
			 *  spanDays = 首尾日期差（天数 − 1），所以"31 天按天"对应 spanDays <= 30。 */
			function bucketBySpan(entries, spanDays) {
				if (spanDays <= 30) return entries;
				var bucketKeyOf = spanDays >= 180
					? function (dayStr) { return dayStr.slice(0, 7); } // 月：YYYY-MM
					: mondayOf; // 周：所在周的周一（YYYY-MM-DD）
				var bmap = {};
				var order = [];
				for (var bi = 0; bi < entries.length; bi++) {
					var e = entries[bi];
					var bk = bucketKeyOf(e.day);
					var b = bmap[bk];
					if (!b) {
						// day = 桶刻度（x 轴显示，取区间**结束边界**，与"当天"刻度=终点同款）：
						//   周桶是下周一（周一 + 7）、月桶是 YYYY-MM（月本身就是区间，刻度不变）；
						// range = tooltip 显示的区间（"开始~结束"）：只有周桶需要
						b = bmap[bk] = { day: spanDays >= 180 ? bk : dayShift(bk, 7), cost: 0, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, durSum: 0, durOut: 0 };
						if (spanDays < 180) b.range = weekRangeLabel(bk);
						order.push(bk);
					}
					b.cost += e.cost;
					b.requests += e.requests;
					b.input += e.input;
					b.output += e.output;
					b.cacheRead += e.cacheRead;
					b.cacheWrite += e.cacheWrite;
					b.durSum += e.durSum || 0;
					b.durOut += e.durOut || 0;
					b.tps = b.durSum > 0 ? (b.durOut * 1000) / b.durSum : null;
				}
				return order.map(function (k) { return bmap[k]; });
			}
			/** 这一天是否"有量"：补零数组裁掉前段空窗时用。 */
			function dayHasUsage(e) {
				return !!(e && (e.requests || e.cost || e.input || e.output || e.cacheRead || e.cacheWrite));
			}

			// 按天聚合（daily 是 天×模型 粒度 → 按天合并）：折线图序列字段；
			// 无数据的日期补零，时间轴连续铺满整个窗口（参考官方控制台趋势图）。
			// 单日窗口：直接消费服务端封装好的渲染就绪 buckets（区间/颗粒度/分桶已由服务端完成）。
			var trend = React.useMemo(function () {
				var singleDay = custom ? custom.from === custom.to : (days === 1 || days === -1);
				// 当天/昨天/自定义单日：hourly 已就绪才用（避免切换瞬间 hourly 未到 → 闪空）；
				// 未就绪回退 daily 聚合（单天单点），hourly 到达后替换为分钟级曲线
				// 例外：历史某天的明细已过 60 天清理期，hourly 只剩 24 个零桶，而 daily（读 rollup）
				// 仍有数——这时回退按天，别画一条贴地线和统计卡打架。
				if (singleDay && hourly && hourly.buckets && hourly.buckets.length
					&& (hourly.buckets.some(dayHasUsage) || !(daily && daily.length))) {
					// 复制数组并附上桶间隔 step（分钟）：tooltip 据此显示区间（如 15:00~15:30）
					var arr = hourly.buckets.slice();
					arr.step = hourly.step;
					return arr;
				}
				var map = {};
				var rows = daily || [];
				for (var i = 0; i < rows.length; i++) {
					var r = rows[i];
					var d = map[r.day];
					if (!d) d = map[r.day] = { day: r.day, cost: 0, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, durSum: 0, durOut: 0 };
					d.cost += r.cost_usd || 0;
					d.requests += r.requests || 0;
					d.input += r.input_tokens || 0;
					d.output += r.output_tokens || 0;
					d.cacheRead += r.cache_read_tokens || 0;
					d.cacheWrite += r.cache_write_tokens || 0;
					// TPS 加权聚合的原始累加值（跨天/周/月合并后重算，不能对 tps 简单平均）
					d.durSum += r.duration_sum_ms || 0;
					d.durOut += r.duration_output_tokens || 0;
					d.tps = d.durSum > 0 ? (d.durOut * 1000) / d.durSum : null;
				}
				// 自定义区间：按 [from, to] 逐日铺满（含首尾）→ 裁掉前段空窗 → 按裁剪后的跨度选粒度。
				// 粒度看"裁剪后"而不是整个窗口：选了一年但只有最近 20 天有量，应画 20 个天点，
				// 而不是 1 个月桶。补零项也参与分桶，周/月桶在时间轴上保持连续。
				if (custom) {
					var cSpan = dayGap(custom.from, custom.to);
					var filled = [];
					for (var ci = 0; ci <= cSpan; ci++) {
						var ck = dayShift(custom.from, ci);
						filled.push(map[ck] || { day: ck, cost: 0, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, durSum: 0, durOut: 0, tps: null });
					}
					var cFirst = 0;
					while (cFirst < filled.length && !dayHasUsage(filled[cFirst])) cFirst++;
					// 整段没量：给空序列（图表显示"窗口内暂无数据"），不要把一整排零点画成一条贴地线
					if (cFirst >= filled.length) return [];
					return bucketBySpan(filled.slice(cFirst), cSpan - cFirst);
				}
				// "全部"时间窗：不补零（跨度可能很大，没有"连续时间轴"概念），且按数据跨度
				// 自适应粒度——31 天以内按天、32~180 天按周、181 天以上按月；否则几十上百个天桶
				// 挤成一团、看不出趋势（数据随时间继续增长会自动升粒度）。
				if (days === 0) {
					var keys = Object.keys(map).sort();
					if (keys.length === 0) return [];
					var spanDays = Math.round((parseDayStr(keys[keys.length - 1]) - parseDayStr(keys[0])) / 86400000);
					return bucketBySpan(keys.map(function (k) { return map[k]; }), spanDays);
				}
				// 补零窗口：昨天（-1）按 1 天窗口处理，且从昨天起算（不包含今天）；
				// 当月（-2）按「本月 1 号到今天」的天数处理（1 号当天算 1 天）
				var windowDays = days === -1 ? 1 : days === -2 ? new Date().getDate() : days;
				var windowOffset = days === -1 ? 1 : 0;
				var p = function (x) { return String(x).padStart(2, "0"); };
				var out = [];
				for (var i2 = windowDays - 1; i2 >= 0; i2--) {
					var dt = new Date(Date.now() - (i2 + windowOffset) * 86400000);
					var key = dt.getFullYear() + "-" + p(dt.getMonth() + 1) + "-" + p(dt.getDate());
					out.push(map[key] || { day: key, cost: 0, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, durSum: 0, durOut: 0, tps: null });
				}
				// 头部全零裁剪：窗口前段无数据的日期割掉（从第一个有数据日起笔，中间空档保留），
				// 与"当天"窗口服务端的裁剪逻辑同口径，避免 7/30/90 天前段大片空线
				var firstNonZero = 0;
				while (firstNonZero < out.length) {
					var z = out[firstNonZero];
					if (z.requests || z.cost || z.input || z.output || z.cacheRead || z.cacheWrite) break;
					firstNonZero++;
				}
				return firstNonZero < out.length ? out.slice(firstNonZero) : out;
			}, [daily, hourly, days, custom]);

			// 级联选项：客户端 →（该客户端下）供应商 →（该客户端+供应商下）模型。
			// 数据源 = 全量 byModel（仅时间窗，不随筛选收窄，保证选项完整）
			var filterOptions = React.useMemo(function () {
				var rows = byModelAll || [];
				var clientIds = [];
				var seenClient = {};
				for (var i = 0; i < rows.length; i++) {
					var c = rows[i].client;
					if (!seenClient[c]) { seenClient[c] = true; clientIds.push(c); }
				}
				// 供应商选项按 vendor 归并（kimi-coding + moonshotai-cn → 月之暗面）
				var vendorIds = [];
				var seenVendor = {};
				for (var j = 0; j < rows.length; j++) {
					var r = rows[j];
					if (client && r.client !== client) continue;
					var v = vendorOf(r.provider);
					if (!seenVendor[v]) { seenVendor[v] = true; vendorIds.push(v); }
				}
				var modelIds = [];
				var seenModel = {};
				for (var k = 0; k < rows.length; k++) {
					var r2 = rows[k];
					if (client && r2.client !== client) continue;
					if (provider && vendorOf(r2.provider) !== provider) continue;
					if (!seenModel[r2.model]) { seenModel[r2.model] = true; modelIds.push(r2.model); }
				}
				return {
					clients: clientIds.sort().map(function (id) { return { id: id, label: clientLabel(id) }; }),
					providers: vendorIds.sort().map(function (id) { return { id: id, label: providerLabel(id) }; }),
					models: modelIds.sort().map(function (id) { return { id: id, label: id }; }),
				};
			}, [byModelAll, client, provider]);

			// 级联重置：切客户端清空供应商/模型；切供应商清空模型
			function onClientChange(id) { setClient(id); setProvider(""); setModel(""); }
			function onProviderChange(id) { setProvider(id); setModel(""); }
			function onModelChange(id) { setModel(id); }

			var ALL_OPTION = [{ id: "", label: t("filter.all") }];

			var body = null;
			if (loading) {
				body = h("div", { style: S.muted }, t("usage.loading"));
			} else if (error) {
				body = h("div", { style: { display: "flex", alignItems: "center", gap: "10px" } },
					h("span", { style: S.error }, t("usage.loadFailed")),
					h("button", { type: "button", style: S.refreshBtn, onClick: function () { load(days, client, provider, model, focus, false, false, custom); } }, t("usage.retry")));
			} else {
				// 数据来源卡底部的日志格式提示（无异常 = null，整块不渲染）。
				// 判定来自服务端 /usage/sources 的 foldHealth（上一轮折叠的健康统计）：
				// 读不出 header / 损坏或超大帧 / 命名认不出 / 有事件却 0 用量行，任一命中才显示。
	var foldWarn = foldHealthWarning(sources && sources.foldHealth);
	// 8 张统计卡（compact = 手机的两列压缩尺寸；不传 = 桌面原样）
	var statCards = function (compact) {
		return [
			h(UsageStatCard, { compact: compact, label: t("stat.totalTokens"), value: fmtTokens(totals.tokens) }),
			h(UsageStatCard, { compact: compact, label: t("stat.requests"), value: fmtTokens(totals.requests), color: STAT_COLORS.requests }),
			h(UsageStatCard, { compact: compact, label: t("stat.cost"), value: fmtCny(totals.cost), color: STAT_COLORS.cost }),
			h(UsageStatCard, { compact: compact, label: t("stat.avgTps"), value: totals.tps != null ? fmtTps(totals.tps) : "—", color: STAT_COLORS.latency }),
			h(UsageStatCard, { compact: compact, label: t("stat.input"), value: fmtTokens(totals.input), color: STAT_COLORS.input }),
			h(UsageStatCard, { compact: compact, label: t("stat.cacheHit"), value: fmtTokens(totals.cacheRead), color: STAT_COLORS.cache }),
			h(UsageStatCard, { compact: compact, label: t("stat.output"), value: fmtTokens(totals.output), color: STAT_COLORS.output }),
			// 无数据（分母为 0）时命中率无定义，显示 — 保留卡片占位
			h(UsageStatCard, { compact: compact, label: t("stat.hitRate"), value: hitPct !== null ? hitPct + "%" : "—", color: STAT_COLORS.rate }),
		];
	};
	// 手机：两列压缩（沿用桌面「上排总量 / 下排构成」的分组）；桌面保持原样式
	var cards = statCards(mobile);
	var statSection = mobile
		? [
			// 手机用**一个**网格装 8 张：拆成两个网格时，中间那道缝会走块间距（10px），
			// 和行间距（6px）不一致，看起来像"第二、三行间距变大"。
			h("div", { key: "all", style: S.usageStatGridMobile }, cards),
		]
		// 桌面：固定 4 列 + 一个网格装 8 张——行距/列距都是 8px，且始终一行 4 个
		: [h("div", { key: "all", style: S.usageStatGridWide }, cards)];
	body = h("div", { style: { display: "flex", flexDirection: "column", gap: mobile ? "10px" : "12px" } },
		// —— 常驻三块：统计卡两排 → 使用趋势 → 消耗热力 ——
		statSection,
			// 费用口径说明：独立一行，位置在统计卡之下、趋势图之上（不放进趋势卡内部）
			// 手机：字号降一档、行高收紧，长句折两行时不再顶到上下卡片
			h("div", { style: mobile ? Object.assign({}, S.usageNote, { fontSize: "10px", lineHeight: "15px", padding: "0 2px" }) : S.usageNote },
				t("note.costFormula", { rate: USDUCNY_RATE.toFixed(4) })),
					h("div", { style: cardS },
						h(DailyTrend, { data: trend, mobile: mobile })),
					h("div", { style: cardS },
						h(CalendarHeatmap, { rows: calRows, mobile: mobile })),
					// —— 页签条恒在热力图下面：上面三块常驻，下面只切换重内容面板 ——
			h("div", { style: S.usageTabs, role: "tablist" },
				USAGE_VIEWS.map(function (v) {
					var active = v[0] === usageViewTab;
					// 手机：页签按钮与字号一起缩小（三个标签在 430px 里正好一行）
					var tabStyle = mobile
						? Object.assign({}, S.usageTab, { padding: "3px 8px", fontSize: "11px", lineHeight: "16px", borderRadius: "5px" })
						: S.usageTab;
					return h("button", {
						key: v[0], type: "button", role: "tab", "aria-selected": active, className: "tm-usage-tab",
						style: active ? Object.assign({}, tabStyle, S.usageTabActive) : tabStyle,
								onMouseDown: function (e) { e.preventDefault(); },
								onClick: function () { setUsageViewTab(v[0]); },
							}, t(v[1]));
						})),
					usageViewTab === "provider" ? h("div", { style: cardS },
						h(ModelBarsView, { data: dist, mobile: mobile }))
					: usageViewTab === "rank" ? h("div", { style: cardS },
						h("div", { style: mobile ? Object.assign({}, S.panelTitleRow, { gap: "0px" }) : S.panelTitleRow },
							h("div", { style: S.usageCardTitle }, t("rank.title")),
							h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", marginLeft: mobile ? "-2px" : undefined } },
								t(mobile ? "note.noFilter" : "rank.note")),
							h("span", { style: { flex: 1 } }),
							h("div", { style: { display: "inline-flex", gap: "4px" } },
					[["model", t("rank.col.model")], ["provider", t("rank.col.provider")], ["client", t("rank.col.client")]].map(function (d) {
						var active = rankDim === d[0];
						// 手机：按钮与字号一起缩小
						var dimStyle = mobile
							? Object.assign({}, S.windowBtn, { padding: "2px 6px", fontSize: "10px", lineHeight: "16px", borderRadius: "5px" })
							: S.windowBtn;
						return h("button", {
							key: d[0], type: "button", className: "tm-window-btn",
							style: active ? Object.assign({}, dimStyle, S.windowBtnActive) : dimStyle,
										onMouseDown: function (e) { e.preventDefault(); },
										onClick: function () { setRankDim(d[0]); },
									}, d[1]);
								}))),
						h(RankTable, { data: rank, dim: rankDim, mobile: mobile }))
					: h("div", { style: cardS },
						h(RequestRecords, { refreshKey: recordsKey, mobile: mobile })),
					// 横滑样式只给手机（桌面不套 class，避免 display:block 打乱表格）
					h("div", { className: mobile ? "tm-src-card" : undefined, style: cardS },
						h("div", { style: { display: "flex", alignItems: "center", gap: "2px" } },
							h("div", { style: S.usageCardTitle }, t("src.title")),
							h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" } },
								t(mobile ? "src.noteMobile" : "src.note"))),
												h("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: mobile ? "11px" : "12px", tableLayout: "fixed", minWidth: mobile ? "450px" : undefined } },
							h("thead", null,
								h("tr", null,
									h("th", { style: Object.assign({}, srcTh, { width: mobile ? "20%" : "9%" }) }, t("src.col.source")),
									mobile ? null : h("th", { style: Object.assign({}, srcTh, { width: "34%" }) }, t("src.col.desc")),
									mobile ? null : h("th", { style: Object.assign({}, srcTh, { width: "22%" }) }, t("src.col.dir")),
									h("th", { style: Object.assign({}, srcTh, { width: mobile ? "35%" : "14%" }) }, t("src.col.lastUpdate")),
									h("th", { style: Object.assign({}, srcTh, { width: mobile ? "13%" : "6%" }) }, t("src.col.lastSync")),
									h("th", { style: Object.assign({}, srcTh, { width: mobile ? "32%" : "15%" }) }, t("src.col.action")))),
							h("tbody", null,
								h("tr", null,
									h("td", mobile
										? { style: srcTd, "data-tip": t("src.dshDesc") + "\n" + (sources ? sources.dshSessions : "~/.dsh/sessions") }
										: { style: srcTd }, t("src.dshLogs")),
									mobile ? null : h("td", { style: Object.assign({}, srcTd, { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }), "data-tip": t("src.dshDesc") }, t("src.dshDesc")),
									mobile ? null : h("td", { style: Object.assign({}, srcTd, { overflow: "hidden", textOverflow: "ellipsis" }), "data-tip": sources ? sources.dshSessions : "~/.dsh/sessions" },
										sources ? sources.dshSessions : "~/.dsh/sessions"),
									h("td", { style: Object.assign({}, srcTd, { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }) },
										fmtLastUpd(lastSyncAt(sources, "dsh-logs"))),
									h("td", { style: Object.assign({}, srcTd, { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }) },
										fmtSyncRows(sources && sources.lastSync ? sources.lastSync["dsh-logs"] : null)),
									h("td", { style: Object.assign({}, srcTd, { display: "flex", alignItems: "center", gap: "6px" }) },
										h("button", {
											type: "button", style: S.sourceIconBtn, className: "tm-source-icon-btn", "data-tip": t("src.openDir"),
											onClick: function () { openSourceDir("dsh"); },
										}, folderIcon()),
										h("span", { style: { position: "relative", display: "inline-flex" } },
											h("button", {
												type: "button", "data-tip": t("src.import"), className: "tm-source-icon-btn",
												style: dshBusy ? Object.assign({}, S.sourceIconBtn, { opacity: 0.55, cursor: "default" }) : S.sourceIconBtn,
												disabled: !!dshBusy,
												onClick: function () { importDsh(); },
											}, fileInputIcon()),
											// 导入操作气泡：同一位置按状态切换（进行中 → 结果），不另起气泡
											dshBusy === "importing" || (dshResult && dshResult.from === "import")
												? h("span", {
													style: dshBusy === "importing"
														? Object.assign({}, S.ccBubble, S.ccBubbleBusy)
														: Object.assign({}, S.ccBubble, dshResult.ok ? S.ccBubbleOk : S.ccBubbleErr),
												},
													dshBusy === "importing"
														? [
															h("span", { key: "i", style: { flex: "none" } }, "⏳"),
															h("span", { key: "t", style: { flex: 1 } }, t("src.importingDsh")),
														]
														: [
															h("span", { key: "i", style: { flex: "none" } }, dshResult.ok ? "✓" : "ⓧ"),
															h("span", { key: "t", style: { flex: 1 } }, dshResult.text),
															h("span", { key: "c", style: { flex: "none", fontSize: "11px", fontVariantNumeric: "tabular-nums", opacity: 0.7 } },
																dshResultLeft > 0 ? t("entry.syncCloseIn", { n: dshResultLeft }) : ""),
														])
												: null),
										// 隐藏文件选择：选 token-monitor-dsh-export-*.json 后读取上传
										h("input", {
											type: "file",
											ref: dshImportFileRef,
											accept: ".json,application/json",
											style: { display: "none" },
											onChange: onDshImportFileChange,
										}),
										h("span", { style: { position: "relative", display: "inline-flex" } },
											h("button", {
												type: "button", "data-tip": t("src.export"), className: "tm-source-icon-btn",
												style: dshBusy ? Object.assign({}, S.sourceIconBtn, { opacity: 0.55, cursor: "default" }) : S.sourceIconBtn,
												disabled: !!dshBusy,
												onClick: function () { exportDsh(); },
											}, fileOutputIcon()),
											// 导出操作气泡：同一位置按状态切换（进行中 → 结果），不另起气泡
											dshBusy === "exporting" || (dshResult && dshResult.from === "export")
												? h("span", {
													style: dshBusy === "exporting"
														? Object.assign({}, S.ccBubble, S.ccBubbleBusy)
														: Object.assign({}, S.ccBubble, dshResult.ok ? S.ccBubbleOk : S.ccBubbleErr),
												},
													dshBusy === "exporting"
														? [
															h("span", { key: "i", style: { flex: "none" } }, "⏳"),
															h("span", { key: "t", style: { flex: 1 } }, t("src.exporting")),
														]
														: [
															h("span", { key: "i", style: { flex: "none" } }, dshResult.ok ? "✓" : "ⓧ"),
															h("span", { key: "t", style: { flex: 1 } }, dshResult.text),
															h("span", { key: "c", style: { flex: "none", fontSize: "11px", fontVariantNumeric: "tabular-nums", opacity: 0.7 } },
																dshResultLeft > 0 ? t("entry.syncCloseIn", { n: dshResultLeft }) : ""),
														])
												: null),
										// 删除 DSH 来源数据（issue #16 存量清理）：复用 CC 删除的图标按钮 + 内联确认气泡
										h("span", { style: { position: "relative", display: "inline-flex" } },
											h("button", {
												type: "button", "data-tip": t("src.delete"), className: "tm-source-icon-btn tm-source-danger",
												"data-dsh-del": "1",
												style: dshBusy
													? Object.assign({}, S.sourceIconBtn, { color: PALETTE.error, borderColor: "rgba(" + PALETTE.errorRgb + ",0.35)", opacity: 0.55, cursor: "default" })
													: Object.assign({}, S.sourceIconBtn, { color: PALETTE.error, borderColor: "rgba(" + PALETTE.errorRgb + ",0.35)" }),
												disabled: !!dshBusy,
												onClick: function () { deleteDsh(); },
											}, trashIcon()),
											(dshDelOpen && !dshBusy) || dshBusy === "deleting" || (dshResult && dshResult.from === "delete")
												? h("span", {
													"data-dsh-del": "1",
													style: dshBusy === "deleting"
														? Object.assign({}, S.ccBubble, S.ccBubbleBusy)
														: (dshResult && dshResult.from === "delete")
														? Object.assign({}, S.ccBubble, dshResult.ok ? S.ccBubbleOk : S.ccBubbleErr)
														: S.ccBubble,
												},
													dshBusy === "deleting"
														? [
															h("span", { key: "i", style: { flex: "none" } }, "⏳"),
															h("span", { key: "t", style: { flex: 1 } }, t("src.deletingDsh")),
														]
														: (dshResult && dshResult.from === "delete")
														? [
															h("span", { key: "i", style: { flex: "none" } }, dshResult.ok ? "✓" : "ⓧ"),
															h("span", { key: "t", style: { flex: 1 } }, dshResult.text),
															h("span", { key: "c", style: { flex: "none", fontSize: "11px", fontVariantNumeric: "tabular-nums", opacity: 0.7 } },
																dshResultLeft > 0 ? t("entry.syncCloseIn", { n: dshResultLeft }) : ""),
														]
														: [
															t("src.confirmDeleteDsh"),
															h("button", {
																key: "ok", type: "button",
																style: Object.assign({}, S.sourceBtn, { color: PALETTE.error, borderColor: "rgba(" + PALETTE.errorRgb + ",0.35)" }),
																onClick: function (e) { e.stopPropagation(); confirmDeleteDsh(); },
															}, t("src.confirm")),
															h("button", {
																key: "no", type: "button", style: S.sourceBtn,
																onClick: function (e) { e.stopPropagation(); setDshDelOpen(false); },
															}, t("src.cancel")),
														])
												: null))),
								h("tr", null,
									h("td", mobile
										? { style: srcTd, "data-tip": t("src.ccDesc") + "\n" + (sources ? sources.ccSwitchDb : "~/.cc-switch/cc-switch.db") }
										: { style: srcTd }, "CC Switch"),
									mobile ? null : h("td", { style: Object.assign({}, srcTd, { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }), "data-tip": t("src.ccDesc") }, t("src.ccDesc")),
									mobile ? null : h("td", { style: Object.assign({}, srcTd, { overflow: "hidden", textOverflow: "ellipsis" }), "data-tip": sources ? sources.ccSwitchDb : "~/.cc-switch/cc-switch.db" },
										sources ? sources.ccSwitchDb : "~/.cc-switch/cc-switch.db"),
									h("td", { style: Object.assign({}, srcTd, { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }) },
										fmtLastUpd(lastSyncAt(sources, "cc-switch"))),
									h("td", { style: Object.assign({}, srcTd, { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }) },
										fmtSyncRows(sources && sources.lastSync ? sources.lastSync["cc-switch"] : null)),
									h("td", { style: Object.assign({}, srcTd, { display: "flex", alignItems: "center", gap: "6px" }) },
										h("button", {
											type: "button", style: S.sourceIconBtn, className: "tm-source-icon-btn", "data-tip": t("src.openDir"),
											onClick: function () { openSourceDir("cc"); },
										}, folderIcon()),
										h("span", { style: { position: "relative", display: "inline-flex" } },
											h("button", {
												type: "button", "data-tip": t("src.import"), className: "tm-source-icon-btn",
												style: ccBusy ? Object.assign({}, S.sourceIconBtn, { opacity: 0.55, cursor: "default" }) : S.sourceIconBtn,
												disabled: !!ccBusy,
												onClick: function () { importCc(); },
											}, fileInputIcon()),
											// 导入操作气泡：同一位置按状态切换（进行中 → 结果），不另起气泡
											ccBusy === "importing" || (ccResult && ccResult.from === "import")
												? h("span", {
													style: ccBusy === "importing"
														? Object.assign({}, S.ccBubble, S.ccBubbleBusy)
														: Object.assign({}, S.ccBubble, ccResult.ok ? S.ccBubbleOk : S.ccBubbleErr),
												},
													ccBusy === "importing"
														? [
															h("span", { key: "i", style: { flex: "none" } }, "⏳"),
															h("span", { key: "t", style: { flex: 1 } }, t("src.importing")),
														]
														: [
															h("span", { key: "i", style: { flex: "none" } }, ccResult.ok ? "✓" : "ⓧ"),
															h("span", { key: "t", style: { flex: 1 } }, ccResult.text),
															h("span", { key: "c", style: { flex: "none", fontSize: "11px", fontVariantNumeric: "tabular-nums", opacity: 0.7 } },
																ccResultLeft > 0 ? t("entry.syncCloseIn", { n: ccResultLeft }) : ""),
														])
												: null),
										// 隐藏文件选择：选该设备的 cc-switch.db 后原样上传（只收 SQLite 库文件）
										h("input", {
											type: "file",
											ref: importFileRef,
											accept: ".db,.sqlite,.sqlite3",
											style: { display: "none" },
											onChange: onImportFileChange,
										}),
										h("span", { style: { position: "relative", display: "inline-flex" } },
											h("button", {
												type: "button", "data-tip": t("src.delete"), className: "tm-source-icon-btn tm-source-danger",
												"data-cc-del": "1",
												style: ccBusy
													? Object.assign({}, S.sourceIconBtn, { color: PALETTE.error, borderColor: "rgba(" + PALETTE.errorRgb + ",0.35)", opacity: 0.55, cursor: "default" })
													: Object.assign({}, S.sourceIconBtn, { color: PALETTE.error, borderColor: "rgba(" + PALETTE.errorRgb + ",0.35)" }),
												disabled: !!ccBusy,
												onClick: function () { deleteCc(); },
											}, trashIcon()),
											// 删除操作气泡：同一位置按状态切换（确认 → 进行中 → 结果），不另起气泡
											(ccDelOpen && !ccBusy) || ccBusy === "deleting" || (ccResult && ccResult.from === "delete")
											? h("span", {
											// 气泡本体也要算"内部区域"：否则 pointerdown 先触发"点外部关闭"，
											// 确认按钮在 click 前就被卸载，confirmDeleteCc 永远执行不到
											"data-cc-del": "1",
											style: ccBusy === "deleting"
											? Object.assign({}, S.ccBubble, S.ccBubbleBusy)
											: (ccResult && ccResult.from === "delete")
											? Object.assign({}, S.ccBubble, ccResult.ok ? S.ccBubbleOk : S.ccBubbleErr)
											: S.ccBubble,
											},
											ccBusy === "deleting"
											? [
											h("span", { key: "i", style: { flex: "none" } }, "⏳"),
											h("span", { key: "t", style: { flex: 1 } }, t("src.deleting")),
											]
											: (ccResult && ccResult.from === "delete")
											? [
											h("span", { key: "i", style: { flex: "none" } }, ccResult.ok ? "✓" : "ⓧ"),
											h("span", { key: "t", style: { flex: 1 } }, ccResult.text),
											h("span", { key: "c", style: { flex: "none", fontSize: "11px", fontVariantNumeric: "tabular-nums", opacity: 0.7 } },
											ccResultLeft > 0 ? t("entry.syncCloseIn", { n: ccResultLeft }) : ""),
											]
											: [
											t("src.confirmDelete"),
											h("button", {
											key: "ok", type: "button",
											style: Object.assign({}, S.sourceBtn, { color: PALETTE.error, borderColor: "rgba(" + PALETTE.errorRgb + ",0.35)" }),
											onClick: function (e) { e.stopPropagation(); confirmDeleteCc(); },
											}, t("src.confirm")),
											h("button", {
											key: "no", type: "button", style: S.sourceBtn,
											onClick: function (e) { e.stopPropagation(); setCcDelOpen(false); },
											}, t("src.cancel")),
											])
											: null))))),
						// 折叠健康提示（若有）：日志读不出来/认不出/产不出行时在表格下方显式说明，不静默显示 0。
						// 两行一组：第一行说明现象；第二行固定安慰文案，避免用户以为插件坏了（见 src.foldWarn.hint）。
						// 间距对称：卡片是 flex column（gap 8px）+ padding 12px，这一组给 4px 上外边距，
						// 于是"到表格 12px / 到卡片底边 12px"两侧一致；无提示时不渲染 → 原布局分毫不动。
						// 横向 8px 与表格首列单元格的左内边距对齐。
				foldWarn
					// 手机：字号 10px、行高 15、左右与首列对齐用 4px，长句折行后不再顶紧表格
					? h("div", { style: {
						padding: mobile ? "0 4px" : "0 8px",
						marginTop: mobile ? "2px" : "4px",
						display: "flex", flexDirection: "column", gap: "2px",
					} },
						h("div", { style: { fontSize: mobile ? "10px" : "11px", lineHeight: mobile ? "15px" : "18px", color: PALETTE.error } }, foldWarn),
						h("div", { style: { fontSize: mobile ? "10px" : "11px", lineHeight: mobile ? "15px" : "18px", color: "var(--dsw-alias-label-tertiary)" } }, t("src.foldWarn.hint")))
					: null));
			}

	return h("div", { className: "tm-usage-scroll", style: layout.usageRoot },
				h("div", { style: layout.usageHeader },
					// 会话聚焦横幅：从弹层"用量详情"跳转进入；✕ 清除回到全量（还原为点击详情前的筛选条件）
		focus
			? h("span", { style: mobile ? Object.assign({}, S.usageFocusBanner, layout.focus) : S.usageFocusBanner },
							h("span", null, t("focus.current")),
							h("button", {
								type: "button", style: S.usageFocusClear, "data-tip": t("focus.clear"),
								onClick: function () {
									var snap = focusSnapshotRef.current;
									setFocus(null);
									if (snap) {
										// 还原为点击"详情"前的 client/provider/model/days/自定义区间
										setClient(snap.client);
										setProvider(snap.provider);
										setModel(snap.model);
										setDays(snap.days);
										setCustom(snap.custom || null);
										// 连"用户是否手动切过时间窗"一起还原：聚焦前没切过，
										// 关闭聚焦后仍应能被插件设置/保存广播驱动
										daysTouchedRef.current = snap.daysTouched === true;
										focusSnapshotRef.current = null;
									} else {
										// 无快照兜底：时间窗回到设置里的默认值，并恢复"跟随设置"语义
										var ps = overviewCache && overviewCache.pluginSettings;
										daysTouchedRef.current = false;
										setCustom(null);
										setDays(ps && ps.defaultDays !== undefined ? normalizeDefaultDays(ps.defaultDays) : 1);
									}
								},
							}, "✕"))
						: null,
					h("div", { style: layout.filterRow },
					h(FilterSelect, {
						label: t("filter.client"),
						options: ALL_OPTION.concat(filterOptions.clients),
						value: client, onChange: onClientChange,
						placeholder: t("filter.client"),
						minWidth: "68px",
mobile: mobile,
					}),
					h(FilterSelect, {
						label: t("filter.provider"),
						options: ALL_OPTION.concat(filterOptions.providers),
						value: provider, onChange: onProviderChange,
						placeholder: t("filter.provider"),
						minWidth: "68px",
mobile: mobile,
					}),
					h(FilterSelect, {
						label: t("filter.model"),
						options: ALL_OPTION.concat(filterOptions.models),
						value: model, onChange: onModelChange,
						placeholder: t("filter.model"),
						minWidth: "68px",
mobile: mobile,
					})),
					h("span", { style: layout.spacer }),
			h(WindowSwitcher, {
				// 自定义区间优先显示为选中态；否则按天数选中
				value: custom ? "custom" : days,
				custom: custom,
				layout: mobile ? "split" : undefined,
						onChange: function (d) {
							daysTouchedRef.current = true;
							setCustom(null);
							setDays(d);
						},
						onApply: function (range) {
							daysTouchedRef.current = true;
							setCustom(range);
						},
					}),
					h("button", {
						// 行内唯一动作按钮：主色填充成为视觉焦点；深色下降一档蓝（#2f5fc7），深底不炸
						type: "button",
				style: Object.assign({}, S.refreshBtn, {
					// 固定最小宽度（略大于「刷新中…」的实际宽度）：三段文案切换时按钮宽度恒定，
					// 手机端不会挤动时间标签，桌面端不会把整行挤到折行。
					padding: mobile ? "3px 6px" : "3px 8px",
					minWidth: "68px",
					boxSizing: "border-box",
					fontSize: mobile ? "11px" : "12px", lineHeight: "18px",
					whiteSpace: "nowrap",
					display: "inline-flex", alignItems: "center", justifyContent: "center",
					// 手机：网格第 2 列、排在时间标签同一行（日期行在其下）
					gridColumn: mobile ? "2" : undefined,
					order: mobile ? 2 : undefined,
					background: isDark() ? "#2547e0" : PALETTE.primary,
							borderColor: isDark() ? "#2547e0" : PALETTE.primary,
							color: PALETTE.onPrimary,
							opacity: loading ? 0.6 : 1,
						}),
						disabled: loading || refreshing,
						// 手动刷新：先折叠（读日志更新数据库）再加载（纯读库渲染）
						onClick: function () {
							setRefreshing(true);
							fetch("/token-monitor/fold", { method: "POST" })
								.catch(function () {})
								.then(function () { load(days, client, provider, model, focus, true, false, custom); });
						},
			}, refreshing ? t("usage.refreshing") : loading ? t("usage.loading") : t("usage.refresh"))),
				body,
				// 模型定价列表：放用量页最底部（数据来源之后），折叠展开
				(loading || error
					? null
					: h(ModelPricingPanel, { mobile: mobile })));
		}

		/* ---------------------------- 设置页（settings.section） ---------------------------- */

		var CONFIG_URL = "/token-monitor/config";
		/** 设置页初始/默认值（与服务端 PLUGIN_CONFIG_DEFAULTS 一致；cache 为空时回退到这里）。 */
		var SETTINGS_DEFAULTS = { defaultDays: 1, pollMs: 60, retentionDays: 60 };
		/** 共享的最近一次 overview（供头部徽标、用量页、设置页复用；设置页据此同步回显，避免异步闪帧）。 */
		var overviewCache = null;
		/** 余量轮询可选项（单位：秒；全链路存秒，需要毫秒处单独 ×1000）。 */
		var POLL_MS_OPTIONS = [30, 60, 120, 300, 600];
		/** 请求记录保留时间可选项（单位：天）。 */
		var RETENTION_OPTIONS = [30, 60, 90];

		/** 幂等注入插件 CSS：同一 id 只保留一个 <style>，内容变了就替换。
		 *  早期实现是"节点已存在就跳过"，导致**热替换后新规则永远不生效**（旧节点还在）——
		 *  必须整应用重启才看得到 CSS 改动。这里比较 textContent，HMR 后也能更新。 */
		function injectCss(id, css) {
			if (typeof document === "undefined") return;
			var sel = "style[data-plugin-css=\"" + id + "\"]";
			var tag = document.querySelector(sel);
			if (!tag) {
				tag = document.createElement("style");
				tag.dataset.pluginCss = id;
				document.head.appendChild(tag);
			}
			if (tag.textContent !== css) tag.textContent = css;
		}

		/** 取 layout 服务（主视图切换）：拿不到返回 null，调用方降级或干脆不渲染。 */
		function safeLayoutService() {
			try {
				var ctx = pluginCtxRef.current;
				var layout = ctx && typeof ctx.get === "function" ? ctx.get("layout") : null;
				return layout && typeof layout.selectPanel === "function" ? layout : null;
			} catch (_e) { return null; }
		}

		/**
		 * 打开 DSH 官方插件详情页（"插件 → 已安装 → 本插件"），让用户用官方入口更新。
		 *
		 * 三级降级（每级都 try/catch，任何一级不可用都往下走）：
		 *  ① pluginNavigation.openBundle(pkg) —— 官方插件管理器暴露的客户端服务，
		 *     直接 setView({kind:'package', name}) 打开详情页；
		 *  ② layout.selectPanel('plugins') —— 只切到插件列表页；
		 *  ③ openPluginSettings() —— 现有的设置页（自有升级通道）。
		 *
		 * 为什么不全用 ③：官方页面的「更新」走官方安装/重启流程，比我们自己的升级更正式；
		 * 但这两个服务都不是公开文档（见 docs/插件更新入口跳转官方插件页设计.md），
		 * 所以必须能降级，不能让按钮在旧版 DSH 上失效。
		 *
		 * @returns {boolean} 是否成功跳到官方页面（false = 落到设置页）
		 */
		function openOfficialPluginPage() {
			var ctx = pluginCtxRef.current;
			var pkg = "dsh-token-monitor";
			// ① 官方插件详情页
			try {
				var nav = ctx && typeof ctx.get === "function" ? ctx.get("pluginNavigation") : null;
				if (nav && typeof nav.openBundle === "function") {
					nav.openBundle(pkg);
					return true;
				}
			} catch (_e1) { /* 服务不存在/结构变了：降级 */ }
			// ② 插件列表页（详情页服务没有时至少进到插件中心）
			try {
				var layout = ctx && typeof ctx.get === "function" ? ctx.get("layout") : null;
				if (layout && typeof layout.selectPanel === "function") {
					layout.selectPanel("plugins");
					return true;
				}
			} catch (_e2) { /* 面板没注册/接口变了：降级 */ }
			// ③ 设置页（自有升级通道，老版本 DSH 也一直可用）
			openPluginSettings();
			return false;
		}

		/** 打开 DSH 设置面板并切到本插件设置页。
		 *
		 *  两步：**打开面板** + **选中本页**，各有各的办法。
		 *
		 *  ① 打开面板：宿主把「设置」注册成快捷键命令 `settings.open`
		 *     （dsh-client-ui-settings-general 的 ctx.shortcuts.register，与 Ctrl+, 同一入口），
		 *     命令的 resolve 只有 `modal` 一个前提，直接
		 *     `ctx.get('shortcuts').registry.invoke('settings.open', { modal: null })` 就能开，
		 *     等价于点「设置」菜单项，但不用去点账户菜单。
		 *     拿不到 shortcuts 服务时（老版本/未装配）退回 DOM：账户按钮 → 菜单项「设置」。
		 *
		 *  ② 选中本页：宿主没有等价 API（`openSection` 只在 shell store 内部，
		 *     只作为 props 传给 `settings.launcher` 的注册者），只能按 dshmarket
		 *     的同一套办法点导航行：`[role="dialog"] nav button` 按文案匹配。
		 *
		 *  全程 try/catch + 3s 超时放弃：入口结构变了只是这个按钮失效，不影响弹层其它功能。 */
		function openPluginSettings() {
			try {
				var want = t("settings.title");
				function navRows() {
					return document.querySelectorAll('[role="dialog"] nav button');
				}
				/** 面板已开就直接切页；返回是否命中。 */
				function pickOurRow() {
					var rows = navRows();
					for (var i = 0; i < rows.length; i += 1) {
						var text = (rows[i].textContent || "").trim();
						// 精确命中优先；退化到"包含"，容忍行内还有图标等文本节点
						if (text === want || text.indexOf(want) >= 0) {
							rows[i].click();
							return true;
						}
					}
					return false;
				}
				/** DOM 兜底：账户按钮（settings.launcher 的注册者）→ 菜单项「设置」。 */
				function openViaAccountMenu() {
					var opener = document.querySelector('[class*="triggerRow"] button');
					if (!opener) {
						var menuButtons = document.querySelectorAll('button[aria-haspopup="menu"]');
						if (menuButtons.length) opener = menuButtons[menuButtons.length - 1];
					}
					if (!opener) return;
					opener.click();
					var picked = false;
					var tick = setInterval(function () {
						if (!picked) {
							var items = document.querySelectorAll('[role="menuitem"]');
							for (var j = 0; j < items.length; j += 1) {
								var itemText = (items[j].textContent || "").trim();
								if (/^(设置|設定|Settings)/i.test(itemText) || itemText.indexOf("设置") === 0) {
									items[j].click();
									picked = true;
									break;
								}
							}
						}
						if (picked || pickOurRow()) clearInterval(tick);
					}, 100);
					setTimeout(function () { clearInterval(tick); }, 3000);
				}

				if (pickOurRow()) return; // 面板已打开：只切页

				// 面板一挂载就在**同一帧**切到本页：MutationObserver 回调是微任务，
				// 早于浏览器绘制，所以看不到"先闪一下别的页"。轮询（100ms）做不到这点。
				var stopped = false;
				var observer = null;
				var deadline = null;
				function cleanup() {
					stopped = true;
					if (observer) { observer.disconnect(); observer = null; }
					if (deadline) { clearTimeout(deadline); deadline = null; }
				}
				function tryPick() {
					if (stopped) return true;
					if (!pickOurRow()) return false;
					cleanup();
					return true;
				}
				if (typeof MutationObserver !== "undefined" && document.body) {
					observer = new MutationObserver(function () { tryPick(); });
					observer.observe(document.body, { childList: true, subtree: true });
				}
				deadline = setTimeout(function () {
					// 兜底：观察器没命中时退化为短轮询，最终强制收尾
					var polls = 0;
					var tick = setInterval(function () {
						polls += 1;
						if (tryPick() || polls > 20) { clearInterval(tick); cleanup(); }
					}, 100);
				}, 200);

				// ① 优先走宿主命令（与 Ctrl+, 同一条链路）
				var invoked = false;
				try {
					var ctxRef = pluginCtxRef.current;
					var sc = ctxRef && typeof ctxRef.get === "function" ? ctxRef.get("shortcuts") : null;
					var registry = sc && sc.registry;
					if (registry && typeof registry.invoke === "function") {
						registry.invoke("settings.open", { modal: null });
						invoked = true;
					}
				} catch (_e) { invoked = false; }
				if (!invoked) openViaAccountMenu();

				// 命令若同步打开（同一 tick 内已挂载），微任务里立刻补一次
				Promise.resolve().then(function () { tryPick(); });
			} catch (_ignored) { /* 设置面板结构变化：静默失败 */ }
		}

		// 设置页按钮交互（对齐官方插件配置卡片 discard/save 的 CSS：hover + disabled）。
		// discard（恢复）hover 文字变亮；save 无 hover；两按钮 disabled 时 0.4 透明度。
		if (typeof document !== "undefined") {
			injectCss("tm-settings-btn",
				".tm-settings-btn-ghost:hover:not(:disabled){color:var(--dsw-alias-label-primary)}" +
				".tm-settings-btn-primary:disabled,.tm-settings-btn-ghost:disabled{opacity:.4;cursor:default}");
		}

		// 数据来源操作列图标按钮交互（inline style 不支持 :hover）：
		// 普通图标 hover 加深 + 浅底；删除（tm-source-danger）hover 红色加深 + 浅红底；禁用降透明度。
		if (typeof document !== "undefined") {
			injectCss("tm-source-icon-btn",
				".tm-source-icon-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-interactive-bg-hover)}" +
				".tm-source-icon-btn.tm-source-danger:hover:not(:disabled){color:" + PALETTE.error + ";border-color:rgba(" + PALETTE.errorRgb + ",0.55);background:rgba(" + PALETTE.errorRgb + ",0.08)}" +
				".tm-source-icon-btn:disabled{opacity:.55;cursor:default}");
		}

		// 「有新版本」按钮交互（inline style 不支持 :hover / :focus-visible）：
		// 主色底从 10% → 18%，描边 30% → 50%；键盘聚焦给一圈主色 outline。
		if (typeof document !== "undefined") {
			injectCss("tm-update-btn",
				".tm-update-btn:hover{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent);" +
				"border-color:color-mix(in srgb, var(--dsw-alias-state-business-primary) 50%, transparent)}" +
				".tm-update-btn:focus-visible{outline:2px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent);outline-offset:1px}");
		}

		// 隐藏原生滚动条（仍可用滚轮/触摸滚动）：设置页与用量页共用。
		//  · 设置页：展开"已适配供应商"后滚动条占位会压缩内容宽度，导致布局左右跳动；
		//  · 用量页：内容长、滚动条常驻会挤压图表与表格宽度。
		// 注意只隐藏**主滚动条**：请求记录表格自己的横向滚动条（overflowX:auto）保留，
		// 窄屏下它是"这张表还能往右看"的唯一可见线索。
		if (typeof document !== "undefined") {
	injectCss("tm-noscroll",
		".tm-settings-scroll,.tm-usage-scroll{scrollbar-width:none;-ms-overflow-style:none}" +
		".tm-settings-scroll::-webkit-scrollbar,.tm-usage-scroll::-webkit-scrollbar{display:none;width:0;height:0}");

// 手机端数据来源卡片：表格 520px 最小宽，卡片自身横滑（气泡仍在卡片内滚动可见）
if (typeof document !== "undefined") {
	// 手机端数据来源：卡片横滑，但标题行 sticky 钉在左边——视觉上只有表格两行在滑。
	// （不能把 table 改成 display:block：thead/tbody 会各自成表，表头与数据列不再对齐。）
injectCss("tm-src-card",
	".tm-src-card{overflow-x:auto;-ms-overflow-style:none;scrollbar-width:none}" +
	".tm-src-card::-webkit-scrollbar{display:none;width:0;height:0}" +
	".tm-src-card>div:first-child{position:sticky;left:0;z-index:1;background:var(--dsw-alias-bg-base,transparent)}");
}

// 请求记录 / 使用排行的表格横滑：同样隐藏滚动条（与数据来源一致）
if (typeof document !== "undefined") {
	injectCss("tm-table-scroll",
		".tm-table-scroll{scrollbar-width:none;-ms-overflow-style:none}" +
		".tm-table-scroll::-webkit-scrollbar{display:none;width:0;height:0}");
}

// 手机端供应商统计图：横向滚动但不显示滚动条
if (typeof document !== "undefined") {
	injectCss("tm-bars-scroll",
		".tm-bars-scroll{scrollbar-width:none;-ms-overflow-style:none}" +
		".tm-bars-scroll::-webkit-scrollbar{display:none;width:0;height:0}");
}

// 手机端分页条：横滑但不显示滚动条
if (typeof document !== "undefined") {
	injectCss("tm-pager-scroll",
		".tm-pager-scroll{scrollbar-width:none;-ms-overflow-style:none}" +
		".tm-pager-scroll::-webkit-scrollbar{display:none;width:0;height:0}");
}
}

// 用量页视图页签（消耗分布 / 供应商统计 / 请求记录）：
// 宿主对 button 可能挂 ::before/::after 悬浮层，且不跟随我们内联的圆角 → hover 时出现直角底。
// 这里把自身圆角钉死、清掉伪元素层，并让 hover 底色同样带圆角。
if (typeof document !== "undefined") {
	injectCss("tm-usage-tab",
		".tm-usage-tab{position:relative;overflow:hidden;border-radius:6px}" +
		".tm-usage-tab::before,.tm-usage-tab::after{display:none!important}" +
		".tm-usage-tab:hover{background:var(--dsw-alias-interactive-bg-hover);border-radius:6px}" +
		".tm-usage-tab:focus{outline:none}" +
		".tm-usage-tab:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 45%,transparent);outline-offset:1px}");
}

		/** 仿 DSH 通用设置的一行：左（标题 + 说明）+ 右（控件）。数值对齐 ui-settings-general PermissionRow：
		 *  行 padding 16px 0、border-bottom；标题 14px/400/22px；说明 12px/400/18px；文本区 gap 4px、右侧留白 48px。 */
		function settingRow(title, desc, control) {
			return h("div", { style: {
				display: "flex", alignItems: "center", justifyContent: "space-between",
				gap: "8px", padding: "16px 0",
				borderBottom: "1px solid var(--dsw-alias-border-l2)",
			} },
				h("div", { style: { display: "flex", flexDirection: "column", gap: "4px", minWidth: 0, flex: "1 1 auto", paddingRight: "48px" } },
					h("div", { style: { fontSize: "14px", fontWeight: 400, lineHeight: "22px", color: "var(--dsw-alias-label-primary)" } }, title),
					desc ? h("div", { style: { fontSize: "12px", fontWeight: 400, lineHeight: "18px", color: "var(--dsw-alias-label-tertiary)" } }, desc) : null),
				h("div", { style: { flex: "none", display: "flex", alignItems: "center" } }, control));
		}

		/** 解析选项 label（支持函数，随语言切换重算）。 */
		function optionLabel(o) {
			return typeof o.label === "function" ? o.label() : o.label;
		}

		/** 官方 chevron-down 14px 图标：path 提取自 @deepseek-ai/dsh-client-ui-primitives 的 IconChevronDownOutline14
		 *  （该包被打包进 dsh web bundle、加载器不暴露，无法 import 组件；内联 svg 像素级复刻官方符号）。
		 *  open=true 时旋转 180° 朝上。 */
		function chevronDown14(open) {
			return h("svg", {
				width: 14, height: 14, viewBox: "0 0 14 14", fill: "none",
				style: { flex: "none", transform: open ? "rotate(180deg)" : "none" },
			},
				h("path", {
					d: "M11.8486 5.5L11.4238 5.92383L8.69727 8.65137C8.44157 8.90706 8.21562 9.13382 8.01172 9.29785C7.79912 9.46883 7.55595 9.61756 7.25 9.66602C7.08435 9.69222 6.91565 9.69222 6.75 9.66602C6.44405 9.61756 6.20088 9.46883 5.98828 9.29785C5.78438 9.13382 5.55843 8.90706 5.30273 8.65137L2.57617 5.92383L2.15137 5.5L3 4.65137L3.42383 5.07617L6.15137 7.80273C6.42595 8.07732 6.59876 8.24849 6.74023 8.3623C6.87291 8.46904 6.92272 8.47813 6.9375 8.48047C6.97895 8.48703 7.02105 8.48703 7.0625 8.48047C7.07728 8.47813 7.12709 8.46904 7.25977 8.3623C7.40124 8.24849 7.57405 8.07732 7.84863 7.80273L10.5762 5.07617L11 4.65137L11.8486 5.5Z",
					fill: "currentColor",
				}));
		}

		/** lucide 图标（内联 svg，stroke 跟随 currentColor）：数据来源表格操作用。
		 *  inline-block + verticalAlign:middle：参与按钮行盒（sourceBtn 的 lineHeight:16px），
		 *  与同行的文字按钮高度对齐。pathDs 为 lucide 图标的 path d 数组。 */
		function lucideIcon(pathDs) {
			return h("svg", {
				width: 14, height: 14, viewBox: "0 0 24 24", fill: "none",
				stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round",
				style: { flex: "none", display: "inline-block", verticalAlign: "middle" },
			}, pathDs.map(function (d, i) { return h("path", { key: i, d: d }); }));
		}

		/** lucide folder：打开目录。 */
		function folderIcon() {
			return lucideIcon(["M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"]);
		}

		/** lucide import：导入（框 + 向下箭头进入）。 */
		function fileInputIcon() {
			return lucideIcon(["M12 3v12", "m8 11 4 4 4-4", "M8 5H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-4"]);
		}

		/** lucide export：导出——直接复用 import 路径，整个图标上下翻转（scale(1,-1) 以中心为轴）。 */
		function fileOutputIcon() {
			var icon = fileInputIcon();
			icon.props.style = Object.assign({}, icon.props.style, { transform: "scale(1,-1)" });
			return icon;
		}

		/** lucide trash：删除。 */
		function trashIcon() {
			return lucideIcon(["M10 11v6", "M14 11v6", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6", "M3 6h18", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"]);
		}

		/** 胶囊形下拉 + 自定义弹层菜单（对齐 DSH PopupSelect：胶囊按钮、圆角浮层、hover 高亮、选中打勾）。
		 *  props: { value, options: [{ v, label }], onChange(v) } */
		function pillSelect(props) {
			var rootRef = React.useRef(null);
			var openState = React.useState(false), open = openState[0], setOpen = openState[1];
			var hoverState = React.useState(null), hovered = hoverState[0], setHovered = hoverState[1];
			React.useEffect(function () {
				if (!open) return;
				function onDown(e) {
					if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
				}
				document.addEventListener("mousedown", onDown);
				return function () { document.removeEventListener("mousedown", onDown); };
			}, [open]);
			var sel = props.options.find(function (o) { return o.v === props.value; }) || props.options[0];
			return h("div", { ref: rootRef, style: { position: "relative", display: "inline-flex" } },
				h("button", {
					type: "button",
					onClick: function () { setOpen(!open); },
					style: {
						display: "inline-flex", alignItems: "center", gap: "8px",
						height: "36px", borderRadius: "18px", padding: "0 14px",
						background: "var(--dsw-alias-bg-module-platform)", cursor: "pointer", boxSizing: "border-box",
						border: "none", fontFamily: "inherit", fontSize: "14px", lineHeight: "22px",
						color: "var(--dsw-alias-label-primary)",
					},
				},
					h("span", { style: { maxWidth: "220px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, sel ? optionLabel(sel) : ""),
					chevronDown14(open)),
				open ? h("div", { style: S.popMenu },
					props.options.map(function (o) {
						var selected = o.v === props.value;
						return h("button", {
							type: "button", key: o.v,
							onMouseEnter: function () { setHovered(o.v); },
							onMouseLeave: function () { setHovered(null); },
							onClick: function () { props.onChange(o.v); setOpen(false); },
							style: (selected || hovered === o.v) ? Object.assign({}, S.popItem, S.popItemHover) : S.popItem,
						},
							h("span", { style: { flex: "1 1 auto", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, optionLabel(o)),
							selected ? h("span", { style: S.popCheck }, "✓") : null);
					})) : null);
		}

		/** DSH 设置面板 → Token Monitor 页：默认时间窗 / 余量轮询间隔（秒）/ 请求记录保留时间，保存写回 config.json。
		 *  首次渲染直接用共享 overview 缓存（或服务端默认值）同步回显，不存在"加载中/失败"占位帧；异步拉取仅在
		 *  用户未改动时静默刷新，避免数值跳变。 */

		/** 模型定价面板（用量页底部）：当前正在生效的版本列表，新增/编辑（封口+插入新版）。
		 *  列：模型 / 定价模式(固定|峰谷) / 币种 / 输入(命中|未命中) / 输出 / 高峰时段 / 高峰倍率 / 开始时间 / 操作。
		 *  只列 start_time <= now < end_time 的行：已封口的旧档、未开始的已公布未来档都不出现，
		 *  调价时点一到，重新拉取即自动换成新档行（开始时间即切换时刻）。
		 *  峰谷模型：高峰时段标签只显示"时段"（工作日/周末/每天 + HH:mm-HH:mm）；
		 *  倍率是模型级独立字段（peak_multiplier，默认 ×2）：列表单列展示、编辑时单输入框。
		 *  编辑交互：点"编辑"→ 整行就地在原行编辑（模式/币种/价格/倍率/开始时间输入都在本行），
		 *  高峰时段列 = 标签（点 × 删除）+ "+" 按钮弹出浮层新增；无额外表格行。
		 *  开始时间可改：默认当前时刻，改未来 = 预约调价到点生效（保存 = 封口前档 + 插入新档）。
		 *  单位 = 元（或币种）/ 百万 token；缓存创建不维护（按 0）。 */
		function ModelPricingPanel(props) {
	var mobile = !!(props && props.mobile);
			var _e = React.useState(false), expanded = _e[0], setExpanded = _e[1];
			var _r = React.useState(null), rows = _r[0], setRows = _r[1];
			var _m = React.useState(null), msg = _m[0], setMsg = _m[1];
			var _d = React.useState(null), draft = _d[0], setDraft = _d[1];
			var _ad = React.useState("1-5"), addDays = _ad[0], setAddDays = _ad[1];
			var _as = React.useState("09:00"), addStart = _as[0], setAddStart = _as[1];
			var _ae = React.useState("12:00"), addEnd = _ae[0], setAddEnd = _ae[1];
			var _ao = React.useState(false), addOpen = _ao[0], setAddOpen = _ao[1];
			var _so = React.useState(false), startOpen = _so[0], setStartOpen = _so[1];

			var DAY_OPTIONS = [
				{ v: "1-5", l: LANG === "zh" ? "工作日" : "weekday" },
				{ v: "6,7", l: LANG === "zh" ? "周末" : "weekend" },
				{ v: "*", l: LANG === "zh" ? "每天" : "daily" },
			];
			var load = React.useCallback(function () {
				fetch("/token-monitor/model-prices", { headers: { accept: "application/json" } })
					.then(function (r) { return r.json(); })
					.then(function (d) { if (d && d.ok) { setRows(d.rows || []); setMsg(null); } })
					.catch(function () {});
			}, []);
			React.useEffect(function () { if (expanded) load(); }, [expanded, load]);
			var peakRootRef = React.useRef(null);
			var startRootRef = React.useRef(null);
			React.useEffect(function () {
				if (!addOpen && !startOpen) return undefined;
				var onPointerDown = function (e) {
					if (!(e.target instanceof Node)) return;
					if (peakRootRef.current && !peakRootRef.current.contains(e.target)) setAddOpen(false);
					if (startRootRef.current && !startRootRef.current.contains(e.target)) setStartOpen(false);
				};
				var onKeyDown = function (e) {
					if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setAddOpen(false); setStartOpen(false); }
				};
				document.addEventListener("pointerdown", onPointerDown);
				document.addEventListener("keydown", onKeyDown);
				return function () {
					document.removeEventListener("pointerdown", onPointerDown);
					document.removeEventListener("keydown", onKeyDown);
				};
			}, [addOpen, startOpen]);

			var fmtYuan = function (v) { return (v === null || v === undefined) ? "—" : String(Math.round(Number(v) * 1e4) / 1e4); };
			var fmtDate = function (ts) { return ts ? new Date(Number(ts) + 8 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ") : "—"; };
			// datetime-local 输入值（YYYY-MM-DDTHH:mm，本地墙钟 = 北京）：与 fmtDate 同一 +8h 约定
			var dtLocal = function (ms) { return ms ? new Date(Number(ms) + 8 * 3600 * 1000).toISOString().slice(0, 16) : ""; };
			// 本地"当天 00:00"的毫秒（浏览器本地时区 = 北京）
			var dayStartMs = function () { var d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
			var modeLabel = function (m) { return m === "time" ? t("settings.pricing.modeTime") : t("settings.pricing.modeFixed"); };
			var dayLabel = function (d) {
				var o = DAY_OPTIONS.filter(function (x) { return x.v === d; })[0];
				return o ? o.l : d;
			};
			// peak_windows JSON → windows 数组 [{days,start,end}]（倍率是模型级字段，不进窗口）
			var windowsOf = function (rule) {
				if (!rule) return [];
				try {
					var r = JSON.parse(rule);
					return ((r && r.windows) || []).map(function (w) {
						return { days: w.days, start: w.start, end: w.end };
					});
				} catch (_e) { return []; }
			};
			// 高峰时段标签：内容宽度自适应、流式换行（不做拉伸填充）；标签只显示时段（工作日/周末/每天 + HH:mm–HH:mm），倍率不进标签文字
			// onRemove：点标签删除（带红 ×）；onPick：点标签打开编辑（不带 ×）
			var chipGrid = function (list, onRemove, onPick) {
				if (!list || list.length === 0) return null;
				return h("div", { style: { display: "flex", flexWrap: "wrap", gap: "3px", alignItems: "center" } },
					list.map(function (w, i) {
						return h("span", {
							key: w.days + w.start + w.end + i,
							onClick: onRemove ? function () { onRemove(i); } : (onPick ? function () { onPick(i); } : undefined),
							"data-tip": onRemove ? (LANG === "zh" ? "点击移除" : "click to remove")
								: (onPick ? (LANG === "zh" ? "点击编辑" : "click to edit") : dayLabel(w.days) + " " + w.start + "–" + w.end),
							style: {
								display: "inline-flex", alignItems: "center", gap: "4px", flex: "none",
								background: "rgba(128,128,128,0.12)", borderRadius: "4px",
								padding: "1px 6px", fontSize: "11px", lineHeight: "16px",
								color: "var(--dsw-alias-label-secondary)", cursor: onRemove || onPick ? "pointer" : "default",
								whiteSpace: "nowrap", maxWidth: "100%",
							},
						},
							h("span", { style: { overflow: "hidden", textOverflow: "ellipsis" } },
								dayLabel(w.days) + " " + w.start + "–" + w.end),
							onRemove ? h("span", { style: { color: PALETTE.error, flex: "none" } }, "×") : null);
					}));
			};

			// 编辑/新增行的"高峰时段"列：标签可点开弹窗（无独立 "+"）；无标签时占位文字即入口；fixed 显示 —
			var peakEditorCell = function () {
				if (draft.priceMode !== "time") return mutedDash();
				var ws = draft.windows || [];
				var DAYS = DAY_OPTIONS.map(function (o) { return { id: o.v, label: o.l }; });
				var noPeak = h("span", {
					role: "button", tabIndex: 0,
					"data-tip": LANG === "zh" ? "点击添加高峰时段" : "Click to add peak hours",
					style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", textDecoration: "underline dotted", cursor: "pointer" },
					onClick: openPeakPanel,
					onKeyDown: function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openPeakPanel(); } },
				}, LANG === "zh" ? "（无高峰时段，点击添加）" : "(no peak, click to add)");
				return h("div", { ref: peakRootRef, style: { display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap", position: "relative" } },
					ws.length
						? chipGrid(ws, null, openPeakPanel)
						: noPeak,
					addOpen
						? h("div", { style: Object.assign({}, S.filterMenu, { left: 0, top: "calc(100% + 4px)", zIndex: 130, minWidth: "0", padding: "6px", maxHeight: "none", overflow: "visible", width: "auto" }) },
							h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
								ws.length
									? h("div", { style: { display: "flex", flexDirection: "column", gap: "3px" } },
										ws.map(function (w, i) {
											return h("div", { key: i, style: { display: "flex", alignItems: "center", gap: "4px" } },
												h(FilterSelect, {
													options: DAYS,
													value: w.days,
													minWidth: "84px",
													onChange: function (v) { patchWindow(i, Object.assign({}, w, { days: v })); },
												}),
												rowSeg(i, "start", "hh", "start hour"), segSep(":"), rowSeg(i, "start", "mm", "start minute"),
												segSep("–", { margin: "0 5px" }),
												rowSeg(i, "end", "hh", "end hour"), segSep(":"), rowSeg(i, "end", "mm", "end minute"),
												h("button", {
													type: "button",
													"data-tip": LANG === "zh" ? "删除该时段" : "remove",
													style: Object.assign({}, S.windowBtn, { flex: "none", width: "30px", height: "20px", padding: "0", marginLeft: "12px", boxSizing: "border-box", color: PALETTE.error, borderColor: "rgba(" + PALETTE.errorRgb + ",0.35)" }),
													onClick: function () { removeWindow(i); },
												}, h("svg", {
													width: "16", height: "16", viewBox: "0 0 16 16",
													fill: "none", stroke: "currentColor", strokeWidth: "1.7",
													strokeLinecap: "round",
													style: { display: "block", margin: "0 auto" },
												},
													h("line", { x1: "4", y1: "4", x2: "12", y2: "12" }),
													h("line", { x1: "12", y1: "4", x2: "4", y2: "12" }))));
										}))
									: null,
								h("div", { style: ws.length
									? { display: "flex", alignItems: "center", gap: "4px", borderTop: "1px solid var(--dsw-alias-border-l2)", paddingTop: "5px" }
									: { display: "flex", alignItems: "center", gap: "4px" } },
									h(FilterSelect, {
										options: DAYS,
										value: addDays,
										minWidth: "84px",
										onChange: function (v) { setAddDays(v); },
									}),
									timeSeg("start", "hh", "add start hour"), segSep(":"), timeSeg("start", "mm", "add start minute"),
									segSep("–", { margin: "0 5px" }),
									timeSeg("end", "hh", "add end hour"), segSep(":"), timeSeg("end", "mm", "add end minute"),
									h("button", {
										type: "button",
										"data-tip": LANG === "zh" ? "新增高峰时段" : "Add peak hour",
										style: Object.assign({}, S.windowBtn, { flex: "none", width: "30px", height: "20px", padding: "0", marginLeft: "12px", boxSizing: "border-box", color: PALETTE.success, borderColor: "rgba(" + PALETTE.successRgb + ",0.35)" }),
										onClick: addNewWindow,
									}, h("svg", {
										width: "16", height: "16", viewBox: "0 0 16 16",
										fill: "none", stroke: "currentColor", strokeWidth: "1.7",
										strokeLinecap: "round",
										style: { display: "block", margin: "0 auto" },
									},
										h("line", { x1: "8", y1: "4", x2: "8", y2: "12" }),
										h("line", { x1: "4", y1: "8", x2: "12", y2: "8" }))))))
						: null);
			};
			var beginEdit = function (row) {
				setDraft({
					editing: !!row,
					model: row ? row.model : "",
					priceMode: row ? row.mode : "fixed", // 新增默认"固定"（全天同价）；需要峰谷再切换
					currency: row ? row.currency : "CNY",
					cacheHitInput: row ? String(row.cacheHitInput) : "",
					input: row ? String(row.input) : "",
					output: row ? String(row.output) : "",
					multiplier: row && row.peakMultiplier != null ? String(row.peakMultiplier) : "2",
					windows: row ? windowsOf(row.peakWindows) : [],
					start: dtLocal(dayStartMs()), // 生效起点：默认当天 00:00；改未来 = 预约调价
				});
				setAddDays("1-5"); setAddStart("09:00"); setAddEnd("12:00");
			};
			var patch = function (k, v) { setDraft(function (d) { var n = {}; for (var x in d) n[x] = d[x]; n[k] = v; return n; }); };
			// 高峰时段弹窗：行内直接编辑（改即写草稿）；底部一行做新增
			var openPeakPanel = function () { setAddOpen(true); };
			var removeWindow = function (idx) {
				patch("windows", (draft.windows || []).filter(function (_, i) { return i !== idx; }));
			};
			var normTime = function (s) { var t = timePartsOf(s); return pad2(t.hh || "0") + ":" + pad2(t.mm || "0"); };
			var patchWindow = function (idx, w) {
				patch("windows", (draft.windows || []).map(function (x, i) { return i === idx ? w : x; }));
			};
			var setWindowTime = function (idx, field, part, raw) {
				var digits = String(raw == null ? "" : raw).replace(/\D/g, "");
				if (digits.length > 2) return;
				if (digits.length === 2 && part === "hh" && Number(digits) > 23) return;
				if (digits.length === 2 && part === "mm" && Number(digits) > 59) return;
				var w = (draft.windows || [])[idx];
				if (!w) return;
				var t = timePartsOf(w[field]);
				t[part] = digits;
				var next = {}; for (var x in w) next[x] = w[x];
				next[field] = (t.hh || "") + ":" + (t.mm || "");
				patchWindow(idx, next);
			};
			var addNewWindow = function () {
				if (addStart === "" || addEnd === "") return;
				patch("windows", (draft.windows || []).concat([{ days: addDays, start: normTime(addStart), end: normTime(addEnd) }]));
				setAddDays("1-5"); setAddStart("09:00"); setAddEnd("12:00");
			};
			// 开始时间 = 自绘"年-月-日 时:分"分段控件：draft.start 存 "YYYY-MM-DDTHH:mm"
			var pad2 = function (v) { v = String(v); return v.length === 1 ? "0" + v : v; };
			var startParts = function () {
				var s = (draft.start || "").split("T");
				var d = s[0] ? s[0].split("-") : [];
				var t = s[1] ? s[1].split(":") : [];
				return { y: d[0] || "", mo: d[1] || "", dd: d[2] || "", hh: t[0] || "", mm: t[1] || "" };
			};
			var setStartPart = function (key, raw) {
				var digits = String(raw == null ? "" : raw).replace(/\D/g, "");
				var p = startParts();
				if (key === "y") { if (digits.length > 4) return; }
				else if (digits.length > 2) return;
				// 越界只在位数打满时拦（1 位数字始终放行，方便连打）
				if (key === "mo" && digits.length === 2 && Number(digits) > 12) return;
				if (key === "dd" && digits.length === 2) {
					var yN = Number(p.y), moN = Number(p.mo);
					var maxD = (p.y && p.y.length >= 4 && p.mo && p.mo.length === 2 && yN >= 2000 && moN >= 1 && moN <= 12)
						? new Date(yN, moN, 0).getDate() : 31;
					if (Number(digits) > maxD) return;
				}
				if (key === "hh" && digits.length === 2 && Number(digits) > 23) return;
				if (key === "mm" && digits.length === 2 && Number(digits) > 59) return;
				p[key] = digits;
				patch("start", p.y + "-" + p.mo + "-" + p.dd + "T" + p.hh + ":" + p.mm);
			};
			var startSeg = function (key, label, w) {
				return h("input", {
					type: "text", inputMode: "numeric", maxLength: key === "y" ? 4 : 2,
					"aria-label": label,
					value: startParts()[key],
					style: {
						boxSizing: "border-box",
						width: w + "px", fontSize: "12px", lineHeight: "16px", padding: "1px 2px", textAlign: "center",
						border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "4px",
						background: "none", color: "var(--dsw-alias-label-primary)", outline: "none",
					},
					onChange: function (e) { setStartPart(key, e.target.value); },
				});
			};
			var segSep = function (ch, extra) {
				return h("span", { style: Object.assign({ color: "var(--dsw-alias-label-tertiary)", flex: "none" }, extra || {}) }, ch);
			};
			// 高峰时段的起止时间 = 同款自绘"时:分"分段输入（addStart/addEnd 存 "HH:mm"，输入过程允许 1 位原始数字）
			var timePartsOf = function (v) {
				var m = /^(\d*):(\d*)$/.exec(String(v == null ? "" : v));
				return m ? { hh: m[1], mm: m[2] } : { hh: "", mm: "" };
			};
			var setTimePart = function (kind, part, raw) {
				var digits = String(raw == null ? "" : raw).replace(/\D/g, "");
				if (digits.length > 2) return;
				if (digits.length === 2 && part === "hh" && Number(digits) > 23) return;
				if (digits.length === 2 && part === "mm" && Number(digits) > 59) return;
				var cur = kind === "start" ? addStart : addEnd;
				var t = timePartsOf(cur);
				t[part] = digits;
				var out = (t.hh || "") + ":" + (t.mm || "");
				if (kind === "start") setAddStart(out); else setAddEnd(out);
			};
			var segBoxS = {
				boxSizing: "border-box",
				width: "24px", fontSize: "12px", lineHeight: "16px", padding: "1px 2px", textAlign: "center",
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "4px",
				background: "none", color: "var(--dsw-alias-label-primary)", outline: "none",
			};
			var timeSeg = function (kind, part, label) {
				var cur = kind === "start" ? addStart : addEnd;
				var t = timePartsOf(cur);
				return h("input", {
					type: "text", inputMode: "numeric", maxLength: 2,
					"aria-label": label,
					value: t[part],
					style: segBoxS,
					onChange: function (e) { setTimePart(kind, part, e.target.value); },
				});
			};
			// 弹窗列表行内的时段分段输入：直接读写 draft.windows[idx] 的 start/end
			var rowSeg = function (idx, field, part, label) {
				var w = (draft.windows || [])[idx];
				if (!w) return null;
				var t = timePartsOf(w[field]);
				return h("input", {
					type: "text", inputMode: "numeric", maxLength: 2,
					"aria-label": label,
					value: t[part],
					style: segBoxS,
					onChange: function (e) { setWindowTime(idx, field, part, e.target.value); },
				});
			};
			var save = function () {
				if (!draft || !(draft.model && draft.model.trim())) return;
				setMsg(null);
				var isTime = draft.priceMode === "time";
				var mk = Number(draft.multiplier);
				var payload = {
					model: draft.model.trim(),
					mode: draft.priceMode, currency: draft.currency,
					cacheHitInput: Number(draft.cacheHitInput), input: Number(draft.input),
					output: Number(draft.output), cacheCreate: 0,
				};
				if (draft.start) {
					// 输入过程允许原始 1–2 位数字；保存时校验并补零成标准 "YYYY-MM-DDTHH:mm"
					var ps2 = startParts();
					var year2 = ps2.y, mo2 = ps2.mo, dd2 = ps2.dd, hh2 = ps2.hh, mm2 = ps2.mm;
					if (!/^\d{4}$/.test(year2)) { setMsg(LANG === "zh" ? "开始时间需补全年份（4 位数字）" : "Year must be 4 digits"); return; }
					if (mo2 === "" || dd2 === "" || hh2 === "" || mm2 === "") { setMsg(LANG === "zh" ? "开始时间不完整，请补全月/日/时/分" : "Start time is incomplete"); return; }
					var moN2 = Number(mo2), ddN2 = Number(dd2), hhN2 = Number(hh2), mmN2 = Number(mm2);
					if (moN2 < 1 || moN2 > 12 || hhN2 > 23 || mmN2 > 59) { setMsg(LANG === "zh" ? "开始时间的月/日/时/分超出范围" : "Start time out of range"); return; }
					var maxD2 = new Date(Number(year2), moN2, 0).getDate();
					if (ddN2 < 1 || ddN2 > maxD2) { setMsg(LANG === "zh" ? "该月份没有这一天" : "Invalid day for month"); return; }
					payload.startTime = Date.parse(year2 + "-" + pad2(mo2) + "-" + pad2(dd2) + "T" + pad2(hh2) + ":" + pad2(mm2));
				}
				if (isTime) {
					payload.multiplier = isFinite(mk) && mk > 0 ? mk : 2;
					payload.windows = draft.windows; // 空数组 = 无高峰（全天按基础价），显式传
				}
				fetch("/token-monitor/model-prices", {
					method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
					body: JSON.stringify(payload),
				}).then(function (r) { return r.json(); })
					.then(function (d) {
						if (d && d.ok) { setDraft(null); setMsg(t("settings.pricing.saved")); load(); }
						else setMsg((d && d.error) || t("settings.pricing.saveFailed"));
					})
					.catch(function () { setMsg(t("settings.pricing.saveFailed")); });
			};

			var numCell = function (v) { return h("td", { style: { textAlign: "left", padding: "6px 8px", borderBottom: "1px solid var(--dsw-alias-border-l2)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" } }, fmtYuan(v)); };
			var td = { textAlign: "left", padding: "6px 8px", borderBottom: "1px solid var(--dsw-alias-border-l2)", whiteSpace: "nowrap" };
			var tdWrap = { textAlign: "left", padding: "6px 8px", borderBottom: "1px solid var(--dsw-alias-border-l2)", whiteSpace: "normal" };
			var inputS = Object.assign({}, S.windowBtn, { width: "76px", padding: "2px 6px", textAlign: "left", outline: "none" });

			// 编辑输入区（替换数据行的下方展开；编辑已有行时，时段标签保留在数据行上点删，这里不再重复）
			// 字段输入控件（与所在列同宽）与高峰倍率输入
			var editFill = function () { return Object.assign({}, inputS, { width: "100%", boxSizing: "border-box", minWidth: "0" }); };
			var editNum = function (k) {
				var fill = editFill();
				return h("input", { style: fill, type: "number", step: "any", min: "0", value: draft[k],
					onChange: function (e) { patch(k, e.target.value); } });
			};
			var editMultInput = function (fill) {
				return h("input", { style: fill, type: "number", step: "any", min: "0.1", value: draft.multiplier,
					"data-tip": LANG === "zh" ? "高峰倍率（默认 2）" : "peak multiplier (default 2)",
					onChange: function (e) { patch("multiplier", e.target.value); } });
			};
			var actionBtns = function () {
				return h("span", { style: { display: "inline-flex", gap: "4px" } },
					h("button", { type: "button", style: S.windowBtn, onClick: function () { setDraft(null); } }, t("settings.pricing.cancel")),
					h("button", { type: "button", style: S.windowBtn, onClick: save }, t("settings.pricing.save")));
			};
			// 新增模型（无数据行）：整行字段输入 + 峰谷时高峰时段管理行（点标签删除、右侧新增）
			var editableRows = function () {
				var isTime = draft.priceMode === "time";
				var fill = editFill();
				var rows2 = [];
				rows2.push(h("tr", { key: "__new" },
					h("td", { style: Object.assign({}, td, { paddingLeft: 0 }) }, h("input", { style: fill, placeholder: t("settings.pricing.namePlaceholder"), value: draft.model, onChange: function (e) { patch("model", e.target.value); } })),
					h("td", { style: td }, h(FilterSelect, {
						options: [
							{ id: "time", label: t("settings.pricing.modeTime") },
							{ id: "fixed", label: t("settings.pricing.modeFixed") },
						],
						value: draft.priceMode,
						minWidth: "0",
						rootStyle: { width: "100%" },
						style: Object.assign({}, S.windowBtn, { width: "100%", padding: "2px 6px" }),
						onChange: function (v) { patch("priceMode", v); },
					})),
					h("td", { style: td }, h(FilterSelect, {
						options: [
							{ id: "CNY", label: "CNY" },
							{ id: "USD", label: "USD" },
						],
						value: draft.currency,
						minWidth: "0",
						rootStyle: { width: "100%" },
						style: Object.assign({}, S.windowBtn, { width: "100%", padding: "2px 6px" }),
						onChange: function (v) { patch("currency", v); },
					})),
					h("td", { style: td }, editNum("cacheHitInput")),
					h("td", { style: td }, editNum("input")),
					h("td", { style: td }, editNum("output")),
					h("td", { style: tdWrap }, peakEditorCell()),
					h("td", { style: td }, isTime ? editMultInput(fill) : mutedDash()),
					h("td", { style: td }, h("div", { ref: startRootRef, style: { position: "relative", width: "100%" } },
						h("button", {
							type: "button",
							"data-tip": LANG === "zh" ? "生效起点：默认当天 00:00；选未来日期 = 预约调价，到点自动生效" : "Effective from (click to change)",
							style: Object.assign({}, S.windowBtn, {
								width: "100%", padding: "2px 6px", fontSize: "11px",
								display: "inline-flex", justifyContent: "space-between", alignItems: "center",
							}),
							onClick: function () { setStartOpen(!startOpen); },
						},
							h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
								(draft.start || dtLocal(Date.now())).replace("T", " ")),
							h("svg", {
								width: "10", height: "6", viewBox: "0 0 10 6",
								fill: "none", stroke: "currentColor", strokeWidth: "1.5",
								strokeLinecap: "round", strokeLinejoin: "round",
								style: { flex: "none", marginLeft: "6px" },
							}, h("path", { d: startOpen ? "M1 5l4-4 4 4" : "M1 1l4 4 4-4" }))),
						startOpen
							? h("div", {
								style: Object.assign({}, S.filterMenu, { right: 0, left: "auto", top: "calc(100% + 4px)", zIndex: 130, minWidth: "150px", padding: "6px", width: "auto" }),
							},
								h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
									h("div", { style: { display: "flex", alignItems: "center", gap: "2px" } },
										startSeg("y", LANG === "zh" ? "年" : "year", 36),
										segSep("-"),
										startSeg("mo", LANG === "zh" ? "月" : "month", 22),
										segSep("-"),
										startSeg("dd", LANG === "zh" ? "日" : "day", 22),
										segSep("·", { margin: "0 8px" }),
										startSeg("hh", LANG === "zh" ? "时" : "hour", 20),
										segSep(":"),
										startSeg("mm", LANG === "zh" ? "分" : "minute", 20)),
									h("span", { style: { fontSize: "11px", lineHeight: "16px", color: "var(--dsw-alias-label-tertiary)" } },
										LANG === "zh"
											? "默认当天（保存即刻生效）"
											: "Today by default (effective immediately)")))
							: null)),
					h("td", { style: Object.assign({}, td, { paddingRight: 0, whiteSpace: "nowrap" }) }, actionBtns())));
				// 新增行的补充说明：新定价只影响之后采集的记录；历史要按新价重算，得删来源重采
				rows2.push(h("tr", { key: "__new-note" },
					h("td", {
						colSpan: 9,
						style: Object.assign({}, td, {
							paddingLeft: 0, borderTop: "none",
							color: "var(--dsw-alias-label-tertiary)", fontSize: "11px", lineHeight: "16px",
						}),
					},
						LANG === "zh"
							? "历史费用不随新价重算。「未定价」的记录会在重启后按发生时间重新取价补算（早于开始时间的仍无价）"
							: "Existing costs are not recalculated. Unpriced records are repriced by their own time after restart (those earlier than the start time stay unpriced)")));
				return rows2;
			};
			// 编辑已有模型：原行就地全字段输入（高峰时段标签 + "+" 新增都在高峰时段列内完成）
			var editRows = function (row) {
				var isTime = draft.priceMode === "time";
				var fill = editFill();
				var out = [];
				out.push(h("tr", { key: "__edit-" + draft.model },
					h("td", { style: Object.assign({}, td, { paddingLeft: 0 }) }, h("span", {
						"data-tip": draft.model,
						style: { color: "var(--dsw-alias-label-tertiary)", display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
					}, draft.model)),
					h("td", { style: td }, h(FilterSelect, {
						options: [
							{ id: "time", label: t("settings.pricing.modeTime") },
							{ id: "fixed", label: t("settings.pricing.modeFixed") },
						],
						value: draft.priceMode,
						minWidth: "0",
						rootStyle: { width: "100%" },
						style: Object.assign({}, S.windowBtn, { width: "100%", padding: "2px 6px" }),
						onChange: function (v) { patch("priceMode", v); },
					})),
					h("td", { style: td }, h(FilterSelect, {
						options: [
							{ id: "CNY", label: "CNY" },
							{ id: "USD", label: "USD" },
						],
						value: draft.currency,
						minWidth: "0",
						rootStyle: { width: "100%" },
						style: Object.assign({}, S.windowBtn, { width: "100%", padding: "2px 6px" }),
						onChange: function (v) { patch("currency", v); },
					})),
					h("td", { style: td }, editNum("cacheHitInput")),
					h("td", { style: td }, editNum("input")),
					h("td", { style: td }, editNum("output")),
					h("td", { style: tdWrap }, peakEditorCell()),
					h("td", { style: td }, isTime ? editMultInput(fill) : mutedDash()),
					h("td", { style: td }, h("div", { ref: startRootRef, style: { position: "relative", width: "100%" } },
						h("button", {
							type: "button",
							"data-tip": LANG === "zh" ? "生效起点：默认当天 00:00；选未来日期 = 预约调价，到点自动生效" : "Effective from (click to change)",
							style: Object.assign({}, S.windowBtn, {
								width: "100%", padding: "2px 6px", fontSize: "11px",
								display: "inline-flex", justifyContent: "space-between", alignItems: "center",
							}),
							onClick: function () { setStartOpen(!startOpen); },
						},
							h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
								(draft.start || dtLocal(Date.now())).replace("T", " ")),
							h("svg", {
								width: "10", height: "6", viewBox: "0 0 10 6",
								fill: "none", stroke: "currentColor", strokeWidth: "1.5",
								strokeLinecap: "round", strokeLinejoin: "round",
								style: { flex: "none", marginLeft: "6px" },
							}, h("path", { d: startOpen ? "M1 5l4-4 4 4" : "M1 1l4 4 4-4" }))),
						startOpen
							? h("div", {
								style: Object.assign({}, S.filterMenu, { right: 0, left: "auto", top: "calc(100% + 4px)", zIndex: 130, minWidth: "150px", padding: "6px", width: "auto" }),
							},
								h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
									h("div", { style: { display: "flex", alignItems: "center", gap: "2px" } },
										startSeg("y", LANG === "zh" ? "年" : "year", 36),
										segSep("-"),
										startSeg("mo", LANG === "zh" ? "月" : "month", 22),
										segSep("-"),
										startSeg("dd", LANG === "zh" ? "日" : "day", 22),
										segSep("·", { margin: "0 8px" }),
										startSeg("hh", LANG === "zh" ? "时" : "hour", 20),
										segSep(":"),
										startSeg("mm", LANG === "zh" ? "分" : "minute", 20)),
									h("span", { style: { fontSize: "11px", lineHeight: "16px", color: "var(--dsw-alias-label-tertiary)" } },
										LANG === "zh"
											? "默认当天（保存即刻生效）"
											: "Today by default (effective immediately)")))
							: null)),
					h("td", { style: Object.assign({}, td, { paddingRight: 0, whiteSpace: "nowrap" }) }, actionBtns())));
				return out;
			};
			var fmtMult = function (v) { return v == null ? "" : String(Math.round(Number(v) * 100) / 100); };
			var mutedDash = function () { return h("span", { style: { color: "var(--dsw-alias-label-tertiary)" } }, "—"); };
			// 数据行：当前生效价只读展示（模型列显示 id；展示名暂不启用）
			var viewRow = function (row) {
				var ws = windowsOf(row.peakWindows);
				return h("tr", { key: row.model },
					h("td", {
						"data-tip": row.model,
						style: Object.assign({}, td, { paddingLeft: 0, color: "var(--dsw-alias-label-primary)", overflow: "hidden", textOverflow: "ellipsis" }),
					}, row.model),
					h("td", { style: td }, modeLabel(row.mode)),
					h("td", { style: td }, row.currency),
					numCell(row.cacheHitInput), numCell(row.input), numCell(row.output),
					h("td", { style: tdWrap },
						row.mode === "time" && ws.length
							? chipGrid(ws)
							: mutedDash()),
					h("td", { style: td },
						row.mode === "time" && row.peakMultiplier != null
							? "×" + fmtMult(row.peakMultiplier)
							: mutedDash()),
					h("td", { style: td }, fmtDate(row.startTime)),
					h("td", { style: Object.assign({}, td, { paddingRight: 0 }) },
						h("button", { type: "button", style: S.windowBtn, onClick: function () { beginEdit(row); } }, t("settings.pricing.edit"))));
			};

			var thead = h("thead", null, h("tr", null,
				h("th", { style: Object.assign({}, thSt(), { paddingLeft: 0, width: "15%" }) }, t("settings.pricing.colModel")),
				h("th", { style: Object.assign({}, thSt(), { width: "6%" }) }, t("settings.pricing.colMode")),
				h("th", { style: Object.assign({}, thSt(), { width: "6%" }) }, t("settings.pricing.colCurrency")),
				h("th", { style: Object.assign({}, thSt(), { width: "8%" }) }, t("settings.pricing.colCacheHit")),
				h("th", { style: Object.assign({}, thSt(), { width: "8%" }) }, t("settings.pricing.colInput")),
				h("th", { style: Object.assign({}, thSt(), { width: "5%" }) }, t("settings.pricing.colOutput")),
				h("th", { style: Object.assign({}, thSt(), { width: "23%" }) }, t("settings.pricing.colPeak")),
				h("th", { style: Object.assign({}, thSt(), { width: "6%" }) }, t("settings.pricing.colMultiplier")),
				h("th", { style: Object.assign({}, thSt(), { width: "11%" }) }, t("settings.pricing.colSince")),
				h("th", { style: Object.assign({}, thSt(), { width: "12%", paddingRight: 0 }) }, t("settings.pricing.colAction"))));
			function thSt() { return { textAlign: "left", padding: "4px 8px", color: "var(--dsw-alias-label-tertiary)", fontWeight: 500, borderBottom: "1px solid var(--dsw-alias-border-l2)", whiteSpace: "nowrap" }; }

			var trs = [];
			(rows || []).forEach(function (row) {
				if (draft && draft.editing && draft.model === row.model) {
					var es = editRows(row);                // 原行就地编辑（高峰时段列内含标签点删 + "+" 浮层新增）
					for (var i = 0; i < es.length; i++) trs.push(es[i]);
				} else trs.push(viewRow(row));
			});
			if (draft && !draft.editing) {
				var ns = editableRows();
				for (var j = 0; j < ns.length; j++) trs.push(ns[j]);
			}
			if (!draft || draft.editing) {
				// 底部"新增"空行：平时常驻；编辑已有行时保留；仅"新增草稿"编辑中隐藏（避免重复入口）
				trs.push(h("tr", { key: "__add-row", style: { background: "transparent" } },
					h("td", {
						colSpan: 9,
						style: Object.assign({}, td, { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px" }),
					},
						LANG === "zh" ? "＋ 为其它模型添加定价" : "＋ Add pricing for another model"),
					h("td", { style: Object.assign({}, td, { paddingRight: 0, whiteSpace: "nowrap" }) },
						h("button", {
							type: "button",
							"data-tip": LANG === "zh" ? "新增定价行" : "Add a pricing row",
							style: Object.assign({}, S.windowBtn, { color: "var(--dsw-alias-label-secondary)" }),
							onClick: function () { beginEdit(null); },
						}, t("settings.pricing.add")))));
			}

	// 手机：非编辑态用卡片列表（点「编辑」回到表格编辑区，字段多、仍需横滑）
	var mobileCard = function (row) {
		var ws = windowsOf(row.peakWindows);
		return h("div", {
			key: row.model,
			style: { border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "8px", padding: "8px 10px", display: "flex", flexDirection: "column", gap: "4px" },
		},
			h("div", { style: { display: "flex", alignItems: "center", gap: "6px" } },
				h("span", { style: { fontWeight: 500, fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, row.model),
				h("span", { style: { flex: 1 } }),
				h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" } }, row.currency),
				h("button", {
					type: "button",
					style: Object.assign({}, S.windowBtn, { padding: "2px 6px", fontSize: "11px" }),
					onClick: function () { beginEdit(row); },
				}, t("settings.pricing.edit"))),
			h("div", { style: { display: "flex", flexWrap: "wrap", gap: "10px", fontSize: "11px", color: "var(--dsw-alias-label-secondary)" } },
				h("span", null, t("settings.pricing.colCacheHit") + " " + String(row.cacheHitInput)),
				h("span", null, t("settings.pricing.colInput") + " " + String(row.input)),
				h("span", null, t("settings.pricing.colOutput") + " " + String(row.output))),
			h("div", { style: { display: "flex", alignItems: "center", gap: "6px", fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", flexWrap: "wrap" } },
				row.mode === "time" && ws.length ? h("span", { style: { display: "inline-flex", flexWrap: "wrap", gap: "4px" } }, chipGrid(ws)) : h("span", null, "—"),
				row.mode === "time" && row.peakMultiplier != null ? h("span", null, "×" + fmtMult(row.peakMultiplier)) : null),
			h("div", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" } }, fmtDate(row.startTime)));
	};

	// 手机编辑态：纵向卡片表单（字段全部竖排，不再横滑）
	var mobileEditCard = function () {
		var isTime = draft.priceMode === "time";
		var fill = Object.assign({}, editFill(), { width: "100%" });
		var label = function (text, node) {
			return h("label", { style: { display: "flex", flexDirection: "column", gap: "3px", fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" } },
				h("span", null, text), node);
		};
		var seg = function (k, ph) {
			return h("input", {
				style: fill, type: "number", step: "any", min: "0", value: draft[k],
				placeholder: ph,
				onChange: function (e) { patch(k, e.target.value); },
			});
		};
		return h("div", {
			style: {
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "8px",
				padding: "8px 10px", display: "flex", flexDirection: "column", gap: "8px",
				boxSizing: "border-box",
			},
		},
			draft.editing
				? h("div", { style: { fontSize: "12px", fontWeight: 500 } }, draft.model)
				: label(LANG === "zh" ? "模型" : "model", h("input", {
					style: fill, placeholder: t("settings.pricing.modelPlaceholder"),
					value: draft.model || "",
					onChange: function (e) { patch("model", e.target.value); },
				})),
			h("div", { style: { display: "flex", gap: "8px" } },
				label(LANG === "zh" ? "定价方式" : "mode", h(FilterSelect, {
					options: [
						{ id: "time", label: t("settings.pricing.modeTime") },
						{ id: "fixed", label: t("settings.pricing.modeFixed") },
					],
					value: draft.priceMode, minWidth: "0",
					rootStyle: { width: "100%" },
					style: Object.assign({}, S.windowBtn, { width: "100%", padding: "2px 6px" }),
					onChange: function (v) { patch("priceMode", v); },
				})),
				label(LANG === "zh" ? "币种" : "currency", h(FilterSelect, {
					options: [{ id: "CNY", label: "CNY" }, { id: "USD", label: "USD" }],
					value: draft.currency, minWidth: "0",
					rootStyle: { width: "100%" },
					style: Object.assign({}, S.windowBtn, { width: "100%", padding: "2px 6px" }),
					onChange: function (v) { patch("currency", v); },
				}))),
			h("div", { style: { display: "flex", gap: "8px" } },
				label(t("settings.pricing.colCacheHit"), seg("cacheHitInput", "0")),
				label(t("settings.pricing.colInput"), seg("input", "0")),
				label(t("settings.pricing.colOutput"), seg("output", "0"))),
			isTime
				? h("div", { style: { display: "flex", flexDirection: "column", gap: "4px" } },
					h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" } }, t("settings.pricing.colPeak")),
					peakEditorCell(),
					label(t("settings.pricing.colMultiplier"), editMultInput(fill)))
				: null,
			h("div", { style: { display: "flex", justifyContent: "flex-end", gap: "6px" } }, actionBtns()));
	};

			var body = null;
			if (rows === null) body = h("div", { style: S.muted }, t("settings.pricing.loading"));
			else if (trs.length === 0) body = h("div", { style: S.muted }, t("settings.pricing.noData"));
			else body = h("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: "12px", tableLayout: "fixed" } },
				thead, h("tbody", null, trs));

	// 手机：只读态改成卡片列表；编辑/新增态仍用表格（字段多，横滑可编辑）
	if (mobile && rows && rows.length && !draft) {
		body = h("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } },
			rows.map(mobileCard),
			// 卡片列表里也要有新增入口（原来只在表格底部）
			h("button", {
				type: "button",
				style: Object.assign({}, S.windowBtn, {
					width: "100%", padding: "6px 8px", fontSize: "11px", lineHeight: "16px",
					borderStyle: "dashed", justifyContent: "center",
					color: "var(--dsw-alias-label-secondary)",
				}),
				onClick: function () { beginEdit(null); },
			}, t("settings.pricing.add")));
	}
	// 手机编辑/新增态：表格给足 760px 再横向滚动，输入框不被压扁
	if (mobile && draft) {
		// 编辑态也走卡片表单（字段竖排，不再横滑）
		body = mobileEditCard();
	}

			return h("div", { style: S.usageCard },
				h("div", {
					role: "button", tabIndex: 0,
					onClick: function () { setExpanded(!expanded); },
					onKeyDown: function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setExpanded(!expanded); } },
					style: { width: "100%", display: "flex", alignItems: "center", gap: "2px", cursor: "pointer", padding: "0", fontFamily: "inherit" },
				},
					h("div", { style: S.usageCardTitle }, t("settings.pricing.title")),
					// 提示文案较长（含"已有记录不重算"），放开换行；不设 nowrap 以免在窄屏挤掉标题
					h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", lineHeight: "16px" } },
						t(mobile ? "settings.pricing.hintMobile" : "settings.pricing.hint")),
					h("span", { style: { flex: "1 1 auto" } }),
					chevronDown14(expanded)),
				expanded
					? h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
						msg ? h("div", { style: { fontSize: "11px", color: PALETTE.success, lineHeight: "16px" } }, msg) : null,
						body)
					: null);
		}

		/** 版本号前 3 段数值比较（"1.0.6" 与 "v1.0.6" 视为同一个版本）。 */
		function sameVer(a, b) {
			if (!a || !b) return false;
			var part = function (x) {
				return String(x).split(".").slice(0, 3).map(function (n) { return parseInt(n, 10) || 0; });
			};
			var x = part(a), y = part(b);
			return x[0] === y[0] && x[1] === y[1] && x[2] === y[2];
		}

		/** 数据来源卡"最近同步"：最近一次有新增的同步导入了多少条（无记录显示 —）。 */
function fmtSyncRows(x) {
	if (!x) return "—";
	return t("src.syncRows", { n: x.imported });
}

/* ── 窄屏判定 ────────────────────────────────────────────────────────────
 * 0.3 起每个 Slot 组件的 props 上带 `useMediaQuery` / `useMobile`（官方
 * `dsh-client-ui-responsive` 注入）；0.2.2 及更早没有这些 props，回退到
 * `matchMedia` 监听。两者都是"未挂载就不订阅"，卸载时清理。
 *
 * 之所以拆成三个小函数：hooks 必须无条件调用，不能在同一条组件里 `if` 着调，
 * 所以"有 hook / 没 hook"各用一个组件承载，由 NarrowGate 二选一。
 */
var NARROW_QUERY = "(max-width: 520px)";

function NarrowGate(props) {
	return (props && typeof props.useMediaQuery === "function")
		? h(NarrowWithHook, props)
		: h(NarrowWithMedia, props);
}

function NarrowWithHook(props) {
	var narrow = props.useMediaQuery(NARROW_QUERY);
	return props.children(narrow);
}

function NarrowWithMedia(props) {
	var st = React.useState(function () {
		try {
			return !!(window && window.matchMedia && window.matchMedia(NARROW_QUERY).matches);
		} catch (_e) { return false; }
	});
	React.useEffect(function () {
		var mq;
		try { mq = window && window.matchMedia ? window.matchMedia(NARROW_QUERY) : null; } catch (_e) { mq = null; }
		if (!mq) return undefined;
		var onChange = function (e) { st[1](!!e.matches); };
		if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
		else if (typeof mq.addListener === "function") mq.addListener(onChange);
		return function () {
			if (typeof mq.removeEventListener === "function") mq.removeEventListener("change", onChange);
			else if (typeof mq.removeListener === "function") mq.removeListener(onChange);
		};
	}, []);
	return props.children(st[0]);
}

/** 已适配供应商清单：宽屏用表格（保留供应商 rowSpan），窄屏改成一卡一家。 */
function AdaptersBody(props) {
	var groups = props.groups || [];
	if (props.narrow) {
		var cards = [];
		groups.forEach(function (g) {
			(g.providers || []).forEach(function (p) {
				cards.push(h("div", {
					key: p.id,
					style: {
						display: "flex", flexDirection: "column", gap: "2px",
						padding: "8px 10px", boxSizing: "border-box",
						border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "8px",
					},
				},
					h("div", { style: { display: "flex", alignItems: "center", gap: "6px" } },
						h("span", { style: { fontSize: "12px", fontWeight: 500, lineHeight: "18px", color: "var(--dsw-alias-label-primary)" } },
							p.provider),
						h("span", { style: { flex: 1 } }),
						h("span", { style: { fontSize: "11px", lineHeight: "16px", color: p.verified ? PALETTE.success : "var(--dsw-alias-label-tertiary)" } },
							p.verified ? t("settings.adapters.verified") : t("settings.adapters.pending"))),
					h("div", { style: { fontSize: "11px", lineHeight: "16px", color: "var(--dsw-alias-label-tertiary)" } },
						(g.vendor || "—") + " · " + t("settings.adapters.colAdapted") + "：" + (p.adapted ? t("settings.adapters.yes") : "—"))));
			});
		});
		return h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } }, cards);
	}
	return h("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: "12px" } },
		h("thead", null, h("tr", null,
			h("th", { style: { textAlign: "left", padding: "4px 8px 4px 0", color: "var(--dsw-alias-label-tertiary)", fontWeight: 500, borderBottom: "1px solid var(--dsw-alias-border-l2)" } }, t("settings.adapters.colVendor")),
			h("th", { style: { textAlign: "left", padding: "4px 8px", color: "var(--dsw-alias-label-tertiary)", fontWeight: 500, borderBottom: "1px solid var(--dsw-alias-border-l2)" } }, t("settings.adapters.colProvider")),
			h("th", { style: { textAlign: "left", padding: "4px 8px", color: "var(--dsw-alias-label-tertiary)", fontWeight: 500, borderBottom: "1px solid var(--dsw-alias-border-l2)" } }, t("settings.adapters.colAdapted")),
			h("th", { style: { textAlign: "left", padding: "4px 0 4px 8px", color: "var(--dsw-alias-label-tertiary)", fontWeight: 500, borderBottom: "1px solid var(--dsw-alias-border-l2)" } }, t("settings.adapters.colVerified")))),
		h("tbody", null, groups.reduce(function (rows, g) {
			var cellStyle = { padding: "6px 8px", borderBottom: "1px solid var(--dsw-alias-border-l2)" };
			(g.providers || []).forEach(function (p, pi) {
				rows.push(h("tr", { key: p.id },
					pi === 0
						? h("td", { rowSpan: g.providers.length, style: Object.assign({}, cellStyle, { paddingLeft: 0, color: "var(--dsw-alias-label-primary)", verticalAlign: "middle" }) }, g.vendor)
						: null,
					h("td", { style: Object.assign({}, cellStyle, { color: "var(--dsw-alias-label-primary)" }) }, p.provider),
					h("td", { style: Object.assign({}, cellStyle, { color: "var(--dsw-alias-label-secondary)" }) }, p.adapted ? t("settings.adapters.yes") : "—"),
					h("td", { style: Object.assign({}, cellStyle, { paddingRight: 0, color: p.verified ? PALETTE.success : "var(--dsw-alias-label-tertiary)" }) },
						p.verified ? t("settings.adapters.verified") : t("settings.adapters.pending"))));
			});
			return rows;
		}, [])));
}

function SettingsView(props) {
			var init = (overviewCache && overviewCache.pluginSettings) ? overviewCache.pluginSettings : SETTINGS_DEFAULTS;
			var cfgState = React.useState(init);            // 生效配置（缓存或服务端默认）
			var cfg = cfgState[0], setCfg = cfgState[1];
			var draftState = React.useState(init);          // 表单草稿，首帧即回显
			var draft = draftState[0], setDraft = draftState[1];
			var uiState = React.useState({ saving: false, savedAt: 0, err: "" });
			var busy = uiState[0], setBusy = uiState[1];
			var touchedRef = React.useRef(false);           // 用户是否改动过（改动后不再被后台回显覆盖）

			// 已适配供应商清单（/token-monitor/adapters）；可折叠，默认收起
			var adaptersState = React.useState(null);
			var adapters = adaptersState[0], setAdapters = adaptersState[1];
			var adaptersOpenState = React.useState(false);
			var adaptersExpanded = adaptersOpenState[0], setAdaptersExpanded = adaptersOpenState[1];
			// 版本更新行状态：版本信息 / 升级中 / 升级结果
			// 初始即带当前版本（overview 共享缓存）：首帧就显示"当前版本 vX（已是最新版本）"，不闪兜底文案
			var _version = React.useState(function () {
				var cv = (overviewCache && overviewCache.version) || null;
				return { current: cv, latest: null, hasUpdate: false, channel: "unknown", dep: null };
			});
			var version = _version[0], setVersion = _version[1];
			var _upgrading = React.useState(false), upgrading = _upgrading[0], setUpgrading = _upgrading[1];
			var _upResult = React.useState(null), upgradeResult = _upResult[0], setUpgradeResult = _upResult[1];
			// 更新进度（服务端采集 pnpm 输出，客户端轮询；不用 SSE，500ms 足够）
			var _upProg = React.useState(null), upgradeProg = _upProg[0], setUpgradeProg = _upProg[1];
			React.useEffect(function () {
				var disposed = false;
				// 版本路由兜底：失败时用 overview 下发的当前版本（共享缓存）按"已是最新"显示
				var fallback = function () {
					var cv = (overviewCache && overviewCache.version) || null;
					if (!disposed) setVersion({ current: cv, latest: null, hasUpdate: false });
				};
				// 与徽标的「新版本」提示共用同一次请求：这里强制刷新一次（设置页是"检查更新"的主入口），
				// 之后徽标订阅同一条结果，不再各自打接口。
				fetchVersionShared(true).then(function (d) { if (!disposed) { if (d) setVersion(d); else fallback(); } });
				return function () { disposed = true; };
			}, []);
			React.useEffect(function () {
				var disposed = false;
				fetch("/token-monitor/adapters", { headers: { accept: "application/json" } })
					.then(function (r) { return r.json(); })
					.then(function (d) { if (!disposed && d && d.ok) setAdapters(d.groups || []); })
					.catch(function () {});
				return function () { disposed = true; };
			}, []);

			React.useEffect(function () {
				var disposed = false;
				fetch(OVERVIEW_URL, { headers: { accept: "application/json" } })
					.then(function (r) { return r.json(); })
					.then(function (d) {
						if (disposed || !d || !d.pluginSettings) return;
						overviewCache = d; // 刷新共享缓存
						if (!touchedRef.current) { // 用户未改 → 回显服务端最新（通常与缓存一致，无跳变）
							setCfg(d.pluginSettings);
							setDraft(d.pluginSettings);
						}
					})
					.catch(function () { /* 静默：保持当前渲染值 */ });
				return function () { disposed = true; };
			}, []);

			function save() {
				if (!draft) return;
				setBusy({ saving: true, savedAt: 0, err: "" });
				fetch(CONFIG_URL, {
					method: "POST",
					headers: { "content-type": "application/json" },
					// pollMs 全链路统一存秒（config.json / draft / 下拉），无需换算
					body: JSON.stringify({
						defaultDays: normalizeDefaultDays(draft.defaultDays),
						pollMs: Number(draft.pollMs),
						retentionDays: Number(draft.retentionDays),
					}),
				})
					.then(function (r) { return r.json(); })
					.then(function (d) {
						if (d && d.ok && d.pluginSettings) {
							setCfg(d.pluginSettings);
							setDraft(d.pluginSettings);
							setBusy({ saving: false, savedAt: Date.now(), err: "" });
							// 同步共享缓存 + 广播：头部立即重拉（pollMs 即时生效）、用量页未手切时更新默认时间窗
							if (overviewCache) { overviewCache.pluginSettings = d.pluginSettings; }
							else { overviewCache = { pluginSettings: d.pluginSettings }; }
							try { window.dispatchEvent(new Event("token-monitor:settings-saved")); } catch (_e) { /* 忽略 */ }
						} else {
							setBusy({ saving: false, savedAt: 0, err: t("settings.saveFailed") });
						}
					})
					.catch(function (e) {
						setBusy({ saving: false, savedAt: 0, err: String((e && e.message) || e) });
					});
			}

			function reset() {
				if (!cfg) return;
				var c = {}; for (var k in cfg) c[k] = cfg[k];
				setDraft(c);
			}

			/** 是否有未保存的改动（草稿 ≠ 生效配置）：恢复按钮据此启用/禁用。 */
			function hasChanges() {
				if (!draft || !cfg) return false;
				return Number(draft.defaultDays) !== Number(cfg.defaultDays)
					|| Number(draft.pollMs) !== Number(cfg.pollMs)
					|| Number(draft.retentionDays) !== Number(cfg.retentionDays);
			}
			var dirty = hasChanges();

			// 默认时间窗下拉：与页面时间窗按钮一致（当天 / 昨天 / 7天 / 30天）。
			// "自定义"不进来：defaultDays 是整数天数，存不下区间；
			// 老配置里的 -2（当月）/ 0（全部）已不在候选里，读取时统一回落到当天（normalizeDefaultDays）。
			var windowOptions = PAGE_WINDOW_OPTIONS.filter(function (o) { return o.v !== "custom"; });

			var rows = [
				settingRow(t("settings.defaultDays"), t("settings.defaultDays.hint"),
					h(pillSelect, {
						value: normalizeDefaultDays(draft.defaultDays),
						options: windowOptions,
						onChange: function (v) {
							touchedRef.current = true;
							var next = {}; for (var k in draft) next[k] = draft[k];
							next.defaultDays = String(v);
							setDraft(next);
						},
					})),
				settingRow(t("settings.pollMs"), t("settings.pollMs.hint", { sec: Number(draft.pollMs) }),
					h(pillSelect, {
						value: Number(draft.pollMs),
						options: POLL_MS_OPTIONS.map(function (s) { return { v: s, label: String(s) + t("unit.second") }; }),
						onChange: function (v) {
							touchedRef.current = true;
							var next = {}; for (var k in draft) next[k] = draft[k];
							next.pollMs = Number(v);
							setDraft(next);
						},
					})),
				settingRow(t("settings.retentionDays"), t("settings.retentionDays.hint"),
					h(pillSelect, {
						value: Number(draft.retentionDays),
						options: RETENTION_OPTIONS.map(function (d) {
							return { v: d, label: t("usage.windowDays", { d: d }) };
						}),
						onChange: function (v) {
							touchedRef.current = true;
							var next = {}; for (var k in draft) next[k] = draft[k];
							next.retentionDays = String(v);
							setDraft(next);
						},
					})),
			];

			return h("div", { style: { display: "flex", flexDirection: "column", height: "100%" } },
				h("div", { className: "tm-settings-scroll", style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, overflow: "auto" } },
				rows,
				h("div", { style: { display: "flex", flexDirection: "column", gap: "8px", padding: "16px 2px", borderBottom: "1px solid var(--dsw-alias-border-l2)" } },
					h("button", {
						type: "button",
						onClick: function () { setAdaptersExpanded(!adaptersExpanded); },
						style: {
							width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between",
							background: "none", border: "none", cursor: "pointer", padding: "0 12px 0 0",
							fontFamily: "inherit",
						},
					},
						h("div", { style: { display: "flex", flexDirection: "column", gap: "2px", textAlign: "left" } },
							h("span", { style: { fontSize: "14px", fontWeight: 500, lineHeight: "22px", color: "var(--dsw-alias-label-primary)" } },
								t("settings.adapters.title")),
							h("span", { style: { fontSize: "12px", lineHeight: "18px", color: "var(--dsw-alias-label-tertiary)" } },
								t("settings.adapters.hint"))),
						chevronDown14(adaptersExpanded)),
					adaptersExpanded
						? (adapters === null
							? h("div", { style: S.muted }, t("settings.adapters.loading"))
							: h("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } },
							h(NarrowGate, { useMediaQuery: props && props.useMediaQuery },
								function (narrow) { return h(AdaptersBody, { groups: adapters, narrow: narrow }); }),
								h("div", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", lineHeight: "18px", padding: "4px 2px 0" } },
									t("settings.adapters.note")))) : null),
				// 版本更新行：标题 + 当前/新版本副标题 + 右侧升级按钮
				// 三态全部由 /version 的数据推导：升级会原地重写本插件自己的 lib/client.js，
				// 而 DSH 的 client-hmr 在 web profile 里无条件挂载、每 500ms 轮询每个客户端
				// bundle 的 mtime/size，一有变化就热替换该插件（拆旧 fiber → 重新执行 bundle →
				// 重新挂载），插件内的 React state 随之清零。因此"升级成功、需重启"这类必须
				// 长期可见的信息不能只放在组件内存里，要能从服务端数据重新算出来。
				(function () {
					// 版本接口失败也显示该行（兜底对象带缓存的当前版本）
					var v = version || { current: null, latest: null, hasUpdate: false, channel: "unknown", dep: null };
					// 版本号未就绪（首帧 overviewCache 为空、/version 未返回）时不渲染该行：
					// 避免文案从"已是最新版本"跳变为"当前版本 vX（已是最新版本）"的闪烁；
					// 就绪后一次性显示完整文案
					if (!v.current) return null;
					// 仅 npm/github 渠道支持在线升级；link（本地挂载）与 unknown（接口失败/无依赖声明）不支持
					var canUpgrade = (v.channel === "npm" || v.channel === "github") && !!v.hasUpdate;
					// 第三态"已下载未重启"：服务端说没有可升级的新版（hasUpdate 取磁盘版本与
					// latest 比），但进程里跑的版本并不是 latest —— 即新版已落盘、只差重启。
					// 判据刻意不依赖 installed 字段：这样对接旧版宿主（不发 installed）也成立。
					var restartPending = (v.channel === "npm" || v.channel === "github")
						&& !!v.latest && !!v.current && !v.hasUpdate && !sameVer(v.current, v.latest);
					// 副标题：与其它设置行同构，**恒定一行**，不再有第三行说明。
					//  · link        → 当前版本（本地挂载：依赖串）
					//  · 可更新/更新中/更新失败 → 当前版本（检测到新版本 vX），括号内用弹层
					//    「新版本」按钮的主色（PALETTE.primary 与 --dsw-alias-state-business-primary 同源）
					//  · 已下载待重启 → 当前版本（已下载 vX）
					//  · 其余        → 当前版本（已是最新版本）
					var verDesc;
					if (v.channel === "link") {
						verDesc = (v.current ? t("settings.version.current", { v: v.current }) : "")
							+ "（" + t("settings.version.channelLink") + (v.dep ? "：" + v.dep : "") + "）";
					} else if (canUpgrade) {
						verDesc = h(React.Fragment, null,
							t("settings.version.current", { v: v.current }),
							"（",
							h("span", { style: { color: PALETTE.primary } }, t("settings.version.newInline", { v: v.latest })),
							"）");
					} else if (v.channel === "npm" || v.channel === "github") {
						if (restartPending) verDesc = (v.current ? t("settings.version.current", { v: v.current }) : t("settings.version.latest"))
							+ (v.installed ? "（" + t("settings.version.downloaded", { v: v.installed }) + "）" : "");
						else verDesc = v.current ? t("settings.version.current", { v: v.current }) + "（" + t("settings.version.latest") + "）" : t("settings.version.latest");
					} else {
						verDesc = v.current ? t("settings.version.current", { v: v.current }) + "（" + t("settings.version.latest") + "）" : t("settings.version.latest");
					}
					// 右侧文案：本次点击的结果优先（错误必须能看见）；否则"已下载未重启"常驻绿字。
					// "重启谁"按运行环境区分：桌面版（packaged）重启应用、web（hosted）重启 dsh web；
					// runtime 由 /version 下发，旧版宿主不发该字段时按 web 文案兜底。
					var versionOkText = v.runtime === "packaged"
						? t("settings.version.okDesktop")
						: t("settings.version.okHosted");
					var rightText = upgradeResult ? upgradeResult.text : (restartPending ? versionOkText : null);
					var rightOk = upgradeResult ? upgradeResult.ok : true;
					// 与其它设置行完全同构：settingRow(标题 / 副标题 / 右侧控件)。
					// 副标题恒定一行、无绿点、无第三行说明——行高恒为 76px，不再随状态跳动。
					return settingRow(t("settings.version.title"), verDesc,
						h("div", { style: { display: "inline-flex", alignItems: "center", gap: "8px" } },
							rightText
								? h("span", {
									// 成功=绿 / 失败=红，都用主题状态色 token（亮暗主题自动适配）
									style: {
										fontSize: "11px", lineHeight: "16px", fontWeight: 500,
										maxWidth: "320px", textAlign: "right",
										color: rightOk ? PALETTE.success : PALETTE.error,
									},
									// 成功时把"怎么重启"挂成悬浮提示，不额外占行
									"data-tip": rightOk ? t("settings.version.restartHint") : undefined,
								}, rightText)
								: null,
							// 已下载待重启：按钮保留但禁用（不消失，避免布局跳变；位置固定）
							h("button", {
								type: "button",
								className: "tm-version-update",
								// 可点条件：npm/github 渠道 + 有新版本 + 不在升级中 + 非"已下载待重启"
								disabled: !canUpgrade || upgrading || restartPending,
								// 与设置页下拉同款胶囊（高 36/圆角 18/字号 14）；可升级时换保存按钮同款主题（反色填充）
								style: Object.assign({
									display: "inline-flex", alignItems: "center", gap: "8px",
									height: "36px", borderRadius: "18px", padding: "0 22px",
									boxSizing: "border-box", border: "none", fontFamily: "inherit",
									fontSize: "14px", lineHeight: "22px",
									cursor: canUpgrade && !upgrading && !restartPending ? "pointer" : "default",
								}, canUpgrade && !upgrading && !restartPending
									? { background: "var(--dsw-alias-label-primary)", color: "var(--dsw-alias-bg-layer-3)" }
									: { background: "var(--dsw-alias-bg-module-platform)", color: "var(--dsw-alias-label-tertiary)" }),
								onMouseDown: function (e) { e.preventDefault(); },
								onClick: function () {
									if (!canUpgrade || upgrading || restartPending) return;
									setUpgrading(true);
									setUpgradeResult(null);
									setUpgradeProg(null);
									// 更新期间轮询进度（服务端采集 pnpm 输出行）：结束/失败都会停表
									var pollTimer = setInterval(function () {
										fetch("/token-monitor/upgrade/progress", { headers: { accept: "application/json" } })
											.then(function (r) { return r.ok ? r.json() : null; })
											.then(function (pd) { if (pd && pd.ok) setUpgradeProg(pd.progress); })
											.catch(function () { /* 进度失败不影响更新本身 */ });
									}, 500);
									var stopPoll = function () { clearInterval(pollTimer); setUpgradeProg(null); };
									fetch("/token-monitor/upgrade", { method: "POST" })
										.then(function (r) { return r.json(); })
										.then(function (d) {
											if (d && d.ok) {
												// 升级成功：先强制刷新版本（hasUpdate=false + installed=新版本
												// → restartPending 生效、按钮禁用），再一次性渲染成功文案。
												// 走共享缓存：徽标的「新版本」角标同一时刻跟着消失。
												// 两个 setState 在同一微任务里批处理，一帧完成，无中间闪烁。
												return fetchVersionShared(true)
													.then(function (vd) {
														if (vd) setVersion(vd);
														// 宿主侧代码已换但进程仍跑旧版：一律提示重启（HMR 只重载客户端）
														setUpgradeResult({ ok: true, text: versionOkText });
													});
											} else if (d && d.error) {
												// 直接展示宿主可读错误（含 link 渠道说明 / 版本未到位等），细节截断附尾
												setUpgradeResult({ ok: false, text: d.error + (d.detail ? "\n" + String(d.detail).slice(0, 300) : "") });
											} else {
												setUpgradeResult({ ok: false, text: t("settings.version.failed") });
											}
										})
									.catch(function () { setUpgradeResult({ ok: false, text: t("settings.version.failed") }); })
									.then(function () { stopPoll(); setUpgrading(false); });
							},
						}, upgrading
							? (upgradeProg && upgradeProg.pct ? t("settings.version.upgradingPct", { pct: upgradeProg.pct }) : t("settings.version.upgrading"))
							: t("settings.version.upgrade"))));
				})(),
				),
				h("div", { style: {
					position: "sticky", bottom: 0,
					background: "var(--dsw-alias-bg-layer-2)",
					display: "flex", alignItems: "center", justifyContent: "flex-end",
					gap: "8px", padding: "16px 2px",
				} },
					busy.savedAt
						? h("span", { style: { fontSize: "11px", color: PALETTE.success } }, t("settings.saved"))
						: busy.err
							? h("span", { style: { fontSize: "11px", color: PALETTE.error } }, busy.err)
							: null,
					h("button", {
						onClick: reset,
						disabled: busy.saving || !dirty,
						style: S.btnGhost,
						className: "tm-settings-btn tm-settings-btn-ghost",
					}, t("settings.reset")),
					h("button", {
						onClick: save,
						disabled: busy.saving || !dirty,
						style: S.btnPrimary,
						className: "tm-settings-btn tm-settings-btn-primary",
					}, busy.saving ? "…" : t("settings.save"))));
		}

		/* ---------------------------- 插件入口 ---------------------------- */

		function apply(ctx) {
			// 映射登记表：模块级只拉一次（徽标/用量页共用）；失败静默，展示层降级为原始 id。
			// 放在最前面，尽量早于首次渲染完成。
			try { fetchRegistry(); } catch (_ignored0) { /* 忽略 */ }
			try {
				apiRef.current = ctx.connection ? ctx.connection.api : null;
			} catch (_ignored) {
				apiRef.current = null;
			}
			// slots 服务：账号渠道充值按钮探测/触发官方平台页面（shell.overlay 条目）用
			try { slotsServiceRef.current = ctx.slots || null; } catch (_e0) { slotsServiceRef.current = null; }
			// 插件上下文：弹层「有新版本」要打开设置面板，需要按名字探取宿主服务（ctx.get）
			try { pluginCtxRef.current = ctx; } catch (_e1) { pluginCtxRef.current = null; }
			// DSH 0.1.2+：探测类型化 Remote 命名空间 remote.session（取值以新版优先；
			// 老版本没有该服务，ctx.inject 永不回调 → remoteSessionRef 保持 null，
			// 取模型时自动回退旧版 connection.api 通道）。
			// ctx.inject 会在服务可用后回调（不阻塞 apply、不影响老版本）。
			try {
				var probeRemote = function () {
					var found = null;
					// 0.1.7+：remote.session 是 ctx.remote 命名空间下的属性（dsh-api-remotes 用
					//   ctx.remote.$mount 挂载），取法 = ctx.remote.session 或 ctx.get("remote").session；
					// 旧版（≤0.1.5）：曾以扁平服务名 remote.session 提供，走 ctx.get("remote.session")。
					// 先新后旧两路都试，互不冲突。
					try {
						var r = null;
						try { r = ctx.remote || (ctx.get ? ctx.get("remote") : null); } catch (_e0) { }
						if (r && r.session) found = r.session;
					} catch (_e1) { }
					try { if (!found && ctx.get) found = ctx.get("remote.session") || null; } catch (_e2) { }
					if (found) remoteSessionRef.current = found;
				};
				probeRemote();
				if (typeof ctx.inject === "function") {
					// 新版 remote 命名空间（0.1.7+）若晚于本插件挂载：取到 remote 后读其 .session。
					ctx.inject(["remote"], function (scope) {
						try {
							var r = (scope && scope.remote) || (scope && scope.get ? scope.get("remote") : null);
							if (r && r.session) remoteSessionRef.current = r.session;
						} catch (_e1) { /* 忽略 */ }
					});
					// 旧版扁平服务注入（≤0.1.5）：保留原路径。
					ctx.inject(["remote.session"], function (scope) {
						try {
							var s = scope && scope.get ? scope.get("remote.session") : scope;
							if (s) remoteSessionRef.current = s;
						} catch (_e2) { /* 忽略 */ }
					});
				}
			} catch (_ignored2) { /* 无 remote 服务：保持 null */ }
			// sessions 客户端服务（普通服务，Catalog 里有 binding()）：resolveCurrentModel 主路
			// 用 binding(sessionId).session.projections.faceOf("modelSelection") 取模型——官方
			// model-selection 同口径，不依赖 remote 命名空间挂载。
			try {
				sessionsRef.current = (ctx.sessions) || (ctx.get ? ctx.get("sessions") : null) || null;
			} catch (_e0) { /* 忽略 */ }
			if (!sessionsRef.current && typeof ctx.inject === "function") {
				ctx.inject(["sessions"], function (scope) {
					try {
						sessionsRef.current = (scope && scope.sessions) || (scope && scope.get ? scope.get("sessions") : null) || null;
					} catch (_e2) { /* 忽略 */ }
				});
			}
			// 主题服务接入（dsh-client-ui-theme）：getTheme 读当前外观，theme/change 时
			// 广播窗口事件驱动图表重算色板。
			// 为什么是"get + inject 双路"：`theme` 已加进本插件的 inject 列表，cactus 下
			// apply 时服务通常已就绪；但若某个版本的服务注册得比本插件晚，只用 ctx.get
			// 会一直拿到空 → themeServiceRef 永远为 null → isDark() 退化成"量 body 背景
			// 亮度"的猜测（热力图取错色板、切主题不重算）。ctx.inject 会在服务可用后
			// 回调，把这条路径补上；老版本 DSH 没有该服务时永不回调，静默保持 null。
			try {
				var bindTheme = function (svc) {
					if (!svc || typeof svc.getTheme !== "function") return;
					if (themeServiceRef.current === svc) return; // 幂等：get 与 inject 可能都命中
					themeServiceRef.current = svc;
					ctx.on("theme/change", function () {
						try { window.dispatchEvent(new Event("token-monitor:theme-change")); } catch (_e) { /* 忽略 */ }
					});
					// 立即补一次广播：服务是在挂载之后才就绪时，已挂载的图表需要重算色板
					try { window.dispatchEvent(new Event("token-monitor:theme-change")); } catch (_e2) { /* 忽略 */ }
				};
				bindTheme(ctx.get ? ctx.get("theme") : null);
				if (!themeServiceRef.current && typeof ctx.inject === "function") {
					ctx.inject(["theme"], function (scope) {
						try { bindTheme(scope && scope.get ? scope.get("theme") : scope); } catch (_e3) { /* 忽略 */ }
					});
				}
			} catch (_ignored2) { /* 无 theme 服务：走 isDark 兜底 */ }
			// 语言接入（方案 B）：注册字典 + 绑定模块级 t/LANG；locale/change 时刷新引用。
			// 框架在语言切换时自动重渲染 slot 出口，组件用到的 t/LANG 即新语言的。
			if (ctx.locale) {
				ctx.effect(function () {
					var dispose = ctx.locale.register(NS, DICT);
					var sync = function () {
						t = ctx.locale.bind(NS);
						LANG = ctx.locale.getLocale().active;
					};
					sync();
					ctx.on("locale/change", sync);
					return dispose;
				});
			}
			// 徽标文字样式 + 移动端弹层定位（同一个幂等 style 标签，作用域都是本插件自己的类）：
			// - 桌面：完整文案（含模型名，已去供应商前缀）不设 max-width，自适应撑开——
			//   去前缀后文案天然短（模型名 + 余量），余量数值完整可见；
			// - 窄屏（≤640px）：隐藏完整文案，改显不含模型名的余量本身。
			// 两个 span 都渲染、由媒体查询切换显隐，因此不需要 JS 监听窗口尺寸。
			// 垂直居中三条：
			//  · align-self:center —— label 是内层按钮（inline-flex）的 flex 项，显式居中而不靠行盒；
			//  · line-height:16px —— 钉死行盒高度，字号被移动端放大时行盒不跟着变；
			//  · text-size-adjust:100% —— 关掉移动浏览器的自动字号膨胀（放大后基线一起偏，
			//    正是"电脑端正中、手机端不居中"的典型来源）。
			//
			// 移动端弹层（.tm-menu）：实测（430×932, dpr3）徽标 rect 左 233.7 右 291.0 上 58.5 下 85.5，
			// 弹层按 absolute + right:0 + 340px 会落在 left −48.5 → 左侧出屏 48.5px；且祖先链
			// （wSkVaW_root / centerCol / frame）三个 overflow:hidden 会把 absolute 弹层一并裁掉，
			// 纵向的 maxHeight:calc(100vh − 110px) 又是按"徽标在 ~60px"估的（实际 85.5px）。
			// 因此窄屏改为 position:fixed：左右各留 16px（脱离 relative 锚点与祖先裁剪），
			// top 用实测的"徽标下边 + 6px"=92px（最小高度兜底，避免头部再变高时贴到徽标上），
			// maxHeight 按真实 top 算 = 100vh − top − 16px 底部留白。
			// z-index 保持 100：与官方弹层同级、是宿主全站最大值（侧栏 11/20、头部 1~10）。
			injectCss("tm-entry-label",
					".tm-entry-label{display:inline-block;align-self:center;overflow:hidden;text-overflow:ellipsis;" +
					"white-space:nowrap;line-height:16px;-webkit-text-size-adjust:100%;text-size-adjust:100%}" +
					// 悬浮提示气泡（全局委托层 .tm-tip）：外观逐条对齐系统 Tooltip 的 ._bubble
					//   padding 3px 7px / radius 8px / 13px 20px / tooltip 专用前景背景色 / 150ms 淡入
					// 定位用 CSS Anchor Positioning：hover 时目标元素挂 anchor-name，气泡用 anchor() 跟随；
					// 放不下时 position-try-fallbacks 自动翻到上方、再不行改靠右（不需要 JS 计算）。
					".tm-tip{position:fixed;z-index:1200;width:max-content;box-sizing:border-box;" +
					"max-width:min(50vw,calc(100vw - 24px));" +
					"padding:3px 7px;border-radius:var(--dsw-radius-sm);" +
					"background:var(--dsw-alias-tooltip-bg,#2b2f36);color:var(--dsw-alias-tooltip-label,#fff);" +
					"font-family:var(--dsw-font-family);font-size:13px;line-height:20px;" +
					"white-space:pre-line;overflow-wrap:break-word;pointer-events:none;" +
					"animation:tm-badge-tip-in .15s var(--ds-ease-in-out,ease-in-out);" +
					"position-anchor:--tm-tip-anchor;" +
					"top:anchor(bottom);left:anchor(50%);transform:translateX(-50%);" +
					"margin-top:var(--tm-tip-gap,8px);" +
					"position-try-fallbacks:--tm-tip-up,--tm-tip-end,--tm-tip-up-end}" +
					// 表格单元格：贴底（gap 0）
					".tm-tip[data-variant=cell]{--tm-tip-gap:0}" +
					// 对齐覆盖：end=右缘对齐、start=左缘对齐、未设=居中
					".tm-tip[data-align=end]{left:auto;right:anchor(right);transform:none}" +
					".tm-tip[data-align=start]{left:anchor(left);transform:none}" +
					// 方向覆盖：显式要上方
					".tm-tip[data-side=top]{top:auto;bottom:anchor(top);margin-top:0;margin-bottom:var(--tm-tip-gap,8px)}" +
					// 回退位置：上方 / 靠右 / 上方+靠右
					"@position-try --tm-tip-up{top:auto;bottom:anchor(top);margin-top:0;margin-bottom:var(--tm-tip-gap,8px)}" +
					"@position-try --tm-tip-end{left:auto;right:anchor(right);transform:none}" +
					"@position-try --tm-tip-up-end{top:auto;bottom:anchor(top);margin-top:0;margin-bottom:var(--tm-tip-gap,8px);left:auto;right:anchor(right);transform:none}" +
					"@keyframes tm-badge-tip-in{0%{opacity:0}100%{opacity:1}}" +
					// 切换按钮（时间窗口 / 图表指标 / 排行维度）的未选中 hover 反馈：
					// 用主题交互底（亮色黑 6% / 暗色白 8%）；选中态的底色是内联样式，不会被它覆盖。
					".tm-window-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}" +
					// 区间日历浮层（DateRangePicker）：底色只在这里给 none，选中态/端点的底色走内联、能盖过它；
					// 内联 outline:none / cursor:pointer 需要 !important 才能被 focus-visible / disabled 覆盖
					".tm-cal-day,.tm-cal-nav,.tm-range-quick{background:none;transition:background-color .12s ease,color .12s ease}" +
					".tm-cal-day:hover:not(:disabled):not([data-edge]),.tm-cal-nav:hover:not(:disabled),.tm-range-quick:hover{background:var(--dsw-alias-interactive-bg-hover)}" +
					".tm-cal-day:disabled,.tm-cal-nav:disabled{opacity:.3;cursor:default!important}" +
					".tm-cal-day:focus-visible,.tm-cal-nav:focus-visible,.tm-range-quick:focus-visible,.tm-range-apply:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 60%,transparent)!important;outline-offset:1px}" +
					".tm-range-apply:hover:not(:disabled){filter:brightness(1.08)}" +
					".tm-range-apply:active:not(:disabled){transform:translateY(.5px)}" +
					".tm-range-pop{transform-origin:top right;animation:tm-range-in .14s cubic-bezier(.2,.8,.2,1)}" +
					"@keyframes tm-range-in{from{opacity:0;transform:translateY(-4px) scale(.98)}}" +
					"@media (prefers-reduced-motion:reduce){.tm-range-pop{animation:none}}" +
					// 版本行的"更新"按钮：仅可点时给按压反馈（disabled 时保持静止）
					".tm-version-update:hover:not(:disabled){opacity:.92}" +
					".tm-version-update:active:not(:disabled){transform:translateY(.5px)}" +
					// 不设 max-width：模型名已去供应商前缀，文案自适应撑开，余量数值完整可见
					".tm-entry-label-short{display:none}" +
					"@media (max-width:640px){.tm-entry-label-full{display:none}.tm-entry-label-short{display:inline-block}" +
					"}" +
					// 手机弹层：按设备判定（class 由渲染时按 UA 加上），居中定宽——不做全宽，全宽在手机上左右空白过多。
					// 桌面窗口再窄也不会命中这里，仍是右上角 340px 下拉。
					".tm-menu.tm-menu-mobile{position:fixed!important;left:50%!important;right:auto!important;" +
					"transform:translateX(-50%)!important;width:min(360px,calc(100vw - 32px))!important;" +
					"max-width:none!important;top:92px!important;" +
					// dvh 跟随地址栏/键盘收起变化；不支持时保留 vh 兜底
					"max-height:calc(100vh - 108px)!important;" +
					"max-height:calc(100dvh - 108px)!important}");
			// 全局悬浮提示层：任何元素加 `data-tip="..."` 即可获得与系统 Tooltip 同款气泡。
			// 定位交给浏览器的 **CSS Anchor Positioning**（Chromium 125+，DSH 桌面/Web 都是）：
			//   hover 时给目标元素挂 `anchor-name`，气泡用 `position-anchor` + `anchor()` 跟随，
			//   放不下时由 `position-try-fallbacks` 自动换边/翻转——不需要 JS 量尺寸算坐标。
			// 与系统 `yH()` 对齐的默认值：gap 8、side bottom、align center；表格单元格变体贴底(gap 0)。
			// 逐元素覆盖：`data-tip-side` / `data-tip-align` / `data-tip-gap`。
			// 不支持锚点定位的浏览器退回简化 JS 定位（下方居中 + 翻转 + 视口收拢）。
			if (typeof document !== "undefined" && !window.__tmTipLayerInstalled) {
				window.__tmTipLayerInstalled = true;
				var tipBubble = document.createElement("div");
				tipBubble.className = "tm-tip";
				tipBubble.setAttribute("role", "tooltip");
				tipBubble.style.display = "none";
				document.body.appendChild(tipBubble);
				var tipTimer = null;
				var tipHost = null;
				var TIP_MARGIN = 12;
				var TIP_HAS_ANCHORS = (function () {
					try { return typeof CSS !== "undefined" && !!CSS.supports && CSS.supports("position-anchor: --tm-tip-anchor"); } catch (e) { return false; }
				})();
				var tipHide = function () {
					if (tipTimer) { clearTimeout(tipTimer); tipTimer = null; }
					if (tipHost) {
						try { tipHost.style.removeProperty("anchor-name"); } catch (e) { /* 忽略 */ }
					}
					tipHost = null;
					tipBubble.style.display = "none";
				};
				/** 不支持锚点定位时的兜底：下方对齐列自身方向 + 放不下翻上方 + 视口收拢。 */
				var tipPlaceFallback = function (el, align, gap) {
	var r = el.getBoundingClientRect();
	var w = tipBubble.offsetWidth;
	var h = tipBubble.offsetHeight;
	// 文档视口（滚动条/缩放后才是真实可用区域），拿不到时退回 window
	var de = (typeof document !== "undefined" && document.documentElement) || null;
	var vw = (de && de.clientWidth) || window.innerWidth;
	var vh = (de && de.clientHeight) || window.innerHeight;
					var top = r.bottom + gap;
					if (top + h > vh - TIP_MARGIN) top = Math.max(TIP_MARGIN, r.top - gap - h);
					var left = align === "end" ? r.right - w
						: align === "start" ? r.left
							: (r.left + r.right - w) / 2;
					left = Math.max(TIP_MARGIN, Math.min(left, vw - TIP_MARGIN - w));
					return { top: top, left: left };
				};
				var tipShow = function (el) {
					var text = el.getAttribute("data-tip");
					if (!text) return;
					tipHost = el;
					tipBubble.textContent = text;
					// 变体与逐元素参数：以 data-* 传到气泡上，样式全部由 CSS 决定
					var tag = el.tagName;
					var isCell = tag === "TD" || tag === "TH";
					tipBubble.dataset.variant = isCell ? "cell" : "default";
					// 对齐优先级：显式属性 > 表格列自身对齐方式 > 居中。
					// 表格里「靠左的列」气泡左缘对齐单元格左缘，「靠右的列」气泡右缘对齐右缘——
					// 提示跟着内容走，不会出现右对齐数字列的气泡却从左边探出来。
					var align = el.getAttribute("data-tip-align") || "";
					if (!align && isCell) {
						var ta = "";
						try { ta = (window.getComputedStyle(el).textAlign || "").toLowerCase(); } catch (e) { ta = ""; }
						align = (ta === "right" || ta === "end") ? "end"
							: (ta === "left" || ta === "start") ? "start"
								: "";
					}
					var side = el.getAttribute("data-tip-side") || "";
					var gapAttr = el.getAttribute("data-tip-gap");
					if (align) tipBubble.dataset.align = align; else delete tipBubble.dataset.align;
					if (side) tipBubble.dataset.side = side; else delete tipBubble.dataset.side;
					if (gapAttr !== null && gapAttr !== "") tipBubble.style.setProperty("--tm-tip-gap", String(parseFloat(gapAttr) || 0) + "px");
					else tipBubble.style.removeProperty("--tm-tip-gap");
					tipBubble.style.display = "block";

					if (TIP_HAS_ANCHORS) {
						// 浏览器负责定位与换边：只需要把锚点挂上
						el.style.setProperty("anchor-name", "--tm-tip-anchor");
						tipBubble.style.removeProperty("top");
						tipBubble.style.removeProperty("left");
						tipBubble.style.removeProperty("transform");
						return;
					}
					// 兜底路径：JS 算一次（无论文/量宽高都是一次性，不监听滚动）
					var gapNum = gapAttr !== null && gapAttr !== "" ? (parseFloat(gapAttr) || 0) : 8;
					var pos = tipPlaceFallback(el, align || "center", gapNum);
					tipBubble.style.setProperty("transform", "none");
					tipBubble.style.top = pos.top + "px";
					tipBubble.style.left = pos.left + "px";
				};
				document.addEventListener("pointerover", function (event) {
					var el = event.target && event.target.closest ? event.target.closest("[data-tip]") : null;
					if (!el) { if (tipHost) tipHide(); return; }
					if (el === tipHost) return;
					tipHide();
					tipTimer = setTimeout(function () { tipTimer = null; tipShow(el); }, 500);
				}, true);
				document.addEventListener("pointerout", function (event) {
					if (!tipHost) return;
					var to = event.relatedTarget;
					if (to && tipHost.contains && tipHost.contains(to)) return;
					tipHide();
				}, true);
				window.addEventListener("scroll", tipHide, true);
				window.addEventListener("blur", tipHide);
				document.addEventListener("pointerdown", tipHide, true);
			}
			ctx.slots.inject("conversation.session.header.utilities", function () {
				return ctx.slots.register({
					name: "conversation.session.header.utilities",
					id: "token-monitor",
					// 会话头部工具条的排序：框架按 order 升序**稳定排序**
					// （`dsh-client-ui-renderer` 的 `sort((a,b) => a.order - b.order)`），
					// 且 `slots.register()` 不校验 options —— 因此"排最左"等价于"order 比所有注册者都小"。
					// 同 order 时按注册先后（取决于插件激活/热替换顺序）→ 会左右乱跳，必须避免撞号。
					//
		// 官方现用量级：session-panel（活动/后台任务指示器）-10、schedule-catalog
		// （自动化任务）-5、session-log-export 0、其余 10/15/20/25。
		// 取 -9：徽标排在后台任务指示器**右侧**、自动化任务**左侧**——
		// 任务标签出现/消失时它在徽标左边，徽标不会被推着位移（2026-12-13 实测）。
		// 注意不要撞 -10 / -5：同 order 时按注册先后排序，热替换后会左右乱跳。
		order: -9,
					locale: NS,
					// 0.1.2 会话槽条目不再把 sessionId 塞进渲染 props：由框架以
					// inject(sessionId) 显式下发（官方 ui-model-selection 同款模式）。
					inject: function (sessionId) {
						return { sessionId: sessionId };
					},
	}, TokenMonitorEntry);
	});

			// 主区"用量"页签（用量数据存储设计.md §8 终态）：与"对话/轨迹"并列。
			// 页签切换由框架的 tab ring 处理（点击 → chatStore.setView），本插件只需注册条目。
			ctx.slots.inject("conversation.view", function () {
				return ctx.slots.register({
					name: "conversation.view",
					id: "token-monitor-usage",
					// chat(0) < trajectory(10) < 用量(20)
					order: 20,
					// label 支持函数：读取时按当前语言解析（框架 resolveSlotLabel 调用）
					label: function () { return t("usage.tab"); },
					locale: NS,
				}, UsageView);
			});
			// DSH 设置面板 → Token Monitor 设置页（settings.section 插槽）。
			// 纯 Client 增量注册（replaceRisk:none），不依赖 dsh-settings/schemastery；
			// 与自带页 general(0)/models(10)/plugins(15)/agent-presets(20) 并列，order 25 排最后。
			// 表单读写走自有路由 POST /token-monitor/config → config.json（插件自管，零内部依赖）。
			ctx.slots.inject("settings.section", function () {
				return ctx.slots.register({
					name: "settings.section",
					id: "token-monitor",
					order: 25,
					label: function () { return t("settings.title"); },
					locale: NS,
				}, SettingsView);
			});
			// 设置页左侧导航图标（settings.section.icon，dsh 0.2.2+ 支持）。
			// 用内联 SVG（currentColor 继承父元素文字色，亮暗主题自动适配），
			// 与已安装插件列表的 assets/logo.svg（品牌蓝）区分：导航里用单色更协调。
			// ── 官方插件详情页（plugins.detail.*，dsh 0.2.2+ 的内部插槽）──────────────────
			// 标题旁「打开设置」+ 动作区「返回对话」；只对自己的插件页渲染（按 subject.pkg.name 过滤），
			// 服务缺失时整块不渲染，不影响官方页面。
			ctx.slots.inject("plugins.detail.badge", function () {
				return ctx.slots.register({
					name: "plugins.detail.badge",
					id: "token-monitor-open-settings",
					order: 0,
					locale: NS,
				}, function OpenSettingsEntry(props) {
					var pkg = props && props.subject && props.subject.pkg;
					if (!pkg || pkg.name !== PLUGIN_NAME) return null;
					return h("button", {
						type: "button",
						className: "tm-detail-settings",
						style: {
							// 逐条对齐官方 Tag（_tag_ 基础类 + data-tone=neutral）：
							// radius 999 / padding 1px 8px / 11px 字 / line-height 17px / 500 字重 /
							// 底 = --dsw-alias-bg-module-platform / 字色 = label-secondary
							display: "inline-flex", alignItems: "center", gap: "4px",
							borderRadius: "999px", padding: "1px 8px",
							border: 0, background: "var(--dsw-alias-bg-module-platform)",
							fontSize: "11px", lineHeight: "17px", fontWeight: 500,
							color: "var(--dsw-alias-label-secondary)",
							fontFamily: "inherit", cursor: "pointer", whiteSpace: "nowrap", outline: "none",
							boxSizing: "border-box",
						},
						onClick: function () { openPluginSettings(); },
					},
						// Lucide `settings`（齿轮）：12px、描边 2，与动作区图标一致
						h("svg", {
							width: 12, height: 12, viewBox: "0 0 24 24",
							fill: "none", stroke: "currentColor",
							strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round",
							"aria-hidden": "true", style: { flex: "none" },
						},
							h("path", { d: "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" }),
							h("circle", { cx: "12", cy: "12", r: "3" })),
						t("plugins.openSettings"));
				});
			});
			ctx.slots.inject("plugins.detail.actions", function () {
				return ctx.slots.register({
					name: "plugins.detail.actions",
					id: "token-monitor-back-to-chat",
					order: 0,
					locale: NS,
				}, function BackToChatAction(props) {
					var pkg = props && props.subject && props.subject.pkg;
					if (!pkg || pkg.name !== PLUGIN_NAME) return null;
					var layout = safeLayoutService();
					if (!layout) return null;
					// useSessions 是 hook：拆到内层组件，避免 early-return 改变 hook 顺序
					return h(BackToChatButton, { layout: layout, useSessions: props && props.useSessions });
				});
			});

			/** 内层：读当前活跃会话标题，拼成「返回对话 · 标题」（拿不到标题就只显示「返回对话」）。 */
			function BackToChatButton(props) {
				var title = null;
				try {
					if (typeof props.useSessions === "function") {
						title = props.useSessions(function (state) {
							if (!state || !state.byId) return null;
							var keys = Object.keys(state.byId);
							for (var i = 0; i < keys.length; i += 1) {
								var row = state.byId[keys[i]];
								// 与 workspace 同口径：主视图仍保留的会话 = 当前活跃会话
								if (row && row.retainedBy && row.retainedBy.mainView > 0) {
									return typeof row.title === "string" && row.title.trim() ? row.title.trim() : null;
								}
							}
							return null;
						});
					}
				} catch (_e) { title = null; }
				var label = t("plugins.backToChat") + (title ? "：" + title : "");
				return h("button", {
					type: "button",
					className: "tm-detail-back",
					style: {
						// 逐条对齐官方 Button（_button_ 基础类 + _sm_ 尺寸 + _outline_ 变体）：
						// 高 28 / 12px 字 / line-height 18px / padding 0 10px / radius-sm(8)；
						// outline 变体 = border .5px 透明 + inset 0 0 0 .5px 描边色（默认 border-l3）
						display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "4px",
						height: "28px", padding: "0 10px", borderRadius: "var(--dsw-radius-sm, 8px)",
						border: ".5px solid transparent", background: "transparent",
						// 描边取文字色 30%（与官方 danger 按钮同浓度）
						"--dsh-button-outline-color": "color-mix(in srgb, var(--dsw-alias-label-primary) 30%, transparent)",
						boxShadow: "inset 0 0 0 var(--dsh-hairline-width, .5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3))",
						fontSize: "12px", lineHeight: "18px",
						color: "var(--dsw-alias-label-primary)", fontFamily: "inherit",
						cursor: "pointer", whiteSpace: "nowrap", outline: "none", boxSizing: "border-box",
					},
					onClick: function () {
						try { props.layout.selectPanel(null); } catch (_e) { /* 切不过去也不报错 */ }
					},
				},
					h("span", {
						style: { maxWidth: "180px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
					}, label));
			}

			ctx.slots.inject("settings.section.icon", function () {
				return ctx.slots.register({
					name: "settings.section.icon",
					id: "token-monitor",
					order: 25,
				}, function SectionIcon(props) {
					var size = (props && props.size) || 16;
					return h("svg", {
						width: size, height: size, viewBox: "0 0 24 24",
						fill: "none", stroke: "currentColor",
						strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round",
						"aria-hidden": "true",
					},
						h("path", { d: "M12 17v4" }),
						h("path", { d: "M18 10h-2.315a1 1 0 00-.932.64l-.787 2.034a.5.5 0 01-.932 0l-2.068-5.348a.5.5 0 00-.932 0l-.787 2.035a1 1 0 01-.932.639H6" }),
						h("path", { d: "M8 21h8" }),
						h("rect", { x: "2", y: "3", width: "20", height: "14", rx: "2" }));
				});
			});
	/* ── 临时：插槽探针（只留 ④ 提供方卡片）───────────────────────────────
	 * 暂时隐藏：功能暂不做，代码保留，需要时把 SLOT_PROBE 改回 true。 */
	var SLOT_PROBE = false;
var PROBE_STYLE = {
	display: "inline-flex", alignItems: "center",
	padding: "3px 8px", borderRadius: "6px",
	background: "#fff3bf", border: "1px dashed #f59e0b", color: "#7a4b00",
	fontSize: "11px", lineHeight: "16px", fontFamily: "inherit", whiteSpace: "nowrap",
};
if (SLOT_PROBE) {
	function Probe(props) {
		return h("div", { style: PROBE_STYLE }, props.label);
	}
	// ④ 提供方卡片扩展区：keyed 槽按 key（= adapter namespace）派发，不是 id
	["llm-pi-ai", "llm-openai", "llm-anthropic", "llm-gemini", "llm-deepseek"].forEach(function (ns) {
		try {
			ctx.slots.inject("settings.models.provider-card", function () {
				return ctx.slots.register({
					name: "settings.models.provider-card",
					key: ns,
					order: 50,
				}, function () { return h(Probe, { label: "④ 提供方卡片扩展" }); });
			});
		} catch (_e) { /* 忽略 */ }
	});
}

}

exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
