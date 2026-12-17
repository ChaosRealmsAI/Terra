import {
  PROTOCOL,
  PAIRING_TERM,
  ticketKey,
  MAX_FRAME,
  KEY,
  isID,
  from64,
  pack,
  unpack,
  control,
  utf8,
  importSecret,
  challenge,
  sign,
  verify,
  address,
} from '../shared/wire.js';

const TTL = 120_000;
const GAP = 60_000;
const SESSION = 8 * 60 * 60 * 1000;
const CAPACITY = 128;
const ACTIVE = new Set(['linked', 'waiting']);
const otherRole = (role) => (role === 'host' ? 'phone' : 'host');
// A link has exactly two slots. An endpoint cannot belong to a second link
// while the other half is offline, including after Worker hibernation.
function partners(a, b) {
  return (
    !!a.link &&
    a.link === b.link &&
    a.id !== b.id &&
    a.peer === b.id &&
    b.peer === a.id &&
    a.role === otherRole(b.role)
  );
}
function conflicts(a, b) {
  if (!a.id || !b.id) return false;
  if (partners(a, b)) return false;
  return (
    a.id === b.id ||
    a.peer === b.id ||
    a.id === b.peer ||
    (!!a.peer && a.peer === b.peer) ||
    (!!a.link && a.link === b.link)
  );
}
const peer = (s) => ({ id: s.id, publicKey: s.publicKey });
const receipt = (t) =>
  utf8.encode(
    JSON.stringify([PROTOCOL, t.v === 2 ? 'device-v2' : 'resume', t.id, t.peer, t.link, t.role, t.until]),
  );

// The standalone relay has no conversation store. The Worker supplies a
// persistent implementation so revocation also survives DO hibernation.
function revocations() {
  const entries = new Map();
  return {
    has(link) {
      return entries.has(link);
    },
    add(link, until) {
      entries.set(link, until);
    },
    sweep(now) {
      for (const [link, until] of entries) if (until <= now) entries.delete(link);
    },
  };
}
const randomCode = () => {
  const limit = Math.floor(2 ** 32 / 1e6) * 1e6;
  let x;
  do {
    x = crypto.getRandomValues(new Uint32Array(1))[0];
  } while (x >= limit);
  return String(x % 1e6).padStart(6, '0');
};

