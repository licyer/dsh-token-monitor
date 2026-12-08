import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_RANGE_DAYS, dayGap, normDay, parseRange, rangeFromQuery } from '../lib/util/window.js';

test('normDay 只接受合法日期串，非法值返回空串', () => {
  assert.equal(normDay('2026-12-07'), '2026-12-07');
  assert.equal(normDay(' 2026-12-07 '), '2026-12-07');
  // 缺零 / 不存在的日子 / 越界月份 / 空值 / 带时间戳都不算合法日期
  assert.equal(normDay('2026-2-7'), '');
  assert.equal(normDay('2026-02-31'), '');
  assert.equal(normDay('2026-13-01'), '');
  assert.equal(normDay('2026-12-07T00:00:00'), '');
  assert.equal(normDay(''), '');
  assert.equal(normDay(null), '');
  assert.equal(normDay(undefined), '');
});

test('dayGap 按日历日计算（跨月、闰年）', () => {
  assert.equal(dayGap('2026-12-07', '2026-12-07'), 0);
  assert.equal(dayGap('2026-12-01', '2026-12-07'), 6);
  assert.equal(dayGap('2026-02-27', '2026-03-02'), 3); // 2026 非闰年
  assert.equal(dayGap('2024-02-27', '2024-03-02'), 4); // 2024 闰年
});

test('parseRange：缺参 / 非法 / 倒置一律 null（调用方回落 days）', () => {
  assert.equal(parseRange('2026-12-01', ''), null);
  assert.equal(parseRange('', '2026-12-07'), null);
  assert.equal(parseRange('2026-12-31', '2026-12-01'), null);
  assert.equal(parseRange('2026-02-31', '2026-03-01'), null);
  assert.equal(parseRange(null, null), null);
});

test('parseRange：合法区间原样返回（含首尾同一天）', () => {
  assert.deepEqual(parseRange('2026-12-01', '2026-12-07'), { from: '2026-12-01', to: '2026-12-07' });
  assert.deepEqual(parseRange('2026-12-07', '2026-12-07'), { from: '2026-12-07', to: '2026-12-07' });
});

test('parseRange：超长区间把起点夹到上限，保留结束日期', () => {
  const r = parseRange('2000-01-01', '2026-12-07');
  assert.equal(r.to, '2026-12-07');
  assert.equal(dayGap(r.from, r.to), MAX_RANGE_DAYS - 1);
  assert.equal(r.from.slice(0, 4), '2016');
});

test('rangeFromQuery：没带 from/to → 走 days 语义', () => {
  assert.deepEqual(rangeFromQuery(new URLSearchParams('days=7')), { win: null });
  assert.deepEqual(rangeFromQuery(new URLSearchParams('')), { win: null });
});

test('rangeFromQuery：合法区间原样带出（超长照常夹到上限）', () => {
  assert.deepEqual(
    rangeFromQuery(new URLSearchParams('from=2026-12-01&to=2026-12-07')),
    { win: { from: '2026-12-01', to: '2026-12-07' } },
  );
  const { win } = rangeFromQuery(new URLSearchParams('from=2000-01-01&to=2026-12-07'));
  assert.equal(dayGap(win.from, win.to), MAX_RANGE_DAYS - 1);
});

test('rangeFromQuery：带了但非法 → invalid（路由回 400，不能回落成"全部"）', () => {
  // 只传 from/to 时 days 缺省为 0 = "全部"；任何一种非法都必须拦下，而不是静默放大统计范围
  for (const q of [
    'from=2026-12-31&to=2026-12-01', // 倒置
    'from=2026-02-31&to=2026-03-01', // 不存在的日子
    'from=2026-12-01',               // 只带一端
    'to=2026-12-07',
    'from=&to=',                     // 空值
    'from=abc&to=2026-12-07',        // 格式不对
    'days=7&from=bad&to=2026-12-07', // 同时带 days 也不放过
  ]) {
    assert.deepEqual(rangeFromQuery(new URLSearchParams(q)), { invalid: true }, q);
  }
});
