// 终端鉴权：HMAC 票据 + 每节点派生 token。
// 不依赖存储，Worker 与 DO 都可以独立校验。

const textEncoder = new TextEncoder();

function b64urlEncodeBytes(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlDecodeBytes(value) {
  const pad = value.length % 4 ? '='.repeat(4 - (value.length % 4)) : '';
  const binary = atob(String(value).replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function b64urlEncodeText(value) {
  return b64urlEncodeBytes(textEncoder.encode(value));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(String(secret || '')),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

async function hmacBytes(secret, value) {
  const key = await hmacKey(secret);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, textEncoder.encode(value)));
}

export async function deriveAgentToken(env, nodeId, epoch = 0) {
  const bytes = await hmacBytes(env.API_SECRET, `term.v1:${nodeId}:${Number(epoch) || 0}`);
  return b64urlEncodeBytes(bytes);
}

export function safeEqual(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

export async function verifyAgentToken(env, nodeId, epoch, token) {
  if (!nodeId || !token) return false;
  const expected = await deriveAgentToken(env, nodeId, epoch);
  return safeEqual(expected, token);
}

// payload: { exp, nonce, role, node, session }
export async function signTicket(env, payload) {
  const body = b64urlEncodeText(JSON.stringify(payload));
  const sig = b64urlEncodeBytes(await hmacBytes(env.API_SECRET, body));
  return `${body}.${sig}`;
}

export async function verifyTicket(env, ticket) {
  const raw = String(ticket || '');
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!body || !sig) return null;
  try {
    const key = await hmacKey(env.API_SECRET);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      b64urlDecodeBytes(sig),
      textEncoder.encode(body),
    );
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecodeBytes(body)));
    if (!payload || !payload.exp || Number(payload.exp) <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function newNonce() {
  return crypto.randomUUID();
}

export async function issuePresenceTicket(env, role) {
  return signTicket(env, {
    exp: Date.now() + 60_000,
    nonce: newNonce(),
    role,
    node: 'presence',
    session: '',
  });
}

export async function issueTerminalTicket(env, nodeId, sessionId, role = 'admin') {
  return signTicket(env, {
    exp: Date.now() + 60_000,
    nonce: newNonce(),
    role,
    node: nodeId,
    session: sessionId,
  });
}
