// 动态频率策略：与 K-UI realtime/src/index.js:5-23 保持同一组常量与边界。
export const FREQ_DEFAULTS = { admin: 5, public: 10, idle: 30 };
export const FREQ_LIMITS = {
  admin: [5, 60],
  public: [10, 120],
  idle: [30, 600],
};

export function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizePolicy(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const admin = Number(raw.admin);
  const pub = Number(raw.public);
  const idle = Number(raw.idle);
  const ok =
    Number.isInteger(admin) && Number.isInteger(pub) && Number.isInteger(idle) &&
    admin >= FREQ_LIMITS.admin[0] && admin <= FREQ_LIMITS.admin[1] &&
    pub >= FREQ_LIMITS.public[0] && pub <= FREQ_LIMITS.public[1] &&
    idle >= FREQ_LIMITS.idle[0] && idle <= FREQ_LIMITS.idle[1] &&
    pub >= admin && idle >= pub;
  return ok ? { admin, public: pub, idle } : null;
}

export function policyFromSettings(sys) {
  return normalizePolicy({
    admin: sys.report_interval || FREQ_DEFAULTS.admin,
    public: sys.report_interval_public || FREQ_DEFAULTS.public,
    idle: sys.report_interval_idle || FREQ_DEFAULTS.idle,
  }) || { ...FREQ_DEFAULTS };
}

export function pickTier(counts, policy) {
  if (counts.admin > 0) return { tier: 'admin', seconds: policy.admin };
  if (counts.public > 0) return { tier: 'public', seconds: policy.public };
  return { tier: 'idle', seconds: policy.idle };
}

export function intervalForUpdate(sys) {
  if (String(sys.frequency_mode || 'fixed') !== 'dynamic') {
    return {
      interval: clampInt(sys.report_interval, 1, 600, FREQ_DEFAULTS.admin),
      tier: 'fixed',
    };
  }
  let state = {};
  try { state = JSON.parse(sys.presence_state || '{}'); } catch {}
  if (Number(state.until || 0) > Date.now()) {
    return {
      interval: clampInt(state.interval, 5, 120, FREQ_DEFAULTS.public),
      tier: String(state.tier || 'public'),
    };
  }
  return {
    interval: clampInt(sys.report_interval_idle, 30, 600, FREQ_DEFAULTS.idle),
    tier: 'idle',
  };
}

// 空闲档下不能继续用 30s 的离线阈值，否则每个节点都会被误判。
export function effectiveOfflineMs(sys) {
  const base = clampInt(sys.offline_threshold, 5, 86400, 30) * 1000;
  if (String(sys.frequency_mode || 'fixed') !== 'dynamic') return base;
  const idle = clampInt(sys.report_interval_idle, 30, 600, FREQ_DEFAULTS.idle) * 1000;
  return Math.max(base, idle * 2 + 10_000);
}

export function effectiveAlertMs(sys) {
  const base = clampInt(sys.alert_threshold, 10, 86400, 120) * 1000;
  return Math.max(base, effectiveOfflineMs(sys) + 30_000);
}
