/**
 * 「默认时间窗」的取值归一化（client.js 的 normalizeDefaultDays）。
 *
 * 设置页下拉现在与页面按钮保持一致（当天 / 昨天 / 7天 / 30天），
 * 老配置里的 -2（当月）/ 0（全部）不再可选，读取与保存时统一回落到当天 1。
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

const allowed = src.match(/var DEFAULT_DAYS_ALLOWED = \[([^\]]+)\];/);
assert.ok(allowed, 'client.js 必须定义 DEFAULT_DAYS_ALLOWED');

const normalize = new Function(
  `var DEFAULT_DAYS_ALLOWED = [${allowed[1]}];\n${extract('normalizeDefaultDays')}\nreturn normalizeDefaultDays;`,
)();

test('允许的四个窗口原样返回', () => {
  for (const v of [1, -1, 7, 30]) {
    assert.equal(normalize(v), v);
    assert.equal(normalize(String(v)), v, '字符串数字也应识别');
  }
});

test('老配置的当月(-2) / 全部(0) 回落到当天(1)', () => {
  assert.equal(normalize(-2), 1);
  assert.equal(normalize(0), 1);
});

test('非法值一律回落当天', () => {
  assert.equal(normalize(3650), 1);
  assert.equal(normalize(2), 1);
  assert.equal(normalize('abc'), 1);
  assert.equal(normalize(undefined), 1);
  assert.equal(normalize(null), 1);
});

test('设置页下拉只列页面那 4 个窗口（不含当月/全部/自定义）', () => {
  const pageBlock = src.slice(src.indexOf('var PAGE_WINDOW_OPTIONS = ['), src.indexOf('];', src.indexOf('var PAGE_WINDOW_OPTIONS = [')));
  assert.match(pageBlock, /v: "custom"/);
  for (const v of ['v: 1,', 'v: -1,', 'v: 7,', 'v: 30,']) assert.ok(pageBlock.includes(v), '缺 ' + v);
  assert.equal(pageBlock.includes('v: -2'), false, '页面与设置都不应再有「当月」');
  assert.equal(pageBlock.includes('v: 0,'), false, '页面与设置都不应再有「全部」');

  // 设置页直接复用 PAGE_WINDOW_OPTIONS 过滤掉 custom
  assert.ok(src.includes('var windowOptions = PAGE_WINDOW_OPTIONS.filter(function (o) { return o.v !== "custom"; });'));
  assert.equal(src.includes('var WINDOW_OPTIONS'), false, '旧的全量窗口表应已删除');
});
