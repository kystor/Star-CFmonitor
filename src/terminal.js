import { DurableObject } from 'cloudflare:workers';

const SESSION_RETENTION_MS = 5 * 60_000;
const MAX_SESSION_MS = 12 * 60 * 60_000;
const IDLE_MS = 30 * 60_000;
const RING_BYTES = 256 * 1024;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function toB64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function fromB64(value) {
  const bin = atob(String(value || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class AgentHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    // session_id -> resolve(term.opened 回执)，用于把“会话真的开出来了”告诉 Worker。
    this.pending = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/ws' || url.pathname === '/api/term/agent') return this.accept(request);
    if (url.pathname === '/open') return this.open(request);
    if (url.pathname === '/status') return this.status();
    return json({ error: 'not found' }, 404);
  }

  async accept(request) {
    const nodeId = request.headers.get('X-Node-Id') || '';
    if (!nodeId) return json({ error: 'missing node' }, 400);

    // 每节点只保留最新的一条控制连接，旧连接在重连后关闭。
    for (const ws of this.ctx.getWebSockets('agent')) {
      try { ws.close(1000, 'replaced'); } catch {}
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ nodeId, version: '', connectedAt: Date.now(), lastSeen: Date.now() });
    this.ctx.acceptWebSocket(server, ['agent']);
    server.send(JSON.stringify({ type: 'hello', server_time: Date.now(), features: ['term.v1'] }));
    return new Response(null, { status: 101, webSocket: client });
  }

  agentSocket() {
    return this.ctx.getWebSockets('agent').find((ws) => ws.readyState === undefined || ws.readyState === 1) || null;
  }

  async open(request) {
    let body = {};
    try { body = await request.json(); } catch {}
    if (!body.session_id) return json({ error: 'missing session' }, 400);
    const ws = this.agentSocket();
    if (!ws) return json({ online: false, opened: false, error: 'agent_offline' }, 409);
    const sessionId = String(body.session_id);
    const ack = await this.requestOpen(ws, sessionId, {
      cols: Number(body.cols) || 80,
      rows: Number(body.rows) || 24,
    });
    if (!ack.ok) {
      return json({ online: true, opened: false, error: ack.reason || 'agent_error' }, 409);
    }
    return json({ online: true, opened: true, acked: !ack.unacked });
  }

  requestOpen(ws, sessionId, size) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.pending.delete(sessionId);
        resolve(result);
      };
      // 旧版 Agent 不会回 term.opened：超时后按“兼容模式”继续，等浏览器侧 ready 超时兜底。
      timer = setTimeout(() => finish({ ok: true, unacked: true }), 1500);
      this.pending.set(sessionId, (msg) => finish({
        ok: !!(msg && msg.ok),
        reason: String((msg && msg.reason) || 'agent_error'),
      }));
      try {
        ws.send(JSON.stringify({
          type: 'term.open',
          session_id: sessionId,
          cols: size.cols,
          rows: size.rows,
        }));
      } catch (e) {
        finish({ ok: false, reason: 'agent_send_failed' });
      }
    });
  }

  async status() {
    const ws = this.agentSocket();
    const a = ws ? (ws.deserializeAttachment() || {}) : {};
    return json({ online: !!ws, node_id: a.nodeId || '', version: a.version || '', connected_at: a.connectedAt || 0 });
  }

  async webSocketMessage(ws, message) {
    if (message === 'ping') {
      const a = ws.deserializeAttachment() || {};
      a.lastSeen = Date.now();
      ws.serializeAttachment(a);
      try { ws.send('pong'); } catch {}
      return;
    }
    let data = null;
    try { data = JSON.parse(message); } catch {}
    if (!data) return;
    if (data.type === 'ready') {
      const a = ws.deserializeAttachment() || {};
      a.version = String(data.version || '').slice(0, 40);
      a.nodeId = String(data.node_id || a.nodeId || '');
      a.lastSeen = Date.now();
      ws.serializeAttachment(a);
      if (a.nodeId) {
        try {
          await this.env.DB.prepare('UPDATE servers SET term_version = ? WHERE id = ?')
            .bind(a.version, a.nodeId).run();
        } catch {}
      }
      return;
    }
    if (data.type === 'term.opened') {
      const sid = String(data.session_id || '');
      const cb = sid ? this.pending.get(sid) : null;
      if (cb) cb(data);
      return;
    }
    if (data.type === 'term.exited') {
      const a = ws.deserializeAttachment() || {};
      a.lastSeen = Date.now();
      ws.serializeAttachment(a);
    }
  }

  async webSocketClose(ws) {
    // 连接关闭后没有需要保留的状态；会话由 TerminalRoom 负责收尾。
  }
}

