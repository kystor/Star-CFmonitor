import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { NUM_TICKER_JS } from '../src/num-ticker.js';

function createEnv() {
  const clock = { now: 0 };
  const queue = [];
  const win = { matchMedia: () => ({ matches: false }) };
  const sandbox = {
    window: win,
    document: { hidden: false, addEventListener() {} },
    performance: { now: () => clock.now },
    requestAnimationFrame: (cb) => { queue.push(cb); return queue.length; },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(NUM_TICKER_JS, sandbox, { filename: 'num-ticker.js' });
  return {
    ticker: win.NumTicker,
    setTime(t) { clock.now = t; },
    sync(els) { win.NumTicker.sync({ querySelectorAll: () => els }); },
    frame(ts) {
      clock.now = ts;
      const batch = queue.splice(0);
      for (const cb of batch) cb(ts);
    },
  };
}

function makeText(key, kind, value, extra = {}) {
  const attrs = Object.assign({ 'data-tk': key, 'data-tk-kind': kind, 'data-tk-val': String(value) }, extra);
  const textNode = { nodeType: 3, nodeValue: '' };
  return {
    nodeType: 1,
    isConnected: true,
    style: {},
    firstChild: textNode,
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name); },
    setAttribute(name, v) { attrs[name] = String(v); },
    set textContent(v) { textNode.nodeValue = String(v); },
    get textContent() { return textNode.nodeValue; },
    read() { return textNode.nodeValue; },
    target(v) { attrs['data-tk-val'] = String(v); },
  };
}

function makeBar(key, kind, value) {
  const attrs = { 'data-tk-bar': key, 'data-tk-kind': kind, 'data-tk-val': String(value) };
  return {
    nodeType: 1,
    isConnected: true,
    style: { width: '0%' },
    firstChild: null,
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name); },
    setAttribute(name, v) { attrs[name] = String(v); },
    target(v) { attrs['data-tk-val'] = String(v); },
  };
}

function toMB(text) {
  const m = /^([\d.]+)\s*(B|KB|MB|GB|TB)$/.exec(String(text).trim().split('/')[0]);
  if (!m) throw new Error('bad bytes text: ' + text);
  const units = { B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024, TB: 1048576 };
  return parseFloat(m[1]) * units[m[2]];
}

test('percent smooth converges without overshoot', () => {
  const env = createEnv();
  const el = makeText('c:1:cpu', 'pct', '10', { 'data-tk-dec': '1' });
  env.sync([el]);
  assert.equal(el.read(), '10.0');

  el.target(50);
  env.sync([el]);
  let max = 10;
  for (let t = 16; t <= 8000; t += 16) {
    env.frame(t);
    const v = parseFloat(el.read());
    max = Math.max(max, v);
    assert.ok(v <= 50.0001, `overshoot at ${t}ms: ${v}`);
  }
  assert.equal(el.read(), '50.0');
  assert.ok(max > 49.9);
});

test('integer values are rounded and never show decimals', () => {
  const env = createEnv();
  const el = makeText('g:online', 'int', '5');
  env.sync([el]);
  assert.equal(el.read(), '5');
  el.target(9);
  env.sync([el]);
  for (let t = 16; t <= 1200; t += 16) env.frame(t);
  assert.equal(el.read(), '9');
});

test('monotonic counter advances between samples and never steps back', () => {
  const env = createEnv();
  const el = makeText('c:1:rx', 'bytes', String(1000 * 1048576), { 'data-tk-mode': 'mono' });
  env.sync([el]);
  let prev = toMB(el.read());
  assert.ok(prev > 999);

  const samplesMB = [1100, 1200, 1300, 1400];
  let t = 0;
  for (const mb of samplesMB) {
    t += 4000;
    env.setTime(t);
    el.target(mb * 1048576);
    env.sync([el]);
    for (let f = t; f <= t + 3800; f += 16) {
      env.frame(f);
      const cur = toMB(el.read());
      assert.ok(cur >= prev - 1e-6, `backstep at ${f}ms: ${cur} < ${prev}`);
      prev = cur;
    }
  }
  // 预测最多领先一个采样周期（4s * 100MB/4s = 100MB）。
  assert.ok(prev > 1400, 'counter should keep growing');
  assert.ok(prev < 1550, 'prediction must not run away');
});

test('prediction stops when no new samples arrive (offline freeze)', () => {
  const env = createEnv();
  const el = makeText('c:1:rx', 'bytes', String(1000 * 1048576), { 'data-tk-mode': 'mono' });
  env.sync([el]);
  env.setTime(4000);
  el.target(1100 * 1048576);
  env.sync([el]);

  let at8 = 0;
  let at14 = 0;
  for (let t = 4000; t <= 14000; t += 16) {
    env.frame(t);
    if (t === 8000) at8 = toMB(el.read());
    if (t === 14000) at14 = toMB(el.read());
  }
  assert.ok(at8 > 1100, 'should still advance after the last sample');
  assert.ok(at14 - at8 < 1, 'must freeze instead of growing forever');
});

test('30s sampling still moves the counter between updates', () => {
  const env = createEnv();
  const el = makeText('c:1:rx', 'bytes', String(1000 * 1048576), { 'data-tk-mode': 'mono' });
  env.sync([el]);
  env.setTime(30000);
  el.target(1100 * 1048576);
  env.sync([el]);

  let at5s = 0;
  for (let t = 30000; t <= 35000; t += 16) {
    env.frame(t);
    if (t >= 34984) at5s = toMB(el.read());
  }
  assert.ok(at5s > 1100, 'counter should advance during the 30s window');
  // 预测最多领先一个周期：30s 内涨 100MB，因此 5s 时最多领先约 17MB。
  assert.ok(at5s < 1125, 'prediction must stay within one sampling period');
});

test('counter reset drops quickly instead of sliding for seconds', () => {
  const env = createEnv();
  const el = makeText('c:1:rx', 'bytes', String(1400 * 1048576), { 'data-tk-mode': 'mono' });
  env.sync([el]);
  assert.ok(toMB(el.read()) > 1399);

  el.target(0);
  env.sync([el]);
  for (let t = 16; t <= 400; t += 16) env.frame(t);
  assert.equal(el.read(), '0 B');
});

test('bar and text share one animated value', () => {
  const env = createEnv();
  const text = makeText('c:1:cpu', 'pct', '10', { 'data-tk-dec': '1' });
  const bar = makeBar('c:1:cpu', 'pct', '10');
  env.sync([text, bar]);

  text.target(80);
  bar.target(80);
  env.sync([text, bar]);
  for (let t = 16; t <= 8000; t += 16) env.frame(t);

  assert.equal(text.read(), '80.0');
  assert.equal(bar.style.width, '80%');
});
