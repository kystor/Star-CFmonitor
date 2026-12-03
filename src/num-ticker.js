// 数字过渡引擎（前端共享）：把服务端渲染的目标值平滑地“走”到显示值。
// 用法：元素上加 data-tk（文本）或 data-tk-bar（进度条）+ data-tk-val；
// 可选 data-tk-kind=pct|int|bytes|bps|money、data-tk-dec、data-tk-mode=smooth|mono。
// sync() 只读取目标，不改变数据；每帧只写文本节点/宽度，不碰其它属性。
export const NUM_TICKER_JS = String.raw`
(function () {
  'use strict';
  if (window.NumTicker) return;

  var SIZES = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  var KB = 1024;
  var states = Object.create(null);
  var raf = 0;
  var lastTs = 0;
  var reduced = window.__NUM_ANIM__ === false;
  try { reduced = reduced || !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) {}

  function fmtBytes(n) {
    var b = parseInt(n, 10);
    if (!isFinite(b) || b <= 0) return '0 B';
    var i = Math.floor(Math.log(b) / Math.log(KB));
    if (i < 0) i = 0;
    if (i > SIZES.length - 1) i = SIZES.length - 1;
    return parseFloat((b / Math.pow(KB, i)).toFixed(2)) + ' ' + SIZES[i];
  }

  function clip(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function format(kind, v, dec) {
    if (!isFinite(v)) v = 0;
    switch (kind) {
      case 'pct': return v.toFixed(dec === undefined ? 1 : dec);
      case 'int': return String(Math.round(v));
      case 'bytes': return fmtBytes(v);
      case 'bps': return fmtBytes(v) + '/s';
      case 'money': return v.toFixed(dec === undefined ? 2 : dec);
      default: return String(Math.round(v));
    }
  }

  function tauOf(kind) {
    switch (kind) {
      case 'pct': return 700;
      case 'int': return 450;
      case 'bytes': return 1100;
      case 'bps': return 750;
      case 'money': return 800;
      default: return 800;
    }
  }

  function ensure(key, kind, dec, mode, value, now) {
    var st = states[key];
    if (st) return st;
    st = states[key] = {
      key: key, kind: kind, dec: dec, mode: mode,
      value: value, target: value, prev: value, prevTarget: value,
      prevAt: now, targetAt: now, slope: 0, period: 4000, samples: 0,
      sinks: [], init: true, dead: false, resetting: false, resetFrom: 0, resetAt: 0
    };
    return st;
  }

  function addSink(st, el, isBar) {
    for (var i = 0; i < st.sinks.length; i++) {
      if (st.sinks[i].el === el) { st.sinks[i].bar = isBar; return; }
    }
    st.sinks.push({ el: el, bar: isBar });
  }

  function render(st) {
    var alive = [];
    for (var i = 0; i < st.sinks.length; i++) {
      var s = st.sinks[i];
      if (!s.el || !s.el.isConnected) continue;
      alive.push(s);
      if (s.bar) {
        s.el.style.width = clip(st.value, 0, 100) + '%';
        continue;
      }
      var text = format(st.kind, st.value, st.dec);
      var node = s.el.firstChild;
      if (!node || node.nodeType !== 3) {
        s.el.textContent = text;
      } else if (node.nodeValue !== text) {
        node.nodeValue = text;
      }
    }
    st.sinks = alive;
    st.dead = alive.length === 0;
  }

  function setTarget(st, value, now) {
    if (!isFinite(value)) value = 0;
    if (st.init) {
      st.init = false;
      st.value = value;
      st.target = value;
      st.prev = value;
      st.prevAt = now;
      st.targetAt = now;
      render(st);
      return;
    }
    if (value === st.target) return;
    var dt = now - st.prevAt;
    if (dt > 200) {
      var inst = (value - st.prev) / dt;
      if (inst >= 0) {
        st.slope = st.slope ? (st.slope * 0.55 + inst * 0.45) : inst;
        var p = clip(dt, 1500, 60000);
        st.samples = (st.samples || 0) + 1;
        // 前两次直接用观测值，避免空闲档（30s 上报）开头预测窗口太短。
        st.period = st.samples <= 2 ? p : (st.period * 0.6 + p * 0.4);
      } else {
        st.slope = 0;
      }
    }
    st.prev = value;
    st.prevAt = now;
    st.prevTarget = st.target;
    st.target = value;
    st.targetAt = now;
    if (reduced) {
      st.value = value;
      render(st);
      return;
    }
    start();
  }

  // 返回 true 表示还在动，需要继续跑下一帧。
  function step(st, now, dt) {
    var value = st.value;
    var target = st.target;
    var moving = false;

    if (st.mode === 'mono') {
      var prevTarget = st.prevTarget;
      var isDrop = target < prevTarget - Math.max(1, Math.abs(prevTarget) * 1e-6);
      var isReset = isDrop && target < prevTarget * 0.5;

      if (isReset && !st.resetting) {
        // 累计量归零（跨月/重启/节点移除）：记下起点，快速回落。
        st.resetting = true;
        st.resetFrom = value;
        st.resetAt = now;
      }

      if (st.resetting) {
        var p = Math.min(1, (now - st.resetAt) / 320);
        value = st.resetFrom + (target - st.resetFrom) * p;
        if (p >= 1) { value = target; st.resetting = false; st.prevTarget = target; }
        else moving = true;
      } else if (isDrop) {
        // 真实下降（不是预测超前）：平滑回落，避免显示值永远高于真实值。
        value += (target - value) * (1 - Math.exp(-dt / 1200));
        if (Math.abs(target - value) < Math.max(1, target * 1e-6)) { value = target; st.prevTarget = target; }
        else moving = true;
      } else {
        var horizon = Math.min(Math.max(0, now - st.targetAt), st.period || 4000);
        var predicted = target + (st.slope > 0 ? st.slope * horizon : 0);
        if (predicted > value + 0.01) {
          var adv = Math.max(st.slope * dt, (predicted - value) * Math.min(1, dt / 260));
          value = Math.min(predicted, value + Math.max(0, adv));
          moving = true;
        } else if (target > value) {
          value += (target - value) * (1 - Math.exp(-dt / 240));
          moving = true;
          if (Math.abs(target - value) < 0.5) value = target;
        } else {
          // 预测领先真实值：停住等真实值追上，绝不回退。
          moving = (now - st.targetAt) < (st.period || 4000) && st.slope > 0;
        }
      }
    } else {
      var tau = tauOf(st.kind);
      value += (target - value) * (1 - Math.exp(-dt / tau));
      // 显示精度已经一致时直接落位，避免长时间“差一点点”。
      if (format(st.kind, value, st.dec) === format(st.kind, target, st.dec)) value = target;
      else moving = true;
    }

    st.value = value;
    render(st);
    return moving && !st.dead;
  }

  function tick(ts) {
    raf = 0;
    var dt = lastTs ? Math.min(150, ts - lastTs) : 16;
    lastTs = ts;
    var active = false;
    for (var key in states) {
      var st = states[key];
      if (st.dead) { delete states[key]; continue; }
      if (step(st, ts, dt)) active = true;
    }
    if (active) raf = requestAnimationFrame(tick);
    else lastTs = 0;
  }

  function start() {
    if (reduced || raf) return;
    raf = requestAnimationFrame(tick);
  }

  function sync(root) {
    var scope = (root && root.querySelectorAll) ? root : document;
    var nodes = scope.querySelectorAll('[data-tk],[data-tk-bar]');
    var now = performance.now();
    var seen = Object.create(null);
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var isBar = el.hasAttribute('data-tk-bar');
      var key = isBar ? el.getAttribute('data-tk-bar') : el.getAttribute('data-tk');
      if (!key) continue;
      var kind = el.getAttribute('data-tk-kind') || 'int';
      var decAttr = el.getAttribute('data-tk-dec');
      var dec = (decAttr === null || decAttr === '') ? undefined : parseFloat(decAttr);
      if (dec !== undefined && !isFinite(dec)) dec = undefined;
      var mode = el.getAttribute('data-tk-mode') === 'mono' ? 'mono' : 'smooth';
      var val = parseFloat(el.getAttribute('data-tk-val'));
      if (!isFinite(val)) val = 0;
      var st = ensure(key, kind, dec, mode, val, now);
      if (!seen[key]) {
        seen[key] = true;
        st.kind = kind;
        st.dec = dec;
        st.mode = mode;
        if (st.init) {
          st.value = val; st.target = val; st.prev = val;
          st.prevAt = now; st.targetAt = now; st.init = false;
        } else {
          setTarget(st, val, now);
        }
      }
      addSink(st, el, isBar);
      if (st.sinks.length) render(st);
    }
    start();
  }

  function set(key, value) {
    var el = document.querySelector('[data-tk="' + key + '"], [data-tk-bar="' + key + '"]');
    if (el) el.setAttribute('data-tk-val', String(value));
    sync(document);
  }

  window.NumTicker = { sync: sync, set: set };

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) { lastTs = 0; start(); }
  });
})();
`;
