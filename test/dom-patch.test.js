import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { DOM_PATCH_JS } from '../src/dom-patch.js';

class FakeStyle {
  constructor() { this._p = new Map(); }
  get length() { return this._p.size; }
  get(i) { return Array.from(this._p.keys())[i]; }
  getPropertyValue(name) { return this._p.has(name) ? this._p.get(name) : ''; }
  setProperty(name, value) { this._p.set(name, String(value)); this._reindex(); }
  removeProperty(name) { this._p.delete(name); this._reindex(); }
  _reindex() {
    for (const key of Object.keys(this)) {
      if (/^\d+$/.test(key)) delete this[key];
    }
    let i = 0;
    for (const key of this._p.keys()) this[i++] = key;
  }
}

class FakeNode {
  constructor(nodeType, nodeName) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.childNodes = [];
    this.parentNode = null;
    this.nextSibling = null;
    this.isConnected = true;
  }
}

class FakeText extends FakeNode {
  constructor(value) {
    super(3, '#text');
    this.nodeValue = value;
  }
}

class FakeElement extends FakeNode {
  constructor(name) {
    super(1, name);
    this.attributes = [];
    this.style = new FakeStyle();
    this._attrs = new Map();
  }
  getAttribute(name) { return this._attrs.has(name) ? this._attrs.get(name) : null; }
  hasAttribute(name) { return this._attrs.has(name); }
  setAttribute(name, value) {
    const v = String(value);
    this._attrs.set(name, v);
    const found = this.attributes.find((a) => a.name === name);
    if (found) found.value = v;
    else this.attributes.push({ name, value: v });
    if (name === 'style') this._parseStyle(v);
  }
  removeAttribute(name) {
    this._attrs.delete(name);
    this.attributes = this.attributes.filter((a) => a.name !== name);
    if (name === 'style') this.style = new FakeStyle();
  }
  _parseStyle(value) {
    this.style = new FakeStyle();
    for (const part of String(value).split(';')) {
      const idx = part.indexOf(':');
      if (idx <= 0) continue;
      this.style.setProperty(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
  }
  appendChild(node) { return this.insertBefore(node, null); }
  insertBefore(node, ref) {
    if (node.parentNode) node.parentNode.removeChild(node);
    const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    if (at < 0) throw new Error('ref not a child');
    this.childNodes.splice(at, 0, node);
    this._relink();
    return node;
  }
  removeChild(node) {
    const at = this.childNodes.indexOf(node);
    if (at < 0) return node;
    this.childNodes.splice(at, 1);
    node.parentNode = null;
    node.nextSibling = null;
    this._relink();
    return node;
  }
  replaceChild(node, old) {
    const at = this.childNodes.indexOf(old);
    if (at < 0) throw new Error('old not a child');
    this.childNodes[at] = node;
    node.parentNode = this;
    old.parentNode = null;
    this._relink();
    return old;
  }
  _relink() {
    for (let i = 0; i < this.childNodes.length; i++) {
      const node = this.childNodes[i];
      node.parentNode = this;
      node.nextSibling = this.childNodes[i + 1] || null;
    }
  }
}

function el(name, attrs = {}, children = []) {
  const node = new FakeElement(name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  for (const child of children) node.appendChild(child);
  return node;
}
function text(value) { return new FakeText(value); }

function bootPatch() {
  const sandbox = { window: {}, document: { getElementById: () => null }, console };
  vm.createContext(sandbox);
  vm.runInContext(DOM_PATCH_JS, sandbox, { filename: 'dom-patch.js' });
  return sandbox.window.DomPatch;
}

function card(id, cpu, extra = {}) {
  return el('a', { class: 'vps-card', 'data-id': String(id), href: '/?id=' + id }, [
    el('div', { class: 'card-left' }, [
      el('div', { class: 'card-title' }, [
        el('span', { class: 'card-title-text' }, [text(extra.name || 'node-' + id)]),
      ]),
      el('div', { class: 'card-meta' }, [
        text('更新: '),
        el('span', { 'data-ago': String(extra.ago || 1000) }, [text(extra.agoText || '3s前')]),
      ]),
    ]),
    el('div', { class: 'card-right' }, [
      el('div', { class: 'stat-header' }, [
        el('span', {}, [text('CPU')]),
        el('span', {}, [
          el('span', {
            'data-tk': 'c:' + id + ':cpu',
            'data-tk-kind': 'pct',
            'data-tk-dec': '1',
            'data-tk-val': String(cpu),
          }, [text(String(cpu))]),
          text('%'),
        ]),
      ]),
      el('div', { class: 'stat-bar-full' }, [
        el('div', {
          'data-tk-bar': 'c:' + id + ':cpu',
          'data-tk-kind': 'pct',
          'data-tk-val': String(cpu),
          style: extra.barStyle || ('width:' + cpu + '%; background:#3b82f6;'),
        }),
      ]),
    ]),
  ]);
}

function grid(children) {
  return el('div', { class: 'grid-container' }, children);
}

// 便捷路径
function bar(cardNode) { return cardNode.childNodes[1].childNodes[1].childNodes[0]; }
function cpuSpan(cardNode) { return cardNode.childNodes[1].childNodes[0].childNodes[1].childNodes[0]; }
function title(cardNode) { return cardNode.childNodes[0].childNodes[0].childNodes[0]; }
function ago(cardNode) { return cardNode.childNodes[0].childNodes[1].childNodes[1]; }

test('identical structure keeps nodes, updates targets, respects ticker ownership', () => {
  const patch = bootPatch();
  const oldRoot = el('div', {}, [grid([card(1, 10), card(2, 20)])]);
  const newRoot = el('div', {}, [grid([card(1, 55, { barStyle: 'width:55%; background:#ef4444;' }), card(2, 20)])]);

  const card1 = oldRoot.childNodes[0].childNodes[0];
  const oldBar = bar(card1);
  oldBar.style.setProperty('width', '10%');

  patch.patchChildren(oldRoot, newRoot);

  assert.equal(oldRoot.childNodes[0].childNodes.length, 2);
  assert.equal(oldRoot.childNodes[0].childNodes[0], card1, 'card must be reused');
  assert.equal(cpuSpan(card1).getAttribute('data-tk-val'), '55');
  assert.equal(cpuSpan(card1).childNodes[0].nodeValue, '10', 'ticker text must survive');
  assert.equal(oldBar.getAttribute('data-tk-val'), '55');
  assert.equal(oldBar.style.getPropertyValue('width'), '10%', 'animated width must survive');
  assert.equal(oldBar.style.getPropertyValue('background'), '#ef4444', 'non-width style must update');
});

test('adds, removes and reorders keyed cards without rebuilding the rest', () => {
  const patch = bootPatch();
  const oldRoot = el('div', {}, [grid([card(1, 10), card(2, 20)])]);
  const newRoot = el('div', {}, [grid([card(2, 21), card(3, 30)])]);

  const oldCard1 = oldRoot.childNodes[0].childNodes[0];
  const oldCard2 = oldRoot.childNodes[0].childNodes[1];

  patch.patchChildren(oldRoot, newRoot);

  const kids = oldRoot.childNodes[0].childNodes;
  assert.equal(kids.length, 2);
  assert.equal(kids[0], oldCard2, 'card 2 must be reused and moved to front');
  assert.equal(kids[0].getAttribute('data-id'), '2');
  assert.equal(kids[1].getAttribute('data-id'), '3');
  assert.equal(oldCard1.parentNode, null, 'removed card must be detached');
});

test('plain text and attributes are patched when not ticker-owned', () => {
  const patch = bootPatch();
  const oldCard = card(1, 10, { name: 'old-name' });
  const newCard = card(1, 10, { name: 'new-name', ago: 2000, agoText: '9s前' });
  const oldRoot = el('div', {}, [grid([oldCard])]);
  const newRoot = el('div', {}, [grid([newCard])]);

  oldCard.childNodes[0].childNodes[0].setAttribute('title', 'legacy');

  patch.patchChildren(oldRoot, newRoot);

  assert.equal(title(oldCard).childNodes[0].nodeValue, 'new-name');
  assert.equal(oldCard.childNodes[0].childNodes[0].getAttribute('title'), null, 'stale attrs removed');
  assert.equal(ago(oldCard).getAttribute('data-ago'), '2000');
  assert.equal(ago(oldCard).childNodes[0].nodeValue, '3s前', 'ago text is owned by the local clock');
});

test('repeated patches are idempotent and do not duplicate nodes', () => {
  const patch = bootPatch();
  const oldRoot = el('div', {}, [grid([card(1, 10), card(2, 20)])]);
  for (let i = 0; i < 3; i++) {
    const newRoot = el('div', {}, [grid([card(1, 10 + i), card(2, 20)])]);
    patch.patchChildren(oldRoot, newRoot);
  }
  const kids = oldRoot.childNodes[0].childNodes;
  assert.equal(kids.length, 2);
  assert.equal(kids[0].childNodes.length, 2);
  assert.equal(cpuSpan(kids[0]).getAttribute('data-tk-val'), '12');
});

test('reorders reused keyed nodes without recreating them', () => {
  const patch = bootPatch();
  const oldRoot = el('div', {}, [grid([card(1, 10), card(2, 20)])]);
  const newRoot = el('div', {}, [grid([card(2, 20), card(1, 10)])]);
  const card1 = oldRoot.childNodes[0].childNodes[0];
  const card2 = oldRoot.childNodes[0].childNodes[1];

  patch.patchChildren(oldRoot, newRoot);

  const kids = oldRoot.childNodes[0].childNodes;
  assert.equal(kids.length, 2);
  assert.equal(kids[0], card2);
  assert.equal(kids[1], card1);
});

test('different tag at the same position is replaced', () => {
  const patch = bootPatch();
  const oldRoot = el('div', {}, [el('p', {}, [text('暂无公开服务器')])]);
  const newRoot = el('div', {}, [grid([card(1, 10)])]);
  patch.patchChildren(oldRoot, newRoot);
  assert.equal(oldRoot.childNodes.length, 1);
  assert.equal(oldRoot.childNodes[0].nodeName, 'div');
  assert.equal(oldRoot.childNodes[0].getAttribute('class'), 'grid-container');
});