export function allowOrigin(origin, extra = '') {
  // Native, non-browser WebSocket clients may not set Origin. All clients must prove access.
  if (!origin) return true;
  return [
    'tauri://localhost',
    'https://tauri.localhost',
    'https://appassets.androidplatform.net',
    ...extra
      .split(',')
      .map((x) => x.trim())
      .filter((x) => /^https?:\/\/[^/?#\s]+$/.test(x)),
  ].includes(origin);
}

export class Hub {
  constructor(
    secret,
    { time = Date.now, code = randomCode, phoneCode = false, revoked = revocations() } = {},
  ) {
    if (typeof secret !== 'string' || !KEY.test(secret))
      throw Error('TERRA_RELAY_KEY 必须是 24 至 128 位的独立随机密钥');
    this.key = importSecret(secret);
    this.time = time;
    this.code = code;
    this.phoneCode = phoneCode;
    this.revoked = revoked;
    this.sessions = new Map();
    this.tail = Promise.resolve();
    this.pending = 0;
  }

  restore(socket, state) {
    if (!state || state.v !== 1) return socket.close(4002, 'protocol');
    if (state.link && this.revoked.has(state.link)) return socket.close(4003, 'expired');
    if ([...this.sessions.values()].some((s) => conflicts(state, s))) return socket.close(4010, 'occupied');
    this.sessions.set(socket, state);
  }
  save(socket, s) {
    this.sessions.set(socket, s);
    socket.serializeAttachment?.(s);
  }
  connect(socket) {
    if (this.sessions.size >= CAPACITY) return socket.close(4008, 'capacity');
    const now = this.time(),
      nonce = crypto.randomUUID();
    this.save(socket, { v: 1, phase: 'challenge', nonce, deadline: now + 10000, last: now });
    this.send(socket, { type: 'challenge', protocol: PROTOCOL, nonce, phoneCode: this.phoneCode });
  }
  send(socket, message) {
    if (!this.sessions.has(socket)) return false;
    if (socket.readyState !== 1 || socket.bufferedAmount > MAX_FRAME * 4) {
      this.drop(socket, 4008, 'pressure');
      return false;
    }
    try {
      socket.send(message instanceof Uint8Array ? message : JSON.stringify(message));
      return true;
    } catch {
      this.drop(socket, 4000, 'offline');
      return false;
    }
  }
  partner(s) {
    if (!s.link || !s.peer) return;
    let match;
    for (const pair of this.sessions) {
      if (!partners(s, pair[1])) continue;
      if (match) return; // Never choose arbitrarily between destinations.
      match = pair;
    }
    return match;
  }
  drop(socket, code = 4000, reason = 'offline', end = false) {
    const s = this.sessions.get(socket);
    if (!s) return;
    this.sessions.delete(socket);
    try {
      if (socket.readyState < 2) socket.close(code, reason);
    } catch {}
    const pair = this.partner(s);
    if (!pair) return;
    const [ws, p] = pair;
    if (end || !ACTIVE.has(p.phase)) {
      this.drop(ws, 4004, reason === 'denied' ? 'denied' : 'ended', true);
    } else {
      p.phase = 'waiting';
      p.deadline = p.persistent ? p.until : Math.min(p.until, this.time() + GAP);
      this.save(ws, p);
      this.send(ws, { type: 'waiting' });
    }
  }
  sweep() {
    const now = this.time();
    this.revoked.sweep(now);
    for (const [ws, s] of this.sessions) {
      if (s.deadline <= now) this.drop(ws, 4003, 'expired', true);
      else if (now - s.last > 75_000) this.drop(ws, 4000, 'offline');
    }
  }
  // Serialize registration and approval across await points so one code admits one phone.
  receive(ws, data) {
    const s = this.sessions.get(ws);
    if (!s) return;
    const now = this.time();
    const size = typeof data === 'string' ? data.length : data?.byteLength;
    if (!size || size > MAX_FRAME || this.pending >= 128) return this.drop(ws, 4008, 'limit');
    if (!s.bucket || now - s.bucket >= 1000) {
      s.bucket = now;
      s.packets = 0;
      s.bytes = 0;
    }
    s.packets++;
    s.bytes += size;
    if (s.packets > 64 || s.bytes > MAX_FRAME * 8) return this.drop(ws, 4008, 'limit');
    this.pending++;
    this.tail = this.tail
      .then(() => this.handle(ws, data))
      .catch(() => this.drop(ws, 4002, 'protocol'))
      .finally(() => {
        this.pending--;
      });
    return this.tail;
  }
  async handle(ws, data) {
    const s = this.sessions.get(ws);
    if (!s) return;
    const now = this.time();
    if (now >= s.deadline) return this.drop(ws, 4003, 'expired', true);
    s.last = now;
    this.save(ws, s);
    if (typeof data !== 'string') {
      const frame = unpack(data),
        pair = this.partner(s);
      if (s.phase === 'waiting') return;
      if (!frame || s.phase !== 'linked' || s.peer !== frame.peerId || !pair || pair[1].phase !== 'linked')
        return this.drop(ws, 4002, 'protocol');
      // Only the authenticated socket determines the sender. No payload is decoded or stored.
      this.send(pair[0], pack(s.id, frame.channelId, frame.payload));
      return;
    }
    const m = control(data);
    if (!m) return this.drop(ws, 4002, 'protocol');
    if (s.phase === 'challenge') return this.hello(ws, s, m);
    if (m.type === 'ping') return this.send(ws, { type: 'pong' });
    if (m.type === 'leave') {
      if (s.link && s.until > now) this.revoked.add(s.link, s.until);
      return this.drop(ws, 1000, 'ended', true);
    }
    if (s.phase === 'confirm' && s.role === 'host' && s.link === m.link) {
      if (m.type === 'reject') return this.drop(ws, 4004, 'denied', true);
      if (m.type === 'approve') {
        const pair = this.partner(s);
        if (!pair || pair[1].phase !== 'confirm') return this.drop(ws, 4004, 'ended', true);
        const [phone, p] = pair;
        const persistent = !!(s.remember && p.remember && m.remember === true);
        const until = now + (persistent ? PAIRING_TERM : SESSION);
        const tickets = await Promise.all(
          [s, p].map(async (x) => {
            const t = { id: x.id, peer: x.peer, link: x.link, role: x.role, until };
            if (persistent) t.v = 2;
            return { ...t, mac: await sign(await this.key, receipt(t)) };
          }),
        );
        if (!this.sessions.has(ws) || !this.sessions.has(phone)) return;
        for (const [i, [socket, state]] of [
          [ws, s],
          [phone, p],
        ].entries()) {
          state.phase = 'linked';
          state.persistent = persistent;
          state.until = until;
          state.deadline = until;
          delete state.publicKey;
          this.save(socket, state);
          this.send(socket, { type: 'route', ticket: tickets[i] });
        }
        return;
      }
    }
    this.drop(ws, 4002, 'protocol');
  }
  async hello(ws, s, m) {
    const roles = ['host', 'phone', 'test', 'resume'];
    if (
      m.type !== 'hello' ||
      m.binaryRelay !== 1 ||
      !roles.includes(m.mode) ||
      !isID(m.id) ||
      typeof m.publicKey !== 'string'
    )
      return this.drop(ws, 4002, 'protocol');
    const key = await this.key;
    // The optional phone path grants no right to host, test an admin key or
    // resume a host. A resume still needs a signed, unexpired phone ticket.
    const invited = m.access === 'invite';
    const saved = m.mode === 'resume' && m.ticket?.v === 2;
    if (saved) {
      const t = m.ticket;
      if (
        m.access !== 'paired' ||
        (t.role === 'phone' && !this.phoneCode) ||
        t.mac !== undefined ||
        !(await verify(await ticketKey(await sign(key, receipt(t))), challenge(s.nonce, m), m.proof))
      )
        return this.drop(ws, 4001, 'denied');
    } else if (invited) {
      if (!this.phoneCode || !(m.mode === 'phone' || (m.mode === 'resume' && m.ticket?.role === 'phone')))
        return this.drop(ws, 4001, 'denied');
    } else if (!(await verify(key, challenge(s.nonce, m), m.proof))) {
      return this.drop(ws, 4001, 'denied');
    }
    if (!this.sessions.has(ws)) return;
    const now = this.time();
    delete s.nonce;
    s.id = m.id;
    if (m.mode === 'resume') return this.resume(ws, s, m.ticket, key);
    if ([...this.sessions.values()].some((p) => p !== s && conflicts(s, p)))
      return this.drop(ws, 4002, 'duplicate');
    const ack = { type: 'hello', binaryRelay: 1, peers: [] };
    if (m.mode === 'test') {
      s.phase = 'test';
      s.deadline = now + 10000;
      this.save(ws, s);
      this.send(ws, ack);
      return;
    }
    if (from64(m.publicKey, 65)[0] !== 4) return this.drop(ws, 4002, 'protocol');
    s.role = m.mode;
    s.remember = m.remember === true && this.phoneCode;
    s.publicKey = m.publicKey;
    if (m.mode === 'host') {
      // Only an authenticated host may publish one temporary directory entry.
      // A lookup never contains the access key and cannot create another host.
      if (m.forward) {
        if (
          !this.phoneCode ||
          typeof m.forward.url !== 'string' ||
          typeof m.forward.code !== 'string' ||
          !/^\d{6}$/.test(m.forward.code)
        )
          return this.drop(ws, 4002, 'protocol');
        s.forward = { url: address(m.forward.url), code: m.forward.code };
      }
      let code;
      for (let n = 0; n < 16; n++) {
        code = this.code();
        // A claimed or cancelled invitation must not resolve to another
        // desktop while the original six digits would still be valid.
        const tag = 'invite:' + (await sign(key, utf8.encode('terra.invite.v1/' + code)));
        if (!this.sessions.has(ws)) return;
        if (!this.revoked.has(tag) && ![...this.sessions.values()].some((p) => p.code === code)) {
          this.revoked.add(tag, now + TTL);
          break;
        }
        code = null;
      }
      if (!code) return this.drop(ws, 4008, 'capacity');
      Object.assign(s, { code, deadline: now + TTL, phase: 'invite' });
      this.save(ws, s);
      this.send(ws, ack);
      this.send(ws, { type: 'invite', code, ttl: TTL });
      return;
    }
    if (typeof m.code !== 'string' || !/^\d{6}$/.test(m.code)) return this.drop(ws, 4005, 'invite');
    const active = [...this.sessions].filter(([, p]) => p.phase === 'invite' && p.deadline > now);
    // A private deployment serves one trust group. Cap guesses across all
    // connections per open offer. The budget survives DO hibernation.
    const offer = active.find(([, p]) => p.code === m.code && (!invited || (p.misses || 0) < 8));
    if (!offer && invited) {
      for (const [socket, state] of active) {
        if ((state.misses || 0) >= 8) continue;
        state.misses = (state.misses || 0) + 1;
        this.save(socket, state);
        if (state.misses === 8) this.drop(socket, 4009, 'invite-limit');
      }
    }
    if (!offer) return this.drop(ws, 4005, 'invite');
    const [desktop, h] = offer;
    if (h.forward) {
      if (!invited) return this.drop(ws, 4005, 'invite');
      this.send(ws, ack);
      this.send(ws, { type: 'forward', ...h.forward });
      this.send(desktop, { type: 'forwarded' });
      this.drop(desktop, 1000, 'forwarded');
      this.drop(ws, 1000, 'forwarded');
      return;
    }
    const link = crypto.randomUUID();
    delete h.code;
    Object.assign(s, { phase: 'confirm', link, peer: h.id, deadline: h.deadline });
    Object.assign(h, { phase: 'confirm', link, peer: s.id });
    this.save(ws, s);
    this.save(desktop, h);
    this.send(ws, { ...ack, peers: [h.id] });
    this.send(desktop, { type: 'verify', link, peer: peer(s), ttl: h.deadline - now });
    this.send(ws, { type: 'verify', link, peer: peer(h), ttl: h.deadline - now });
  }
  async resume(ws, s, t, key) {
    if (
      !t ||
      !isID(t.id) ||
      t.id !== s.id ||
      !isID(t.peer) ||
      !isID(t.link) ||
      t.peer === t.id ||
      !['phone', 'host'].includes(t.role) ||
      !Number.isSafeInteger(t.until) ||
      t.until <= this.time() ||
      this.revoked.has(t.link) ||
      (t.v === 2 ? t.until > this.time() + PAIRING_TERM : !(await verify(key, receipt(t), t.mac)))
    )
      return this.drop(ws, 4003, 'expired');
    if (!this.sessions.has(ws)) return;
    for (const [other, p] of this.sessions) {
      if (other === ws) continue;
      if (conflicts(t, p)) return this.drop(ws, 4010, 'occupied');
      if (partners(t, p) && (!ACTIVE.has(p.phase) || p.until !== t.until || p.persistent !== (t.v === 2)))
        return this.drop(ws, 4003, 'expired');
    }
    Object.assign(s, {
      role: t.role,
      link: t.link,
      peer: t.peer,
      until: t.until,
      persistent: t.v === 2,
      phase: 'waiting',
      deadline: t.v === 2 ? t.until : Math.min(t.until, this.time() + GAP),
    });
    this.save(ws, s);
    const pair = this.partner(s);
    this.send(ws, { type: 'hello', binaryRelay: 1, peers: pair ? [s.peer] : [] });
    if (!pair) return this.send(ws, { type: 'waiting' });
    for (const [socket, state] of [[ws, s], pair]) {
      state.phase = 'linked';
      state.deadline = state.until;
      this.save(socket, state);
      this.send(socket, { type: 'route' });
    }
  }
}
