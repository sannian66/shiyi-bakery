// WXML 最小渲染器（评审5-UI 回归测试用）：把页面 WXML 按给定 data 展开成节点树，
// 支持 wx:if / wx:elif / wx:else、wx:for（wx:for-item / wx:for-index）、block、{{表达式}} 与 <wxs src> 模块。
// 自定义组件（price、empty 等）不展开，只保留解析后的属性，用例按属性断言。
// 用途：断言“页面在某份数据下显示什么”，而不是对源码做正则；只模拟数据绑定，不做布局与样式。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../../miniprogram');
const VOID = new Set(['input', 'image', 'wxs', 'import', 'include', 'icon', 'progress']);

/** 解析成 { tag, attrs, children } / { text } 树 */
function parse(src) {
  src = src.replace(/<!--[\s\S]*?-->/g, '');
  const root = { tag: '#root', attrs: {}, children: [] };
  const stack = [root];
  const re = /<\/?([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(src))) {
    const top = stack[stack.length - 1];
    if (m[4] !== undefined) {
      if (m[4].trim()) top.children.push({ text: m[4] });
      continue;
    }
    if (m[0].startsWith('</')) {
      while (stack.length > 1 && stack.pop().tag !== m[1]);
      continue;
    }
    const attrs = {};
    for (const a of m[2].matchAll(/([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g))
      attrs[a[1]] = a[2] !== undefined ? a[2] : a[3] !== undefined ? a[3] : true;
    const node = { tag: m[1], attrs, children: [] };
    top.children.push(node);
    if (!m[3] && !VOID.has(m[1])) stack.push(node);
  }
  return root;
}

function loadWxs(file) {
  const mod = { exports: {} };
  const ctx = vm.createContext({
    module: mod,
    getRegExp: (p, f) => new RegExp(p, f),
    getDate: (...a) => new Date(...a),
    Math,
    JSON,
    Number,
    parseInt,
    parseFloat,
  });
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return mod.exports;
}

function evaluate(expr, scope) {
  const proxy = new Proxy(scope, { has: () => true, get: (t, k) => (k === Symbol.unscopables ? undefined : t[k]) });
  try {
    // eslint-disable-next-line no-new-func
    return new Function('s', 'with (s) { return (' + expr + '); }')(proxy);
  } catch (e) {
    // 与 WXML 一致：路径上某一级是 undefined/null 时整个表达式取 undefined，不报错
    if (e instanceof TypeError) return undefined;
    e.message += '：{{' + expr + '}}';
    throw e;
  }
}

/** 属性/文本里的 {{}}：整串只有一个 {{}} 时返回原值，否则拼成字符串 */
function interp(str, scope) {
  if (typeof str !== 'string') return str;
  const only = str.match(/^\s*\{\{((?:(?!\}\})[\s\S])*)\}\}\s*$/);
  if (only) return evaluate(only[1], scope);
  return str.replace(/\{\{([\s\S]*?)\}\}/g, (_, e) => {
    const v = evaluate(e, scope);
    return v === undefined || v === null ? '' : String(v);
  });
}

function renderChildren(children, scope, out) {
  let chain = null; // 上一个 if/elif 是否已命中
  for (const node of children) {
    if (node.text !== undefined) {
      chain = null;
      out.push({ text: interp(node.text, scope) });
      continue;
    }
    const a = node.attrs;
    if (node.tag === 'wxs') continue;
    if ('wx:if' in a) {
      chain = !!interp(a['wx:if'], scope);
      if (!chain) continue;
    } else if ('wx:elif' in a) {
      if (chain === null || chain) continue;
      chain = !!interp(a['wx:elif'], scope);
      if (!chain) continue;
    } else if ('wx:else' in a) {
      if (chain === null || chain) {
        chain = null;
        continue;
      }
      chain = null;
    } else chain = null;
    if ('wx:for' in a) {
      const list = interp(a['wx:for'], scope) || [];
      const itemName = a['wx:for-item'] || 'item';
      const indexName = a['wx:for-index'] || 'index';
      const entries = Array.isArray(list) ? list.map((v, i) => [i, v]) : Object.entries(list);
      for (const [i, v] of entries)
        renderNode(node, Object.assign(Object.create(scope), { [itemName]: v, [indexName]: i }), out);
      continue;
    }
    renderNode(node, scope, out);
  }
}

function renderNode(node, scope, out) {
  const children = [];
  renderChildren(node.children, scope, children);
  if (node.tag === 'block') return out.push(...children);
  const attrs = {};
  for (const [k, v] of Object.entries(node.attrs))
    if (!/^wx:(if|elif|else|for|for-item|for-index|key)$/.test(k)) attrs[k] = interp(v, scope);
  out.push({ tag: node.tag, attrs, children });
}

/** render('pages/order/order.wxml', data) → 根节点（miniprogram 下的相对路径） */
function render(rel, data) {
  const file = path.join(ROOT, rel);
  const tree = parse(fs.readFileSync(file, 'utf8'));
  const scope = Object.assign({}, data);
  (function collect(n) {
    for (const c of n.children || []) {
      if (c.tag === 'wxs' && c.attrs.src && c.attrs.module) {
        const src = c.attrs.src.startsWith('/')
          ? path.join(ROOT, c.attrs.src)
          : path.resolve(path.dirname(file), c.attrs.src);
        scope[c.attrs.module] = loadWxs(src);
      }
      collect(c);
    }
  })(tree);
  const out = [];
  renderChildren(tree.children, scope, out);
  return { tag: '#root', attrs: {}, children: out };
}

/** 节点可见文字（压缩空白） */
// 块级 view 前后按换行处理（读出来是一个空格），行内 text 直接相连
function rawText(node) {
  if (node.text !== undefined) return node.text;
  return (node.children || []).map((c) => (c.tag === 'view' ? ' ' + rawText(c) + ' ' : rawText(c))).join('');
}
function text(node) {
  return node ? rawText(node).replace(/\s+/g, ' ').trim() : '';
}
/** 深度优先查找满足条件的节点 */
function findAll(node, pred, acc = []) {
  if (node && node.tag) {
    if (pred(node)) acc.push(node);
    for (const c of node.children) findAll(c, pred, acc);
  }
  return acc;
}
const find = (node, pred) => findAll(node, pred)[0] || null;
const hasClass = (node, cls) =>
  !!node.attrs && typeof node.attrs.class === 'string' && node.attrs.class.split(/\s+/).includes(cls);
/** 文字包含 str 的最内层节点 */
function byText(node, str) {
  const all = findAll(node, (n) => text(n).includes(str));
  return all.filter((n) => !all.some((o) => o !== n && findAll(n, (x) => x === o).length)).pop() || null;
}

module.exports = { parse, render, text, findAll, find, hasClass, byText, ROOT };
