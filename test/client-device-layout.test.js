/**
 * 环境判定骨架（client.js 的 DeviceGate / computeMobileUA / usageLayoutStyles）。
 *
 * 目的：把「手机 / 电脑」的分叉点先建好——DeviceGate 读环境，UsageView 往下传一个布尔，
 * UsageBody 用 usageLayoutStyles 取样式。**当前两套样式完全相同**，所以视觉零变化；
 * 之后要差异化移动端，只改 usageLayoutStyles 与 UsageBody 内的条件渲染即可。
 *
 * 0.3 起用 Slot props 的 `useMobile()`（官方按 UA 判定）；0.2.2 及更早没有该 props，
 * 用 computeMobileUA 按官方同一套规则自算，结论一致。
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

const S = { usageRoot: { width: '100%', height: '100%' } };
const h = (tag, props, ...children) => ({ tag, props: props || {}, children: children.flat() });
const React = { useContext: () => false };

const factory = new Function(
  'h', 'React', 'S',
  [
    extract('computeMobileUA'),
    extract('DeviceGate'),
    extract('DeviceWithHook'),
    extract('DeviceWithUA'),
    extract('usageLayoutStyles'),
    'var IS_MOBILE_UA = false;',
    'return { computeMobileUA, DeviceGate, DeviceWithHook, DeviceWithUA, usageLayoutStyles, IS_MOBILE_UA };',
  ].join('\n'),
);
const { computeMobileUA, DeviceGate, DeviceWithHook, DeviceWithUA, usageLayoutStyles } =
  factory(h, React, S);

function render(node, depth = 0) {
  let cur = node;
  while (cur && typeof cur.tag === 'function' && depth < 10) {
    cur = cur.tag(cur.props || {});
    depth += 1;
  }
  return cur;
}

test('UA 判定：手机（Android/iPhone/iPad）为 true', () => {
  for (const ua of [
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
    'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)',
  ]) {
    assert.equal(computeMobileUA({ userAgent: ua }), true);
  }
});

test('UA 判定：桌面（Windows / macOS 无触屏）为 false', () => {
  assert.equal(computeMobileUA({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), false);
  assert.equal(computeMobileUA({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 }), false);
});

test('UA 判定：MacIntel + 触屏按 iPad 处理', () => {
  assert.equal(computeMobileUA({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', platform: 'MacIntel', maxTouchPoints: 5 }), true);
});

test('UA 判定：navigator 缺字段也不抛错', () => {
  assert.equal(computeMobileUA(null), false);
  assert.equal(computeMobileUA({}), false);
});

test('DeviceGate：有 useMobile 时用官方口径', () => {
  const element = DeviceGate({ useMobile: () => true, children: (m) => ({ tag: 'x', props: { m } }) });
  assert.equal(element.tag, DeviceWithHook, '0.3 走 hook 分支');
  assert.equal(render(element).props.m, true);
});

test('DeviceGate：没有 useMobile 时用自算 UA 结论', () => {
  const element = DeviceGate({ children: (m) => ({ tag: 'x', props: { m } }) });
  assert.equal(element.tag, DeviceWithUA, '0.2.2 走 UA 分支');
});

test('usageLayoutStyles：当前手机与电脑返回同一份样式（视觉零变化）', () => {
  assert.equal(usageLayoutStyles(false).usageRoot, S.usageRoot);
  assert.equal(usageLayoutStyles(true).usageRoot, S.usageRoot);
});

test('链路：UsageView 经 DeviceGate 传 mobile，UsageBody 用 usageLayoutStyles，根容器吃 layout.usageRoot', () => {
  assert.match(src, /function UsageView\(props\) \{[\s\S]{0,400}DeviceGate/, 'UsageView 经 DeviceGate 判定环境');
  assert.match(src, /function UsageBody\(props\) \{[\s\S]{0,400}usageLayoutStyles\(!!\(props && props\.mobile\)\)/, 'UsageBody 用 usageLayoutStyles 取样式');
  assert.match(src, /className: "tm-usage-scroll", style: layout\.usageRoot/, '根容器使用 layout.usageRoot');
  assert.match(src, /\}, UsageView\);/, 'slot 注册仍指向 UsageView');
});
