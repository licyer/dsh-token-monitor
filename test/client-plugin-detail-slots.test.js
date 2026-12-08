/**
 * 官方插件详情页的两个插槽：
 *  - plugins.detail.badge   → 标题旁「打开设置」（Lucide 齿轮）
 *  - plugins.detail.actions → 「更新」左侧的「返回对话」，尽量拼上当前对话名
 *
 * client.js 不导出组件，这里从源码抽函数求值，用桩替换 h / S / t / PLUGIN_NAME /
 * safeLayoutService / openPluginSettings，只测行为与接线。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function extractFn(name) {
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

const pluginName = (src.match(/var PLUGIN_NAME = "([^"]+)";/) || [])[1];
assert.ok(pluginName, 'client.js 必须定义 PLUGIN_NAME');
const ourPkg = { name: pluginName };
const otherPkg = { name: 'other-plugin' };

const h = (tag, props, ...children) => ({ tag, props, children });
const S = { windowBtn: { border: '1px', borderRadius: '6px' } };
const t = (key) => 't:' + key;

function texts(node, out = []) {
  if (node == null) return out;
  if (typeof node === 'string') { out.push(node); return out; }
  for (const c of node.children || []) texts(c, out);
  return out;
}

/* ------------------------- 打开设置（badge 插槽） ------------------------- */

function loadSettingsEntry(opened = { count: 0 }) {
  const fn = new Function('h', 'S', 't', 'PLUGIN_NAME', 'openPluginSettings',
    `var PLUGIN_NAME = ${JSON.stringify(pluginName)};\n${extractFn('OpenSettingsEntry')}\nreturn OpenSettingsEntry;`);
  return fn(h, S, t, pluginName, () => { opened.count += 1; });
}

test('打开设置：只在我们的插件页渲染', () => {
  const Comp = loadSettingsEntry();
  assert.equal(Comp({ subject: { pkg: otherPkg } }), null);
  assert.equal(Comp({}), null);
  assert.ok(Comp({ subject: { pkg: ourPkg } }), '自己的页面应渲染');
});

test('打开设置：齿轮图标 + 词条文案 + 点击打开设置页', () => {
  const opened = { count: 0 };
  const Comp = loadSettingsEntry(opened);
  const node = Comp({ subject: { pkg: ourPkg } });
  assert.equal(node.tag, 'button');
  const icons = (node.children || []).filter((c) => c && c.tag === 'svg');
  assert.equal(icons.length, 1, '应有一个 Lucide 图标');
  assert.ok((icons[0].children || []).some((c) => c && c.tag === 'circle'), '齿轮图标应含中心圆');
  // 官方 Tag：radius 999 / padding 1px 8px / 11px 字 / line-height 17px / 500 字重
  assert.equal(node.props.style.borderRadius, '999px', '应与官方 Tag 同为胶囊');
  assert.equal(node.props.style.padding, '1px 8px');
  assert.equal(node.props.style.fontSize, '11px');
  assert.equal(node.props.style.lineHeight, '17px');
  assert.equal(node.props.style.fontWeight, 500);
  assert.equal(node.props.style.border, 0, '官方 Tag 无边框');
  assert.match(node.props.style.background, /bg-module-platform/, '应使用 Tag 的填充底 token');
  assert.ok(texts(node).includes('t:plugins.openSettings'));
  node.props.onClick();
  assert.equal(opened.count, 1, '点击应调用 openPluginSettings');
});

/* ------------------------- 返回对话（actions 插槽） ------------------------- */

function loadBackAction(layout) {
  const fn = new Function('h', 'PLUGIN_NAME', 'safeLayoutService', 'BackToChatButton',
    `var PLUGIN_NAME = ${JSON.stringify(pluginName)};\n${extractFn('BackToChatAction')}\nreturn BackToChatAction;`);
  const Button = () => 'rendered';
  return fn(h, pluginName, () => layout, Button);
}

function loadBackButton(layout) {
  const fn = new Function('h', 'S', 't',
    `${extractFn('BackToChatButton')}\nreturn BackToChatButton;`);
  return fn(h, S, t);
}

test('返回对话：其他插件页 / 拿不到 layout 时不渲染', () => {
  const withLayout = loadBackAction({ selectPanel() {} });
  assert.equal(withLayout({ subject: { pkg: otherPkg } }), null);
  const noLayout = loadBackAction(null);
  assert.equal(noLayout({ subject: { pkg: ourPkg } }), null);
});