export class TerminalRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.meta = null;
    this.ring = [];
    this.seq = 0;
    this.lastAck = 0;
    this.lastActivity = Date.now();
    this.closed = false;
    ctx.blockConcurrencyWhile(async () => {
      this.meta = (await ctx.storage.get('meta')) || null;
      this.seq = Number(await ctx.storage.get('seq')) || 0;
      this.lastAck = Number(await ctx.storage.get('lastAck')) || 0;
      const saved = await ctx.storage.get('ring');
      if (Array.isArray(saved)) {
        this.ring = saved
          .map((x) => ({ seq: Number(x.seq) || 0, data: fromB64(x.data) }))
          .filter((x) => x.seq > 0 && x.data.length);
      }
    });
  }

  browserSocket() {
    return this.ctx.getWebSockets('browser').find((ws) => ws.readyState === undefined || ws.readyState === 1) || null;
  }
  agentSocket() {
    return this.ctx.getWebSockets('agent').find((ws) => ws.readyState === undefined || ws.readyState === 1) || null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/init' && request.method === 'POST') return this.init(request);
    if (url.pathname === '/browser' || url.pathname === '/api/term/ws') return this.acceptBrowser(request);
    if (url.pathname === '/agent' || url.pathname === '/api/term/stream') return this.acceptAgent(request);
    if (url.pathname === '/state') return this.state();
    if (url.pathname === '/terminate' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch {}
      await this.terminate(body.reason || 'worker');
      return json({ ok: true });
    }
    return json({ error: 'not found' }, 404);
  }

  async init(request) {
    let body = {};
    try { body = await request.json(); } catch {}
    if (!body.session || !body.node) return json({ error: 'bad session' }, 400);
    if (this.meta) return json({ ok: true, existing: true });
    this.meta = {
      session: String(body.session),
      node: String(body.node),
      name: String(body.name || ''),
      createdAt: Date.now(),
      cols: Number(body.cols) || 80,
      rows: Number(body.rows) || 24,
      bytesIn: 0,
      bytesOut: 0,
      actor: String(body.actor || 'admin'),
      ip: String(body.ip || ''),
      ua: String(body.ua || ''),
      used: [],
      absentSince: Date.now(),
      agentAbsentSince: 0,
    };
    await this.ctx.storage.put('meta', this.meta);
    // Worker 侧在创建会话时已经写入审计行（含并发配额校验），这里默认不重复写。
    if (body.audit !== false) {
      try {
        await this.env.DB.prepare(
          `INSERT INTO terminal_audit (id, node_id, actor, ip, ua, started_at, bytes_in, bytes_out, end_reason)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, '')`
        ).bind(this.meta.session, this.meta.node, this.meta.actor, this.meta.ip, this.meta.ua, this.meta.createdAt).run();
      } catch (e) {
        console.error('audit insert failed', e && e.message);
      }
    }
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    return json({ ok: true });
  }

  async state() {
    return json({
      meta: this.meta,
      seq: this.seq,
      last_ack: this.lastAck,
      browser: !!this.browserSocket(),
      agent: !!this.agentSocket(),
      closed: this.closed,
    });
  }

  async acceptBrowser(request) {
    if (!this.meta) return json({ error: 'session not found' }, 404);
    if (this.closed) return json({ error: 'session closed' }, 410);
    const nonce = request.headers.get('X-Nonce') || '';
    if (nonce) {
      if (Array.isArray(this.meta.used) && this.meta.used.includes(nonce)) {
        return json({ error: 'ticket reused' }, 401);
      }
      this.meta.used = [...(this.meta.used || []).slice(-20), nonce];
      await this.ctx.storage.put('meta', this.meta);
    }
    for (const ws of this.ctx.getWebSockets('browser')) {
      try { ws.close(1000, 'replaced'); } catch {}
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ role: 'browser', at: Date.now() });
    this.ctx.acceptWebSocket(server, ['browser']);
    this.meta.absentSince = 0;
    await this.ctx.storage.put('meta', this.meta);
    try {
      server.send(JSON.stringify({ type: 'assigned', session_id: this.meta.session }));
      if (this.agentSocket()) server.send(JSON.stringify({ type: 'ready', shell: this.meta.shell || '' }));
    } catch {}
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    return new Response(null, { status: 101, webSocket: client });
  }

  async acceptAgent(request) {
    if (!this.meta) return json({ error: 'session not found' }, 404);
    if (this.closed) return json({ error: 'session closed' }, 410);
    for (const ws of this.ctx.getWebSockets('agent')) {
      try { ws.close(1000, 'replaced'); } catch {}
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ role: 'agent', at: Date.now() });
    this.ctx.acceptWebSocket(server, ['agent']);
    const browser = this.browserSocket();
    if (browser) {
      this.meta.absentSince = 0;
      await this.ctx.storage.put('meta', this.meta);
      try { browser.send(JSON.stringify({ type: 'ready', shell: this.meta.shell || '' })); } catch {}
    }
    this.meta.agentAbsentSince = 0;
    await this.ctx.storage.put('meta', this.meta);
    try { server.send(JSON.stringify({ type: 'ready' })); } catch {}
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (!this.meta || this.closed) return;
    const tags = this.ctx.getTags(ws);
    const isBrowser = tags.includes('browser');
    const isAgent = tags.includes('agent');
    this.lastActivity = Date.now();

    if (typeof message === 'string') {
      let data = null;
      try { data = JSON.parse(message); } catch {}
      if (!data) return;
      if (isBrowser) return this.onBrowserControl(data);
      if (isAgent) return this.onAgentControl(data);
      return;
    }

    const bytes = message instanceof ArrayBuffer ? new Uint8Array(message) : message;
    if (isBrowser) {
      const agent = this.agentSocket();
      if (agent) {
        this.meta.bytesIn = Number(this.meta.bytesIn || 0) + bytes.byteLength;
        try { agent.send(bytes); } catch { await this.terminate('agent_send_failed'); }
      }
      return;
    }
    if (isAgent) {
      this.meta.bytesOut = Number(this.meta.bytesOut || 0) + bytes.byteLength;
      this.pushOutput(bytes);
    }
  }

  async onBrowserControl(data) {
    if (data.type === 'resize') {
      const agent = this.agentSocket();
      if (agent) {
        const cols = Math.max(2, Math.min(500, Number(data.cols) || 80));
        const rows = Math.max(2, Math.min(300, Number(data.rows) || 24));
        try { agent.send(JSON.stringify({ type: 'resize', cols, rows })); } catch {}
      }
      return;
    }
    if (data.type === 'ack') {
      this.lastAck = Math.max(this.lastAck, Number(data.seq) || 0);
      return;
    }
    if (data.type === 'resume') {
      this.replay(Number(data.ack) || 0);
      return;
    }
    if (data.type === 'ping') {
      const browser = this.browserSocket();
      if (browser) { try { browser.send(JSON.stringify({ type: 'pong', ts: Date.now() })); } catch {} }
      return;
    }
    if (data.type === 'terminate') {
      await this.terminate('user');
    }
  }

  async onAgentControl(data) {
    if (data.type === 'terminate') {
      await this.terminate('agent_exit');
      return;
    }
    if (data.type === 'ping') {
      const agent = this.agentSocket();
      if (agent) { try { agent.send(JSON.stringify({ type: 'pong' })); } catch {} }
    }
  }

  pushOutput(bytes) {
    const seq = ++this.seq;
    const frame = new Uint8Array(4 + bytes.byteLength);
    new DataView(frame.buffer).setUint32(0, seq);
    frame.set(bytes, 4);

    const copy = new Uint8Array(bytes);
    this.ring.push({ seq, data: copy });
    this.trimRing();

    const browser = this.browserSocket();
    if (browser) {
      try { browser.send(frame); } catch {
        this.markBrowserAbsent();
      }
    } else if (!this.meta.absentSince) {
      this.markBrowserAbsent();
    }
    if (this.seq % 64 === 0) {
      this.ctx.storage.put('seq', this.seq).catch(() => {});
      this.ctx.storage.put('lastAck', this.lastAck).catch(() => {});
    }
  }

  replay(ack) {
    const browser = this.browserSocket();
    if (!browser) return;
    const first = this.ring.length ? this.ring[0].seq : 0;
    if (ack > 0 && first > 0 && ack < first - 1) {
      try { browser.send(JSON.stringify({ type: 'reset' })); } catch {}
    }
    for (const item of this.ring) {
      if (item.seq <= ack) continue;
      const frame = new Uint8Array(4 + item.data.byteLength);
      new DataView(frame.buffer).setUint32(0, item.seq);
      frame.set(item.data, 4);
      try { browser.send(frame); } catch { break; }
    }
  }

  trimRing() {
    let total = 0;
    for (let i = this.ring.length - 1; i >= 0; i--) {
      total += this.ring[i].data.byteLength;
      if (total > RING_BYTES) {
        this.ring = this.ring.slice(i + 1);
        break;
      }
    }
  }

  async markBrowserAbsent() {
    if (!this.meta || this.closed) return;
    if (!this.meta.absentSince) {
      this.meta.absentSince = Date.now();
      try {
        await this.ctx.storage.put('meta', this.meta);
        await this.ctx.storage.put('seq', this.seq);
        await this.ctx.storage.put('lastAck', this.lastAck);
        await this.ctx.storage.put('ring', this.ring.map((x) => ({ seq: x.seq, data: toB64(x.data) })));
        await this.ctx.storage.setAlarm(Date.now() + SESSION_RETENTION_MS);
      } catch {}
    }
  }

  async webSocketClose(ws) {
    if (this.closed) return;
    const tags = this.ctx.getTags(ws);
    if (tags.includes('browser')) {
      // 如果旧浏览器 socket 关闭时已经有新 socket 顶替，不要把新连接标成 absent。
      const current = this.browserSocket();
      if (current && current !== ws) return;
      await this.markBrowserAbsent();
      return;
    }
    if (tags.includes('agent')) {
      const currentAgent = this.agentSocket();
      if (currentAgent && currentAgent !== ws) return;
      // Agent 网络抖动：保留会话 5 分钟等待同一 session 重连；进程真死了就等超时。
      this.meta.agentAbsentSince = Date.now();
      try { await this.ctx.storage.put('meta', this.meta); } catch {}
      const browser = this.browserSocket();
      if (browser) {
        try { browser.send(JSON.stringify({ type: 'abort', reason: 'agent_disconnected' })); } catch {}
      }
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
    }
  }

  async webSocketError(ws) {
    return this.webSocketClose(ws);
  }

  async terminate(reason) {
    if (this.closed) return;
    this.closed = true;
    const browser = this.browserSocket();
    const agent = this.agentSocket();
    for (const ws of [browser, agent]) {
      if (!ws) continue;
      try { ws.send(JSON.stringify({ type: 'terminate', reason })); } catch {}
      try { ws.close(1000, 'terminate'); } catch {}
    }
    if (this.meta) {
      try {
        await this.env.DB.prepare(
          `UPDATE terminal_audit SET ended_at = ?, bytes_in = ?, bytes_out = ?, end_reason = ?
           WHERE id = ?`
        ).bind(
          Date.now(),
          Number(this.meta.bytesIn || 0),
          Number(this.meta.bytesOut || 0),
          String(reason || '').slice(0, 40),
          this.meta.session,
        ).run();
      } catch (e) {
        console.error('audit update failed', e && e.message);
      }
    }
    try { await this.ctx.storage.deleteAll(); } catch {}
  }

  async alarm() {
    if (this.closed || !this.meta) return;
    const now = Date.now();
    const browser = this.browserSocket();
    const agent = this.agentSocket();

    if (!browser && !agent) {
      const browserGone = this.meta.absentSince && now - this.meta.absentSince > SESSION_RETENTION_MS;
      const agentGone = this.meta.agentAbsentSince && now - this.meta.agentAbsentSince > SESSION_RETENTION_MS;
      if (browserGone || agentGone) return this.terminate('no_sockets');
      await this.ctx.storage.setAlarm(now + 60_000);
      return;
    }
    if (!agent && this.meta.agentAbsentSince && now - this.meta.agentAbsentSince > SESSION_RETENTION_MS) {
      return this.terminate('agent_absent_timeout');
    }
    if (!browser && this.meta.absentSince && now - this.meta.absentSince > SESSION_RETENTION_MS) {
      return this.terminate('browser_absent_timeout');
    }
    if (now - this.meta.createdAt > MAX_SESSION_MS) return this.terminate('max_duration');
    if (browser && now - this.lastActivity > IDLE_MS) return this.terminate('idle_timeout');

    await this.ctx.storage.setAlarm(now + 60_000);
  }
}
