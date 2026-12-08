/**
 * 弹层「新版本」跳官方插件页的行为契约（静态断言）。
 *
 * client.js 是手工维护的单文件客户端包，内部函数不导出，且跳转依赖 DSH 运行时服务，
 * 因此这里只校验"降级链与接线"这些结构约定，防止以后被改坏：
 *  - 三级降级顺序：pluginNavigation → layout → 设置页
 *  - 每一级都包了 try/catch，旧版 DSH 上不能抛错
 *  - 弹层按钮接的是 openOfficialPluginPage，不再是 openPluginSettings
 *  - 包名写死为 dsh-token-monitor（官方插件页用它定位）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const fnStart = src.indexOf('function openOfficialPluginPage');
const fnEnd = src.indexOf('\n\t\t}', src.indexOf('return false;', fnStart));
const fn = src.slice(fnStart, fnEnd);
// 文档注释在函数声明之前，@returns 等契约写在注释里
const docStart = src.lastIndexOf('/**', fnStart);
const doc = src.slice(docStart, fnStart);

test('openOfficialPluginPage 存在且返回布尔值', () => {
  assert.ok(fnStart > 0, '函数应存在');
  assert.match(doc, /@returns \{boolean\}/);
  assert.match(fn, /return true;/);
  assert.match(fn, /return false;/);
});

test('三级降级顺序：官方详情页 → 插件列表 → 设置页', () => {
  const a = fn.indexOf('pluginNavigation');
  const b = fn.indexOf('selectPanel');
  const c = fn.indexOf('openPluginSettings()');
  assert.ok(a > 0 && b > 0 && c > 0, '三条路径都应出现');
  assert.ok(a < b && b < c, '顺序应为 pluginNavigation → layout.selectPanel → openPluginSettings');
});

test('每一级降级都包了 try/catch（旧版 DSH 不抛错）', () => {
  const tries = fn.split('catch (').length - 1;
  assert.ok(tries >= 2, '至少两级需要 try/catch，实际 ' + tries);
});

test('包名使用 dsh-token-monitor', () => {
  assert.match(fn, /var pkg = "dsh-token-monitor";/);
});

test('弹层「新版本」按钮接到官方页跳转', () => {
  assert.ok(
    src.includes('onClick: function () { setOpen(false); openOfficialPluginPage(); }'),
    '按钮应调用 openOfficialPluginPage',
  );
  assert.equal(
    src.includes('onClick: function () { setOpen(false); openPluginSettings(); }'),
    false,
    '不应再直接跳设置页',
  );
});
