// 大盘局部更新：按 data-id 复用节点，只改变化的部分，避免整块 innerHTML 重建打断动画。
// 约定：带 data-tk / data-tk-bar / data-ago 的节点内容由前端各自维护，这里只同步属性。
export const DOM_PATCH_JS = String.raw`
(function () {
  'use strict';
  if (window.DomPatch) return;

  function keyOf(node) {
    if (!node || node.nodeType !== 1) return '';
    return node.getAttribute('data-id') || node.getAttribute('data-code') || '';
  }

  function sameKind(a, b) {
    if (!a || !b) return false;
    if (a.nodeType !== b.nodeType) return false;
    return a.nodeType !== 1 || a.nodeName === b.nodeName;
  }

  function syncStyle(a, b, skipWidth) {
    var bs = b.style;
    var keep = {};
    for (var i = 0; i < bs.length; i++) {
      var p = bs[i];
      if (skipWidth && p === 'width') continue;
      keep[p] = true;
      var v = bs.getPropertyValue(p);
      if (a.style.getPropertyValue(p) !== v) a.style.setProperty(p, v);
    }
    var drop = [];
    for (var j = 0; j < a.style.length; j++) {
      var q = a.style[j];
      if (skipWidth && q === 'width') continue;
      if (!keep[q]) drop.push(q);
    }
    for (var k = 0; k < drop.length; k++) a.style.removeProperty(drop[k]);
  }

  function syncAttributes(a, b) {
    if (a.nodeType !== 1) return;
    var isBar = a.hasAttribute('data-tk-bar');
    var next = {};
    for (var i = 0; i < b.attributes.length; i++) {
      var name = b.attributes[i].name;
      next[name] = b.attributes[i].value;
      if (name === 'style') { syncStyle(a, b, isBar); continue; }
      if (a.getAttribute(name) !== next[name]) a.setAttribute(name, next[name]);
    }
    var drop = [];
    for (var j = 0; j < a.attributes.length; j++) {
      var n = a.attributes[j].name;
      if (!(n in next)) drop.push(n);
    }
    for (var k = 0; k < drop.length; k++) a.removeAttribute(drop[k]);
  }

  function patchNode(a, b) {
    if (!sameKind(a, b)) {
      if (a.parentNode) a.parentNode.replaceChild(b, a);
      return b;
    }
    if (a.nodeType === 3) {
      if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
      return a;
    }
    if (a.nodeType !== 1) return a;
    var owned = a.hasAttribute('data-tk') || a.hasAttribute('data-tk-bar') || a.hasAttribute('data-ago');
    syncAttributes(a, b);
    if (!owned) patchChildren(a, b);
    return a;
  }

  function patchChildren(a, b) {
    var aKids = Array.prototype.slice.call(a.childNodes);
    var bKids = Array.prototype.slice.call(b.childNodes);
    var byKey = new Map();
    aKids.forEach(function (k) {
      var key = keyOf(k);
      if (key && !byKey.has(key)) byKey.set(key, k);
    });
    var consumed = new Set();
    var result = [];
    var pos = 0;
    bKids.forEach(function (bk) {
      var key = keyOf(bk);
      var match = null;
      if (key && byKey.has(key) && !consumed.has(byKey.get(key))) match = byKey.get(key);
      if (!match) {
        while (pos < aKids.length && (consumed.has(aKids[pos]) || keyOf(aKids[pos]))) pos++;
        if (pos < aKids.length && sameKind(aKids[pos], bk)) match = aKids[pos];
        pos++;
      }
      if (match) {
        consumed.add(match);
        result.push(patchNode(match, bk));
      } else {
        result.push(bk);
      }
    });
    aKids.forEach(function (k) {
      if (!consumed.has(k) && k.parentNode === a) a.removeChild(k);
    });
    var next = null;
    for (var i = result.length - 1; i >= 0; i--) {
      var node = result[i];
      if (node.parentNode !== a || node.nextSibling !== next) a.insertBefore(node, next);
      next = node;
    }
  }

  function patchContainer(id, next) {
    var cur = document.getElementById(id);
    if (!cur || !next) return;
    patchChildren(cur, next);
  }

  window.DomPatch = {
    patchNode: patchNode,
    patchChildren: patchChildren,
    patchContainer: patchContainer
  };
})();
`;