test('返回对话：有 layout 时渲染内层按钮并透传 layout/useSessions', () => {
  const layout = { selectPanel() {} };
  const Comp = loadBackAction(layout);
  const useSessions = () => null;
  const node = Comp({ subject: { pkg: ourPkg }, useSessions });
  assert.equal(typeof node.tag, 'function', '应交给内层组件渲染');
  assert.equal(node.props.layout, layout, '应透传 layout');
  assert.equal(node.props.useSessions, useSessions, '应透传 useSessions');
});

test('返回对话：拼上当前对话名，拿不到就只显示「返回对话」', () => {
  const Button = loadBackButton({ selectPanel() {} });
  const withTitle = Button({
    layout: { selectPanel() {} },
    useSessions: (sel) => sel({ byId: { a: { retainedBy: { mainView: 1 }, title: '我的对话' } } }),
  });
  const label = texts(withTitle).find((x) => typeof x === 'string' && x.startsWith('t:plugins.backToChat'));
  assert.ok(label, '应渲染文案');
  assert.match(label, /^t:plugins.backToChat/, '文案应以「返回对话」开头');
  assert.match(label, /：我的对话/, '应改用冒号拼对话名');
  // 官方 Button：sm 尺寸（高 28 / 12px 字 / line-height 18 / padding 0 10 / radius-sm）
  assert.equal(withTitle.props.style.height, '28px');
  assert.equal(withTitle.props.style.padding, '0 10px');
  assert.equal(withTitle.props.style.fontSize, '12px');
  assert.equal(withTitle.props.style.lineHeight, '18px');
  assert.match(withTitle.props.style.borderRadius, /radius-sm/);
  // outline 变体：透明 border + inset 0 0 0 .5px 描边
  assert.match(withTitle.props.style.border, /^\.5px solid transparent/);
  assert.match(withTitle.props.style.boxShadow, /inset 0 0 0 var\(--dsh-hairline-width/);
  assert.match(withTitle.props.style['--dsh-button-outline-color'], /label-primary/, '描边应为文字色 60%');
  const icons = (withTitle.children || []).filter((c) => c && c.tag === 'svg');
  assert.equal(icons.length, 0, '返回对话不应再带图标');

  const noTitle = Button({
    layout: { selectPanel() {} },
    useSessions: (sel) => sel({ byId: { a: { retainedBy: { mainView: 0 }, title: '别的' } } }),
  });
  const label2 = texts(noTitle).find((x) => typeof x === 'string' && x.startsWith('t:plugins.backToChat'));
  assert.equal(label2, 't:plugins.backToChat', '拿不到活跃会话就只显示「返回对话」');
});

test('返回对话：点击调用 selectPanel(null)，抛错不冒泡', () => {
  const calls = [];
  const Button = loadBackButton({ selectPanel: (id) => calls.push(id) });
  Button({ layout: { selectPanel: (id) => calls.push(id) }, useSessions: () => null }).props.onClick();
  assert.deepEqual(calls, [null], '应切到对话视图');

  const Thrower = loadBackButton({ selectPanel() { throw new Error('boom'); } });
  const node = Thrower({ layout: { selectPanel() { throw new Error('boom'); } }, useSessions: () => null });
  assert.doesNotThrow(() => node.props.onClick());
});

/* ------------------------------ 接线 ------------------------------ */

test('两个插槽 id 与位置正确，且不再有下方 section', () => {
  assert.ok(src.includes('ctx.slots.inject("plugins.detail.badge"'));
  assert.ok(src.includes('id: "token-monitor-open-settings"'));
  assert.ok(src.includes('ctx.slots.inject("plugins.detail.actions"'));
  assert.ok(src.includes('id: "token-monitor-back-to-chat"'));
  assert.equal(src.includes('plugins.detail.section'), false, '底部区块应已移除');
});

test('client.js 里定义了 PLUGIN_NAME 常量（缺了详情页会渲染失败）', () => {
  assert.equal(pluginName, 'dsh-token-monitor');
});

test('safeLayoutService 只在 selectPanel 是函数时返回服务，且取服务有容错', () => {
  const fn = extractFn('safeLayoutService');
  assert.match(fn, /typeof layout\.selectPanel === "function"/);
  assert.match(fn, /catch \(_e\) \{ return null; \}/);
});
test('中英词条：返回对话 / 打开设置各一条', () => {
  for (const key of ['plugins.backToChat', 'plugins.openSettings']) {
    const hits = src.split(`"${key}":`).length - 1;
    assert.equal(hits, 2, key + ' 应中英各一条，实际 ' + hits);
  }
});
