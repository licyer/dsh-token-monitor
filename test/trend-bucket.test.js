/**
 * 趋势粒度分桶（client.js 里的 bucketBySpan）边界测试。
 *
 * client.js 是手工维护的单文件插件包，不经过构建、也不导出内部函数，
 * 因此这里从源码里抽取相关函数求值，只测纯逻辑（不渲染 React）。
 * 断言重点是「跨度 → 粒度」的档位边界，以及分桶聚合是否守恒。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

/** 从源码抽取一个顶层 function 声明（含函数体）。 */
function extract(name, count = 1) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error('未找到函数 ' + name + '，client.js 结构可能已变');
  // 逐字符扫描匹配花括号，避免正则跨函数
  let depth = 0;
  let i = src.indexOf('{', start);
  const bodyStart = i;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  const fn = src.slice(start, i + 1);
  assert.ok(count === 1, '仅支持抽取一次');
  return fn;
}

const names = ['localDay', 'parseDayStr', 'dayShift', 'mondayOf', 'weekRangeLabel', 'bucketBySpan'];
const bundle = names.map((n) => extract(n)).join('\n');
// bucketBySpan 依赖的辅助函数 + 导出
const factory = new Function(`${bundle}\nreturn { bucketBySpan, dayShift, mondayOf };`);
const { bucketBySpan, dayShift } = factory();

/** 造 N 天连续数据（每天 1 次请求、1 元），起点固定便于断言刻度。 */
function makeDays(start, count) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push({
      day: dayShift(start, i), cost: 1, requests: 1, input: 10, output: 5,
      cacheRead: 0, cacheWrite: 0, durSum: 0, durOut: 0,
    });
  }
  return out;
}
const sum = (rows, key) => rows.reduce((s, r) => s + r[key], 0);

const span = (count) => count - 1; // bucketBySpan 的入参是「首尾日期差」

/* ------------------------------ 档位边界 ------------------------------ */

test('31 天（跨度 30）→ 按天：不合并', () => {
  const rows = makeDays('2026-01-01', 31);
  const out = bucketBySpan(rows, span(31));
  assert.equal(out.length, 31);
  assert.equal(out[0].day, '2026-01-01');
});

test('32 天（跨度 31）→ 按周：合并成周桶', () => {
  const rows = makeDays('2026-01-01', 32);
  const out = bucketBySpan(rows, span(32));
  assert.ok(out.length < 32, '应按周合并');
  assert.equal(sum(out, 'requests'), 32, '聚合后总量守恒');
  assert.ok(out.every((b) => b.range && typeof b.range === 'string'), '周桶带 range');
});

test('180 天（跨度 179）→ 仍按周', () => {
  const rows = makeDays('2026-01-01', 180);
  const out = bucketBySpan(rows, span(180));
  assert.ok(out.length > 12, '180 天按周应有 20+ 个桶');
  assert.ok(out.every((b) => b.day.length === 10), '周桶刻度是具体日期');
});

test('181 天（跨度 180）→ 按月：刻度变 YYYY-MM', () => {
  const rows = makeDays('2026-01-01', 181);
  const out = bucketBySpan(rows, span(181));
  assert.ok(out.every((b) => /^\d{4}-\d{2}$/.test(b.day)), '月桶刻度应为 YYYY-MM');
  assert.equal(sum(out, 'requests'), 181);
});

/* ------------------------------ 聚合正确性 ------------------------------ */

test('周桶刻度 = 下周一，range 覆盖该周', () => {
  // 2026-03-02 是周一
  const rows = makeDays('2026-03-02', 40);
  const out = bucketBySpan(rows, 39);
  const first = out[0];
  assert.equal(first.range, '03-02~03-09', '第一桶 range 应为周一~下周一');
  assert.equal(first.day, '2026-03-09', '刻度取下周一（区间结束边界）');
});

test('月桶聚合后成本/请求/TPS 累加正确', () => {
  const rows = makeDays('2026-01-01', 200);
  // 给两天塞 TPS 原始量，验证月桶重算 TPS 而不是平均
  rows[0].durSum = 1000; rows[0].durOut = 100;
  rows[1].durSum = 3000; rows[1].durOut = 200;
  const out = bucketBySpan(rows, 199);
  const jan = out[0];
  assert.equal(jan.requests, 31, '1 月应有 31 天');
  assert.equal(jan.tps, (300 * 1000) / 4000, 'TPS 按 durSum/durOut 重算');
});

test('空输入不崩', () => {
  assert.deepEqual(bucketBySpan([], 0), []);
});

/* ---------------------- 源码一致性（防止逻辑被改回去） ---------------------- */

test('client.js 里的粒度阈值仍是 30 / 180', () => {
  assert.ok(src.includes('if (spanDays <= 30) return entries;'), '按天阈值应为 30（31 天）');
  assert.ok(src.includes('spanDays >= 180'), '按月阈值应为 180（181 天）');
});
