import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FREQ_DEFAULTS,
  normalizePolicy,
  pickTier,
  intervalForUpdate,
  effectiveOfflineMs,
  effectiveAlertMs,
} from '../src/frequency.js';

test('defaults match K-UI', () => {
  assert.deepEqual(FREQ_DEFAULTS, { admin: 5, public: 10, idle: 30 });
  assert.deepEqual(normalizePolicy({ admin: 5, public: 10, idle: 30 }), { admin: 5, public: 10, idle: 30 });
});

test('policy bounds and ordering', () => {
  assert.equal(normalizePolicy({ admin: 4, public: 10, idle: 30 }), null);
  assert.equal(normalizePolicy({ admin: 5, public: 9, idle: 30 }), null);
  assert.equal(normalizePolicy({ admin: 5, public: 10, idle: 29 }), null);
  assert.equal(normalizePolicy({ admin: 10, public: 9, idle: 30 }), null);
  assert.equal(normalizePolicy({ admin: 10, public: 10, idle: 9 }), null);
  assert.deepEqual(normalizePolicy({ admin: '5', public: '10', idle: '30' }), { admin: 5, public: 10, idle: 30 });
});

test('tier selection', () => {
  const p = { admin: 5, public: 10, idle: 30 };
  assert.equal(pickTier({ admin: 1, public: 1 }, p).tier, 'admin');
  assert.equal(pickTier({ admin: 0, public: 1 }, p).tier, 'public');
  assert.equal(pickTier({ admin: 0, public: 0 }, p).tier, 'idle');
});

test('fixed mode preserves the old interval', () => {
  const out = intervalForUpdate({ frequency_mode: 'fixed', report_interval: '7' });
  assert.deepEqual(out, { interval: 7, tier: 'fixed' });
});

test('dynamic mode follows presence lease', () => {
  const now = Date.now();
  const active = intervalForUpdate({
    frequency_mode: 'dynamic',
    report_interval: '5',
    report_interval_idle: '30',
    presence_state: JSON.stringify({ tier: 'admin', interval: 5, until: now + 60_000 }),
  });
  assert.equal(active.interval, 5);
  assert.equal(active.tier, 'admin');

  const expired = intervalForUpdate({
    frequency_mode: 'dynamic',
    report_interval_idle: '30',
    presence_state: JSON.stringify({ tier: 'admin', interval: 5, until: now - 1 }),
  });
  assert.equal(expired.interval, 30);
  assert.equal(expired.tier, 'idle');
});

test('offline threshold cannot collide with idle interval', () => {
  assert.equal(effectiveOfflineMs({ frequency_mode: 'fixed', offline_threshold: '30' }), 30_000);
  assert.equal(
    effectiveOfflineMs({ frequency_mode: 'dynamic', offline_threshold: '30', report_interval_idle: '30' }),
    70_000,
  );
  assert.equal(
    effectiveOfflineMs({ frequency_mode: 'dynamic', offline_threshold: '300', report_interval_idle: '30' }),
    300_000,
  );
  assert.equal(
    effectiveAlertMs({ frequency_mode: 'dynamic', alert_threshold: '120', report_interval_idle: '30' }),
    120_000,
  );
});
