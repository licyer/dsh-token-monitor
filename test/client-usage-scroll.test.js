/**
 * 用量页横向滚动修复（client.js 的 usageRoot / usageHeader 样式）。
 *
 * 手机端「客户端 / 供应商 / 模型 + 时间窗 + 刷新」一行放不下时，会把整页撑出横向滚动。
 * 修复：根容器关掉横向滚动（overflow-x:hidden），头部行允许折行（flex-wrap:wrap）。
 * 桌面端内容放得下，两者都不改变现有视觉。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function styleBlock(name) {
  const start = src.indexOf(`\t${name}: {`);
  if (start < 0) throw new Error('未找到样式 ' + name);
  const end = src.indexOf('\n\t},', start);
  if (end < 0) throw new Error('样式块未闭合 ' + name);
  return src.slice(start, end);
}

test('用量页根容器：纵向滚动、显式关闭横向滚动', () => {
  const block = styleBlock('usageRoot');
  assert.match(block, /overflowY: "auto"/, '纵向仍可滚动');
  assert.match(block, /overflowX: "hidden"/, '不能再让整页横向滚动');
});

test('用量页头部行：允许折行，并给出行间距', () => {
  const block = styleBlock('usageHeader');
  assert.match(block, /flexWrap: "wrap"/, '窄屏放不下时换到第二行');
  assert.match(block, /rowGap: "6px"/, '折行后两行之间留 6px');
  assert.match(block, /display: "flex"/, '仍是 flex 行');
});

test('用量页表格用 tableLayout:fixed，不会被内容撑宽', () => {
  const tables = [...src.matchAll(/h\("table", \{ style: \{[^}]*tableLayout: "fixed"[^}]*\}/g)];
  assert.ok(tables.length >= 2, '用量页主要表格应固定列宽（实测 ' + tables.length + ' 处）');
});
