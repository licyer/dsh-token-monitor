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
