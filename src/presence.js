import { DurableObject } from 'cloudflare:workers';
import { FREQ_DEFAULTS, normalizePolicy, pickTier } from './frequency.js';

const VIEWER_LEASE_MS = 90_000;
const MAX_ADMIN_SOCKETS = 5;
const MAX_PUBLIC_SOCKETS = 5;
const MAX_PUBLIC_PER_IP = 1;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

export class PresenceHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.policy = { ...FREQ_DEFAULTS };
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get('policy');
      const fromStorage = normalizePolicy(saved);
      if (fromStorage) {
        this.policy = fromStorage;
        return;
      }
      try {
        const { results } = await env.DB.prepare(
          "SELECT key, value FROM settings WHERE key IN ('report_interval','report_interval_public','report_interval_idle')"
        ).all();
        const map = {};
        for (const row of results || []) map[row.key] = row.value;
        const fromDb = normalizePolicy({
          admin: map.report_interval,
          public: map.report_interval_public,
          idle: map.report_interval_idle,
        });
        if (fromDb) {
          this.policy = fromDb;
          await ctx.storage.put('policy', fromDb);
        }
      } catch {}
    });
    // 故意不使用 setWebSocketAutoResponse：auto-response 不会执行 JS，
    // 会跳过 lastSeen 刷新，导致活跃观众被误判为过期。
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/ws' || url.pathname === '/api/presence/ws') return this.accept(request);
    if (url.pathname === '/status') return this.status();
    if (url.pathname === '/policy' && request.method === 'POST') return this.setPolicy(request);
    return json({ error: 'not found' }, 404);
  }

  async setPolicy(request) {
    let body = {};
    try { body = await request.json(); } catch {}
    const policy = normalizePolicy(body);
    if (!policy) return json({ error: 'invalid policy' }, 400);
    this.policy = policy;
    await this.ctx.storage.put('policy', policy);
    await this.publish(true);
    return json({ ok: true, policy });
  }

  countViewers() {
    const counts = { admin: 0, public: 0 };
    const now = Date.now();
    for (const role of ['admin', 'public']) {
      for (const ws of this.ctx.getWebSockets(role)) {
        if (ws.readyState !== undefined && ws.readyState !== 1) continue;
        const a = ws.deserializeAttachment() || {};
        if (a.visible !== false && now - Number(a.lastSeen || 0) < VIEWER_LEASE_MS) {
          counts[role] += 1;
        }
      }
    }
    return counts;
  }

  async accept(request) {
    const role = request.headers.get('X-Role');
    if (role !== 'admin' && role !== 'public') return json({ error: 'bad role' }, 400);
    if (!request.headers.get('Upgrade') || request.headers.get('Upgrade').toLowerCase() !== 'websocket') {
      return json({ error: 'require websocket' }, 400);
    }

    const clientIp = request.headers.get('X-Client-IP') || request.headers.get('CF-Connecting-IP') || 'unknown';
    const sockets = this.ctx.getWebSockets(role);
    if (role === 'admin' && sockets.length >= MAX_ADMIN_SOCKETS) {
      return json({ error: 'too many dashboard connections' }, 429);
    }
    if (role === 'public') {
      const sameIp = sockets.filter((ws) => (ws.deserializeAttachment() || {}).clientIp === clientIp).length;
      if (sockets.length >= MAX_PUBLIC_SOCKETS || sameIp >= MAX_PUBLIC_PER_IP) {
        return json({ error: 'too many public connections' }, 429);
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({
      role,
      clientIp,
      lastSeen: Date.now(),
      visible: true,
      connectedAt: Date.now(),
    });
    this.ctx.acceptWebSocket(server, [role]);
    await this.publish();
    await this.ctx.storage.setAlarm(Date.now() + 10_000);
    server.send(JSON.stringify({
      type: 'hello',
      policy: this.policy,
      tier: (await this.ctx.storage.get('state') || {}).tier || 'idle',
    }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async status() {
    const state = (await this.ctx.storage.get('state')) || {};
    return json({
      counts: this.countViewers(),
      policy: this.policy,
      state,
    });
  }

  async webSocketMessage(ws, message) {
    const a = ws.deserializeAttachment() || {};
    a.lastSeen = Date.now();
    if (message === 'ping') {
      ws.serializeAttachment(a);
      try { ws.send('pong'); } catch {}
      return;
    }
    try {
      const parsed = JSON.parse(message);
      if (parsed && parsed.type === 'view') a.visible = parsed.visible !== false;
    } catch {}
    ws.serializeAttachment(a);
    await this.publish();
  }

  async webSocketClose(ws, code, reason) {
    try {
      if (typeof code === 'number' && code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
        ws.close(code, reason || '');
      }
    } catch {}
    await this.publish();
  }

  async webSocketError(ws) {
    await this.publish();
  }

  async publish(force = false) {
    const counts = this.countViewers();
    const { tier, seconds } = pickTier(counts, this.policy);
    const now = Date.now();
    const active = counts.admin + counts.public > 0;
    const prev = (await this.ctx.storage.get('state')) || {};
    const until = active ? now + 120_000 : 0;
    if (!force && prev.tier === tier && Number(prev.until || 0) - now > 60_000) return;

    const state = { tier, interval: seconds, until, updated: now };
    await this.ctx.storage.put('state', state);
    try {
      await this.env.DB.prepare(
        "INSERT INTO settings (key, value) VALUES ('presence_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).bind(JSON.stringify(state)).run();
    } catch (e) {
      console.error('presence_state write failed', e && e.message);
    }
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(JSON.stringify({ type: 'state', ...state, counts })); } catch {}
    }
  }

  async alarm() {
    await this.publish();
    const hasViewers = this.ctx.getWebSockets().length > 0;
    await this.ctx.storage.setAlarm(Date.now() + (hasViewers ? 10_000 : 300_000));
  }
}
