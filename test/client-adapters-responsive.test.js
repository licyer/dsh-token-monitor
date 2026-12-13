/**
 * 设置页「已适配供应商」的响应式渲染（client.js 的 AdaptersBody / NarrowGate）。
 *
 * 宽屏走原表格（供应商 rowSpan + 四列），窄屏（<=520px）改成一卡一家。
 * 0.3 起用 Slot 注入的 useMediaQuery；0.2.2 及更早没有该 props，回退 matchMedia。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

/** 按名字截取函数源码（大括号配平）。 */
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

const h = (tag, props, ...children) => ({ tag, props: props || {}, children: children.flat() });
const t = (key) => 't:' + key;
const PALETTE = { success: '#22c55e' };
const React = {
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
};

const factory = new Function(
  'h', 't', 'PALETTE', 'React', 'NARROW_QUERY',
  [
    'var NARROW_QUERY = "(max-width: 520px)";',
    extract('NarrowWithHook'),
    extract('NarrowWithMedia'),
    extract('NarrowGate'),
    extract('AdaptersBody'),
    'return { NarrowGate, NarrowWithHook, NarrowWithMedia, AdaptersBody };',
  ].join('\n'),
);
const { NarrowGate, NarrowWithHook, NarrowWithMedia, AdaptersBody } = factory(h, t, PALETTE, React, '(max-width: 520px)');

/** 把 `<函数组件>` 一路渲染到宿主元素（React 里这事由 renderer 做）。 */
function render(node, depth = 0) {
  let cur = node;
  while (cur && typeof cur.tag === 'function' && depth < 10) {
    cur = cur.tag(cur.props || {});
    depth += 1;
  }
  return cur;
}

const GROUPS = [
  { vendor: 'DeepSeek', providers: [{ id: 'deepseek', provider: 'DeepSeek', adapted: true, verified: true }] },
  {
    vendor: 'SkyAPI',
    providers: [
      { id: 'skyapi', provider: 'SkyAPI', adapted: true, verified: true },
      { id: 'other', provider: 'Other', adapted: true, verified: false },
    ],
  },
];

test('窄屏：一卡一家，卡片里带供应商、适配与验证状态', () => {
  const node = AdaptersBody({ groups: GROUPS, narrow: true });
  assert.equal(node.tag, 'div', '窄屏容器是 div');
  assert.equal(node.children.length, 3, '每个提供方一张卡');
  const first = node.children[0];
  assert.equal(first.tag, 'div');
  const texts = JSON.stringify(first);
  assert.match(texts, /DeepSeek/, '卡片里有提供方名');
  assert.match(texts, /t:settings\.adapters\.verified/, '已验证状态');
  assert.match(texts, /t:settings\.adapters\.colAdapted/, '适配状态');
});

test('宽屏：仍是表格，供应商用 rowSpan 合并', () => {
  const node = AdaptersBody({ groups: GROUPS, narrow: false });
  assert.equal(node.tag, 'table');
  const tbody = node.children.find((c) => c && c.tag === 'tbody');
  assert.ok(tbody, '应有 tbody');
  assert.equal(tbody.children.length, 3, '三个提供方三行');
  const firstVendorCell = tbody.children[0].children[0];
  assert.equal(firstVendorCell.tag, 'td');
  assert.equal(firstVendorCell.props.rowSpan, 1, '单提供方供应商 rowSpan=1');
  const skyapiRow = tbody.children[1];
  assert.equal(skyapiRow.children[0].props.rowSpan, 2, '同一供应商的两家合并 rowSpan=2');
});

test('NarrowGate：props 有 useMediaQuery 时用 hook 分支', () => {
  const seen = [];
  const element = NarrowGate({
    useMediaQuery: (q) => { seen.push(q); return true; },
    children: (narrow) => ({ tag: 'flag', props: { narrow } }),
  });
  assert.equal(element.tag, NarrowWithHook, '有 hook 时选 hook 分支');
  const node = render(element);
  assert.deepEqual(seen, ['(max-width: 520px)'], '查询用 520px 断点');
  assert.equal(node.tag, 'flag');
  assert.equal(node.props.narrow, true, '把结果透传给渲染函数');
});

test('NarrowGate：没有 useMediaQuery 时回退 matchMedia 分支', () => {
  const element = NarrowGate({ children: () => null });
  assert.equal(element.tag, NarrowWithMedia, '0.2.2 走回退组件');
  assert.equal(NarrowGate({ useMediaQuery: () => false, children: () => null }).tag, NarrowWithHook);
});

test('NarrowWithHook 只调用一次查询并透传布尔值', () => {
  let calls = 0;
  const node = NarrowWithHook({
    useMediaQuery: () => { calls += 1; return false; },
    children: (narrow) => ({ tag: 'x', props: { narrow } }),
  });
  assert.equal(calls, 1);
  assert.equal(node.props.narrow, false);
});
