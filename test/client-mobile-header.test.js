/**
 * 手机端用量页头部：三行结构
 *   ① 三个筛选等分（外加聚焦横幅时横幅独占一行）
 *   ② 只有时间标签（当天/昨天/7天/30天，四等分）
 *   ③ 日期按钮（宽度随内容自适应：单日期 / 区间）+ 刷新
 *
 * 实现：头部是两列网格（日期列 1fr、刷新列 auto）；WindowSwitcher 在手机端用
 * `display: contents` 把「标签行」「日期格」交给这个网格排布；桌面端完全走原路径。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function extract(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error('未找到函数 ' + name);
  let depth = 0;
  let i = src.indexOf('{', start);
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return src.slice(start, i + 1);
}

const S = {
  usageRoot: { padding: '16px 20px', overflowY: 'auto' },
  usageHeader: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', rowGap: '6px' },
  usageFocusBanner: { padding: '2px 6px' },
};
const usageLayoutStyles = new Function('S', `${extract('usageLayoutStyles')}; return usageLayoutStyles;`)(S);

test('桌面：返回原样式对象，筛选那层用 display:contents（等于没有）', () => {
  const l = usageLayoutStyles(false);
  assert.equal(l.usageRoot, S.usageRoot);
  assert.equal(l.usageHeader, S.usageHeader);
  assert.deepEqual(l.filterRow, { display: 'contents' });
  assert.deepEqual(l.spacer, { flex: 1 });
});

test('手机：头部两列网格，筛选行跨整行、spacer 隐藏', () => {
  const l = usageLayoutStyles(true);
  assert.equal(l.usageHeader.display, 'grid');
  assert.equal(l.usageHeader.gridTemplateColumns, '1fr auto');
  assert.equal(l.usageHeader.gap, '6px');
  assert.equal(l.filterRow.gridColumn, '1 / -1');
  assert.equal(l.filterRow.display, 'flex', '三个筛选一行等分');
  assert.deepEqual(l.spacer, { display: 'none' });
  assert.equal(l.focus.gridColumn, '1 / -1', '聚焦横幅独占一行');
});

test('时间窗 split：标签在第 2 行左侧、日期在第 3 行铺满', () => {
  const body = extract('WindowSwitcher');
  assert.match(body, /var split = props\.layout === "split";/);
  assert.match(body, /gridColumn: "1", order: 1, display: "flex", gap: "6px"/, '标签占第 1 列，间距与第一行筛选一致');
  assert.match(body, /flex: "1 1 0"/, '四个标签等分');
  assert.match(body, /padding: "3px 6px", fontSize: "11px", lineHeight: "16px", borderRadius: "5px"/, '时间标签与页签/筛选同字号');
  assert.match(body, /className: "tm-date-cell", style: \{ gridColumn: "1 \/ -1", order: 3/, '日期独占下一行');
  assert.match(body, /width: "100%", justifyContent: "center"/, '日期按钮铺满整行');
  assert.equal(/compactDateText/.test(body), false, '日期不缩写');
});

test('桌面时间窗仍是单行 inline-flex，未受 split 影响', () => {
  const body = extract('WindowSwitcher');
  assert.match(body, /if \(!split\) \{[\s\S]{0,200}display: "inline-flex", gap: "4px"/, '桌面单行');
});

test('链路：头部读 layout，筛选传 mobile，时间窗走 split，刷新钉第 2 列', () => {
  assert.match(src, /h\("div", \{ style: layout\.usageHeader \}/);
  assert.match(src, /h\("div", \{ style: layout\.filterRow \}/);
  assert.match(src, /layout: mobile \? "split" : undefined/);
  assert.match(src, /gridColumn: mobile \? "2" : undefined/, '刷新在第 2 列');
  assert.match(src, /order: mobile \? 2 : undefined/, '刷新与时间标签同一行');
  assert.match(src, /minWidth: "68px"/, '固定最小宽度防抖（两端一致）');
  assert.match(src, /whiteSpace: "nowrap"/, '文案不换行');
  assert.match(src, /refreshing \? t\("usage\.refreshing"\) : loading \? t\("usage\.loading"\) : t\("usage\.refresh"\)/, '两端都保留三段文案');
  for (const key of ['filter.client', 'filter.provider', 'filter.model']) {
    const at = src.indexOf(`label: t("${key}"),`);
    assert.ok(at > 0);
    assert.match(src.slice(at, at + 320), /mobile: mobile,/, key + ' 传 mobile');
  }
});

test('筛选控件：等分靠 flex:1 1 0，且不再设 width:100%（否则内容被挤成省略号）', () => {
  const body = extract('FilterSelect');
  assert.match(body, /rootStyle\.flex = "1 1 0";/);
  assert.equal(/rootStyle\.width = "100%"/.test(body), false);
  assert.match(body, /paddingLeft: props\.mobile \? "6px" : "10px"/, '标签左内边距收紧到 6px');
  assert.match(body, /btnStyle\.padding = "3px 4px"/, '按钮内边距收紧');
  assert.match(body, /maxWidth: "calc\(100vw - 32px\)"/, '下拉菜单宽度不超视口');
});

test('统计卡：手机两列压缩，桌面保持原样（无对比标题/四列方案）', () => {
  assert.match(src, /usageStatGridMobile: \{ display: "grid", gridTemplateColumns: "repeat\(2, minmax\(0, 1fr\)\)", gap: "6px" \}/);
  assert.match(src, /if \(props\.compact\)/, '卡片有 compact 分支');
  assert.match(src, /padding: "8px 10px"/, '紧凑内边距');
  assert.match(src, /fontSize: "16px", lineHeight: "20px"/, '数值 16px');
  assert.match(src, /var cards = statCards\(mobile\);/, '手机才传 compact');
  assert.match(src, /key: "all", style: S\.usageStatGridMobile \}, cards\)/, '手机 8 张同一个网格（行距统一 6px）');
  assert.match(src, /: \[h\("div", \{ key: "all", style: S\.usageStatGridWide \}, cards\)\]/, '桌面 8 张一个网格（行距=列距=8px）');
  assert.match(src, /usageStatGridWide: \{ display: "grid", gridTemplateColumns: "repeat\(4, minmax\(0, 1fr\)\)", gap: "8px" \}/, '桌面固定一行 4 个');
  assert.equal(/usageStatGridA|usageStatCaption|四列紧凑/.test(src), false, '对比用的四列布局/标题已移除');
});

test('页边距与块间距：手机 10/10/底部 +14，块间距 10', () => {
  assert.match(src, /padding: "10px 10px calc\(var\(--dsh-composer-height, 152px\) \+ 14px\)"/, '手机页边距');
  assert.match(src, /gap: mobile \? "10px" : "12px"/, '块与块之间手机 10px');
  assert.match(src, /padding: "16px 20px calc\(var\(--dsh-composer-height, 152px\) \+ 24px\)"/, '桌面页边距未变');
});

test('趋势图：手机高度 200、隐藏说明、图例紧凑、X 轴防重叠、触摸吸附', () => {
  assert.match(src, /h\(EChart, \{ option: option, serialized: serialized, height: mobile \? 200 : 300 \}\)/, '手机高度 200');
  assert.match(src, /buildTrendOption\(data, metric, mobile\)/, '手机走 compact 分支');
  assert.match(src, /!mobile[\s\S]{0,140}?t\("trend\.note"\)[\s\S]{0,40}?: null,/, '手机隐藏说明');
  assert.match(src, /itemGap: compact \? 8 : 16/, '图例间距紧凑');
  assert.match(src, /itemWidth: compact \? 8 : 10/, '图例图标紧凑');
  assert.match(src, /textStyle: \{ fontSize: compact \? 10 : 11, color: axisColor \}/, '图例字号紧凑');
  assert.match(src, /hideOverlap: true/, 'X 轴标签防重叠');
  assert.match(src, /axisPointer: \{ snap: true \}/, '触摸吸附');
  assert.match(src, /padding: "2px 6px", fontSize: "10px", lineHeight: "16px", borderRadius: "5px"/, '切换按钮与字号一起缩小');
  assert.match(src, /h\(DailyTrend, \{ data: trend, mobile: mobile \}\)/, '调用处传 mobile');
});

test('消耗热力：手机只看最近 6 个月、说明换成近半年、月份只显示月', () => {
  assert.match(src, /var mobile = !!\(props && props\.mobile\);\s*\n\s*\/\/ 手机只看最近 6 个月/, '热力组件接 mobile');
  assert.match(src, /var start = days\.length > 182 \? days\[days\.length - 182\] : days\[0\];/, '按 dayList 末尾切最近 182 天（≈26 周）');
  assert.match(src, /rangeEnd: isFinite\(endMs\) \? localDay\(endMs\) : agg\.rangeEnd,/, '裁剪后的结束日一并回写');
  assert.match(src, /var s = Date\.parse\(viewAgg\.rangeStart\)/, '周数按裁剪范围算');
  assert.match(src, /buildCalendarOption\(viewAgg, bg, layout\.cell, mobile\)/, '图表用裁剪视图 + compact');
  assert.match(src, /"heat\.noteMobile": "（不受筛选条件影响）"/, '手机文案只留「不受筛选条件影响」');
  assert.match(src, /t\(mobile \? "heat\.noteMobile" : "heat\.note"\)/, '手机用短文案');
  assert.match(src, /if \(compact\) return mmNum > 0 \? String\(mmNum\) \+ \(LANG === "zh" \? "月" : ""\) : "";/, '月份标签只显示月');
  assert.match(src, /h\(CalendarHeatmap, \{ rows: calRows, mobile: mobile \}\)/, '调用处传 mobile');
});

test('页签按钮：手机端缩小内边距与字号（桌面保持原样）', () => {
  assert.match(src, /padding: "3px 8px", fontSize: "11px", lineHeight: "16px", borderRadius: "5px"/, '页签按钮缩小');
  assert.match(src, /var tabStyle = mobile\s*\n\s*\? Object\.assign\(\{\}, S\.usageTab/, '仅手机走紧凑分支');
  assert.match(src, /className: "tm-usage-tab"/, '页签带专用 class（便于压住 hover 直角）');
  assert.match(src, /\.tm-usage-tab::before,\.tm-usage-tab::after\{display:none!important\}/, '清掉宿主伪元素悬浮层');
  assert.match(src, /\.tm-usage-tab:focus\{outline:none\}/, '鼠标点击不残留方形焦点框');
});

test('面板说明：手机只留「不受筛选条件影响」，数据来源不变', () => {
  assert.match(src, /"note\.noFilter": "（不受筛选条件影响）"/, '共用短文案');
  assert.match(src, /手机：说明整段去掉/, '供应商统计手机整段去掉说明');
  assert.match(src, /t\(mobile \? "note\.noFilter" : "rank\.note"\)/, '使用排行用短文案');
  assert.match(src, /t\(props\.mobile \? "note\.noFilter" : "rec\.note"\)/, '请求记录用短文案');
  assert.equal(/note\.noFilter[\s\S]{0,40}src\.note/.test(src), false, '数据来源未改动');
});

test('三处标题与说明间距与热力图一致（gap 0 + 说明左移 2px）', () => {
  assert.match(src, /h\("div", \{ style: mobile \? Object\.assign\(\{\}, S\.panelTitleRow, \{ gap: "0px" \}\) : S\.panelTitleRow \}/, '供应商统计');
  const matches = src.match(/marginLeft: (mobile|props\.mobile) \? "-2px" : undefined/g) || [];
  assert.ok(matches.length >= 3, '供应商统计 / 使用排行 / 请求记录 三处（实际 ' + matches.length + '）');
});

test('请求记录：手机 7 列，表格可横滑', () => {
  assert.match(src, /created_at: "24%", model: "20%"/, '时间 22% → 24%');
  assert.match(src, /input_tokens: "10%"/, '新增输入 12% → 10%');
  assert.match(src, /cache_read_tokens: "12%"/, '缓存读保留');
  assert.match(src, /output_tokens: "10%"/, '输出 12% → 10%');
  assert.match(src, /cost_usd: "12%", tps: "12%"/, 'TPS 10% → 12%');
  assert.match(src, /columns = columns\.filter\(function \(c\) \{ return keep\[c\.key\]; \}\)/, '其余列不渲染');
  assert.match(src, /mobileMinWidth: "520px"/, '记录表最小宽 520');
});

test('使用排行：手机只保留 4 列（名称 + 总消耗 + 费用 + 请求次数）', () => {
  assert.match(src, /var keepRank = \{ tokens: "24%", cost_usd: "20%", requests: "20%" \}/, '指标占比 24/20/20');
  assert.match(src, /nameCol\(dim, DIM_LABEL\[dim\], "36%"\)/, '名称列 36%');
  assert.match(src, /\} else if \(dim === "model"\) \{/, 'mobile 与维度分支同链，手机不追加组合列');
});

test('两处右侧按钮：手机端与趋势/页签同尺寸', () => {
  const matches = src.match(/padding: "2px 6px", fontSize: "10px", lineHeight: "16px", borderRadius: "5px"/g) || [];
  assert.ok(matches.length >= 3, '趋势 / 供应商统计 / 排行维度 三处按钮同尺寸（实际 ' + matches.length + '）');
});

test('数据来源：手机 4 列（来源/更新/同步/操作），说明与目录进提示', () => {
  assert.match(src, /"src\.noteMobile": "（数据同步 5 分钟一次）"/, '手机短说明');
  assert.match(src, /t\(mobile \? "src\.noteMobile" : "src\.note"\)/, '标题说明按端切换');
  assert.match(src, /width: mobile \? "20%" : "9%"/, '来源列手机 20%');
  assert.match(src, /width: mobile \? "35%" : "14%"/, '最近更新手机 35%');
  assert.match(src, /width: mobile \? "13%" : "6%"/, '最近同步手机 13%');
  assert.match(src, /width: mobile \? "32%" : "15%"/, '操作手机 32%');
  assert.match(src, /mobile \? null : h\("th", \{ style: Object\.assign\(\{\}, srcTh, \{ width: "34%" \}\) \}, t\("src\.col\.desc"\)\)/, '说明列表头手机隐藏');
  assert.match(src, /data-tip": t\("src\.dshDesc"\) \+ "\\n" \+ \(sources \? sources\.dshSessions/, 'DSH 来源列合并说明与目录提示');
  assert.match(src, /data-tip": t\("src\.ccDesc"\) \+ "\\n" \+ \(sources \? sources\.ccSwitchDb/, 'CC 来源列合并说明与目录提示');
  assert.match(src, /className: mobile \? "tm-src-card" : undefined, style: cardS/, '横滑 class 只给手机');
  assert.match(src, /\.tm-src-card\{overflow-x:auto;/, '卡片横滑（仅手机套 class）');
  assert.match(src, /\.tm-src-card>div:first-child\{position:sticky;left:0/, '标题行 sticky，视觉上不随横滑移动');
  assert.match(src, /tableLayout: "fixed", minWidth: mobile \? "450px" : undefined/, '表格手机最小宽 450');
});

test('请求记录 / 使用排行的表格横滑也隐藏滚动条', () => {
  assert.match(src, /className: "tm-table-scroll", style: \{ overflowX: "auto" \}/, '表格滚动容器带 class');
  assert.match(src, /\.tm-table-scroll\{scrollbar-width:none/, '隐藏滚动条样式');
});

test('热力图：手机周一为起始、字号小一号、左右留白收紧且列数与周对齐', () => {
  assert.match(src, /firstDay: 1/, '周一为每周第一天');
  assert.match(src, /fontSize: compact \? 9 : 10/, '标签字号小一号');
  assert.match(src, /left: compact \? 26 : 44/, '手机左留白 26');
  assert.match(src, /right: compact \? 6 : 12/, '手机右留白 6');
  assert.match(src, /var lead = \(new Date\(s\)\.getDay\(\) \+ 6\) % 7;/, '按周一对齐列数，避免末尾留白');
});

test('模型定价：手机短说明 + 卡片列表（编辑仍走表格）', () => {
  assert.match(src, /"settings\.pricing\.hintMobile": "（单价 \/ 百万 token）"/, '手机短说明');
  assert.match(src, /t\(mobile \? "settings\.pricing\.hintMobile" : "settings\.pricing\.hint"\)/, '标题说明按端切换');
  assert.match(src, /var mobileCard = function \(row\)/, '卡片渲染函数');
  assert.match(src, /if \(mobile && rows && rows\.length && !draft\)/, '只读态用卡片，编辑态仍用表格');
  assert.match(src, /h\(ModelPricingPanel, \{ mobile: mobile \}\)/, '调用处传 mobile');
  assert.match(src, /var mobileEditCard = function \(\)/, '编辑用卡片表单');
  assert.match(src, /if \(mobile && draft\) \{[\s\S]{0,120}?body = mobileEditCard\(\)/, '编辑态走卡片而非表格');
});

test('徽标弹层：按设备加 class，桌面窄窗仍用原下拉', () => {
  assert.match(src, /className: "tm-menu" \+ \(isMobileDevice \? " tm-menu-mobile" : ""\)/, '手机才加 class');
  assert.match(src, /typeof props\.useMobile === "function"[\s\S]{0,120}IS_MOBILE_UA/, '优先用官方 useMobile，缺失时回退 UA');
  assert.match(src, /\.tm-menu\.tm-menu-mobile\{position:fixed!important;left:50%!important/, '手机弹层居中定宽');
  assert.equal(/@media \(max-width:640px\)\{[^}]*\.tm-menu\{/.test(src), false, '弹层规则不再放在视口媒体查询里');
});

test('切换时间窗/筛选时刷新按钮进入刷新中状态', () => {
  assert.match(src, /if \(silent\) setRefreshing\(true\);/, '静默重载时置为刷新中');
  assert.match(src, /setRefreshing\(false\); \/\/ 手动刷新结束/, '加载完成统一清除');
});

test('分页与表格：手机端整排收紧、可折行，表格字号 11px', () => {
  assert.match(src, /minWidth: dense \? "20px" : "24px"/, '分页按钮 24px（dense 20px）');
  assert.match(src, /flexWrap: "nowrap", fontSize: mobile \? "10px" : "11px"/, '分页不折行');
  assert.match(src, /mobile \? null : h\("input", \{/, '手机隐藏页码输入');
  assert.match(src, /mobile \? null : h\("button", \{[\s\S]{0,120}?onClick: jump/, '手机隐藏跳转按钮');
  assert.match(src, /minWidth: mobile \? "58px" : "76px"/, '每页条数下拉收窄');
  assert.match(src, /var tdStyle = mobile \? Object\.assign\(\{\}, S\.usageTd, \{ fontSize: "11px", padding: "4px 4px"/, '单元格 11px 紧凑');
  assert.match(src, /fontSize: mobile \? "11px" : "12px", tableLayout: "fixed"/, '表格字号随端切换');
  assert.match(src, /rows: data\.rows, mobile: props\.mobile/, '记录表接 mobile');
  assert.match(src, /rows: pageRows, mobile: props\.mobile/, '排行表接 mobile');
  assert.match(src, /minWidth: mobile \? \(props\.mobileMinWidth \|\| "620px"\) : undefined/, '手机表格最小宽可配（默认 620）');
  assert.match(src, /props\.mobile \? "5" : "10"/, '手机默认每页 5 条');
  assert.match(src, /return \[1, "…", totalPages\];/, '普通面板显示 1 … N');
  assert.match(src, /var raw = \[1, page, totalPages\];/, 'dense 面板保留首页/当前页/末页');
  assert.match(src, /if \(page <= 2\) raw\.push\(2\);/, '首页附近补第 2 页 → 1 2 … N');
  assert.match(src, /if \(page >= totalPages - 1\) raw\.push\(totalPages - 1\);/, '末页附近补 N-1 → 1 … N-1 N');
  const densePasses = src.match(/dense: props\.mobile,/g) || [];
  assert.ok(densePasses.length >= 2, '请求记录与使用排行都传 dense（实际 ' + densePasses.length + '）');
  assert.match(src, /id: "5", label: "5"/, '每页条数含 5');
  assert.match(src, /mobileMinWidth: "360px"/, '排行表最小宽 360（列更紧凑）');
  assert.match(src, /h\(EChart, \{ option: option, serialized: serialized, height: 200 \}\)/, '供应商统计手机高度 200');
  assert.match(src, /className: "tm-bars-scroll", style: \{ overflowX: "auto"/, '供应商统计可横向滚动');
  assert.match(src, /Math\.max\(320, data\.providers\.length \* 94 \+ 48\)/, '每个供应商留 94px 最小宽');
  assert.match(src, /injectCss\("tm-bars-scroll"/, '图区滚动条隐藏');
  assert.equal(/fmtRecordTimeShort/.test(src), false, '时间列恢复完整格式（横滑后无需缩写）');
});
