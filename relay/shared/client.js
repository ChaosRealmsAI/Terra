import {
  PROTOCOL,
  PAIRING_TERM,
  ticketKey,
  from64,
  MAX_FRAME,
  address,
  importSecret,
  isID,
  utf8,
  strict,
  control,
  unpack,
  pack,
  challenge,
  sign,
} from './wire.js';
import { makeDevice, secureChannel, pairedChannel } from './secure.js';

export { address };
export const ADDRESS_KEY = 'terra.relay.endpoint.v1';
const SYS = 'terra/control';
const KEYS = 'terra/reopen/v2';
const HEARTBEAT = 25000;
const RECOVERY = 60000;
const failures = {
  4001: '接入密钥不匹配',
  4002: '中继协议不兼容，请检查服务版本',
  4003: '配对码或连接已过期，请重新配对',
  4004: '对方已结束配对',
  4005: '配对码无效或已过期',
  4008: '中继繁忙，请稍后再试',
  4009: '配对尝试次数过多，请重新生成配对码',
};
const offline = '中继无法连接，请检查地址、证书和网络';
export const phases = {
  idle: '未连接',
  dialing: '正在连接中继',
  tested: '中继可用',
  invite: '等待手机输入',
  verify: '核对设备',
  confirming: '正在确认连接',
  checking: '正在验证双向连接',
  online: '已配对',
  waiting: '等待对方恢复',
  retry: '正在重连',
  error: '连接失败',
};
export const busy = (phase) => !['idle', 'tested', 'error'].includes(phase);
export function readAddress() {
  try {
    return address(localStorage.getItem(ADDRESS_KEY));
  } catch {
    return '';
  }
}
export function storeAddress(value) {
  try {
    if (value) localStorage.setItem(ADDRESS_KEY, address(value));
    else localStorage.removeItem(ADDRESS_KEY);
    return true;
  } catch {
    return false;
  }
}
function send(socket, packet) {
  if (socket.readyState !== 1 || socket.bufferedAmount > 4 * MAX_FRAME) throw Error('中继暂不可用');
  socket.send(
    typeof packet === 'object' && !(packet instanceof Uint8Array) ? JSON.stringify(packet) : packet,
  );
}

// Only UI status escapes this class. The optional native store holds one
// finite pairing, never the server password, one-time code or traffic keys.
export class RelayClient {
  #session = null;
  #listeners = new Set();
  #factory;
  #data;
  #vault;
  #writes = Promise.resolve();
  #restoring = null;
  #loadFailed = false;
  #generation = 0;
  #view = Object.freeze({ phase: 'idle' });
  constructor({ socket = (url, protocol) => new WebSocket(url, protocol), onPacket = () => {}, vault } = {}) {
    this.#factory = socket;
    this.#data = onPacket;
    this.#vault = vault;
  }
  snapshot = () => this.#view;
  subscribe = (fn) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };
  #publish(phase, fields = {}) {
    const s = this.#session;
    const pairing =
      s?.ticket?.v === 2
        ? {
            pairedUntil: s.ticket.until,
            ...(s.mode === 'host'
              ? { writable: s.writable === true, manage: s.manage === true, endpoint: s.url }
              : {}),
          }
        : {};
    this.#view = Object.freeze({ phase, ...pairing, ...fields });
    for (const fn of this.#listeners) fn(this.#view);
  }
  #write(record, expectedLink) {
    if (!this.#vault) return Promise.resolve();
    const task = this.#writes.then(() =>
      record ? this.#vault.save(record) : this.#vault.clear(expectedLink),
    );
    this.#writes = task.catch(() => {});
    return task;
  }
  #expiry(s) {
    clearTimeout(s.deadline);
    const remaining = s.ticket.until - Date.now();
    if (remaining <= 0) {
      this.#fail(s, '30 天授权已到期，请重新配对');
      return false;
    }
    // WebViews clamp timers longer than a signed 32-bit millisecond value.
    s.deadline = setTimeout(
      () => {
        if (this.#session === s) this.#expiry(s);
      },
      Math.min(remaining, 3600000),
    );
    return true;
  }
  restore() {
    if (!this.#vault || this.#session) return Promise.resolve(false);
    if (this.#restoring) return this.#restoring;
    const pending = this.#restore().finally(() => {
      if (this.#restoring === pending) this.#restoring = null;
    });
    return (this.#restoring = pending);
  }
  async #restore() {
    const attempt = this.#generation;
    await this.#writes;
    let record;
    try {
      record = await this.#vault.load();
      this.#loadFailed = false;
    } catch {
      this.#loadFailed = true;
      if (attempt === this.#generation) this.#publish('error', { message: '无法读取原配对，请稍后重试' });
      return false;
    }
    if (!record || attempt !== this.#generation || this.#session) return false;
    try {
      const { ticket: t, binding, url } = record;
      if (
        t?.v !== 2 ||
        t.role !== this.#vault.role ||
        !isID(t.id) ||
        !isID(t.link) ||
        !isID(t.peer) ||
        t.id === t.peer ||
        !Number.isSafeInteger(t.until) ||
        t.until > Date.now() + PAIRING_TERM + 300000
      )
        throw Error();
      from64(t.mac, 32);
      from64(binding, 32);
      const s = {
        mode: t.role,
        url: address(url),
        ticket: t,
        binding,
        peer: t.peer,
        link: t.link,
        code: '',
        device: { id: t.id, publicKey: '' },
        writable: t.role === 'host' && record.writable === true,
        manage: t.role === 'host' && record.writable === true && record.manage === true,
        serial: Promise.resolve(),
        retries: 0,
        stored: true,
      };
      this.#session = s;
      if (!this.#expiry(s)) return false;
      this.#publish('retry', { attempt: 1 });
      this.#dial(s);
      return true;
    } catch {
      if (isID(record?.ticket?.link)) this.#write(null, record.ticket.link);
      this.#publish('error', { message: '设备授权已失效，请重新配对' });
      return false;
    }
  }
  #dispose(s, forget = true) {
    if (s !== this.#session) return;
    this.#session = null;
    clearTimeout(s.retry);
    clearTimeout(s.deadline);
    if (forget && s.ticket?.v === 2) this.#write(null, s.ticket.link);
    if (s.conn) {
      const { ws } = s.conn;
      this.#clear(s.conn);
      try {
        if (ws.readyState === 1 && (forget || s.ticket?.v !== 2)) send(ws, { type: 'leave' });
      } catch {}
      try {
        ws.close(1000);
      } catch {}
    }
    s.conn = null;
    s.key = null;
    s.prove = null;
    s.device = null;
    s.ticket = null;
    s.binding = null;
    s.crypto = null;
    s.code = '';
  }
  disconnect() {
    this.#generation++;
    if (this.#session) this.#dispose(this.#session);
    this.#publish('idle');
  }
  // Closing the app does not remove trust. The explicit disconnect action does.
  suspend() {
    this.#generation++;
    if (this.#session) this.#dispose(this.#session, false);
    this.#publish('idle');
  }
  wake() {
    const s = this.#session;
    if (!s?.ticket) return;
    if (s.ticket.v === 2 && !this.#expiry(s)) return;
    if (!s.conn) {
      clearTimeout(s.retry);
      this.#dial(s);
    } else if (s.conn.step === 'online') this.probe();
    else if (s.conn.step === 'waiting') {
      try {
        send(s.conn.ws, { type: 'ping' });
      } catch {
        this.#lost(s, s.conn);
      }
    }
  }
  #fail(s, message) {
    if (s !== this.#session) return;
    this.#dispose(s);
    this.#publish('error', { message });
  }
  async start({ url, key, mode, code = '', prove, phoneCode = false, forward }) {
    // A second click, a second window or a test connection must never evict
    // the current partner, including during cold start and network recovery.
    if (this.#session || this.#restoring) throw Error('已有连接或正在配对，请先解除或取消');
    const endpoint = address(url);
    if (!['test', 'host', 'phone'].includes(mode)) throw Error('请选择连接方式');
    if (mode === 'phone' && !/^\d{6}$/.test(code)) throw Error('请输入 6 位配对码');
    if (!globalThis.crypto?.subtle || !globalThis.crypto?.randomUUID)
      throw Error('请更新系统 WebView 后重试');
    if (this.#vault) {
      const attempt = this.#generation;
      await this.restore();
      if (attempt !== this.#generation) return;
      if (this.#session) throw Error('请先解除当前配对');
      if (this.#loadFailed) throw Error('无法读取原配对，请稍后重试');
    }
    this.#generation++;
    const s = {
      url: endpoint,
      mode,
      code: mode === 'phone' ? code : '',
      forward: mode === 'host' ? forward : undefined,
      retries: 0,
      serial: Promise.resolve(),
    };
    this.#session = s;
    this.#publish('dialing');
    try {
      s.invited = phoneCode && !key && mode !== 'host';
      if (!s.invited && prove && mode !== 'phone') s.prove = prove;
      else if (!s.invited) s.key = await importSecret(key);
      if (this.#session !== s) return;
      s.device = mode === 'test' ? { id: crypto.randomUUID(), publicKey: '' } : await makeDevice();
      if (this.#session === s) this.#dial(s);
    } catch (error) {
      this.#fail(s, error.message || '无法创建中继连接');
    }
  }
  #clear(c) {
    clearTimeout(c.timeout);
    clearTimeout(c.pingTimeout);
    clearInterval(c.heartbeat);
    clearTimeout(c.probeTimeout);
  }
  #lost(s, c, busy = false) {
    if (s !== this.#session || s.conn !== c) return;
    this.#clear(c);
    s.conn = null;
    try {
      c.ws.close();
    } catch {}
    if (!s.ticket) return this.#fail(s, offline);
    if (!s.until) s.until = s.ticket.v === 2 ? s.ticket.until : Date.now() + RECOVERY;
    if (s.until <= Date.now() || s.ticket.until <= Date.now()) return this.#fail(s, '连接已过期，请重新配对');
    // WebView may miss the online event when only INTERNET is granted. Keep
    // short foreground outages responsive without polling fast in background.
    s.retrySince ??= Date.now();
    const foreground = s.mode === 'phone' && globalThis.document?.visibilityState === 'visible';
    const quick = foreground && !busy && Date.now() - s.retrySince < 300000;
    const ceiling = quick ? 2000 : s.ticket.v === 2 ? 30000 : 3000;
    const ms = Math.min(ceiling, 200 * 2 ** Math.min(s.retries++, 8)) + Math.floor(Math.random() * 150);
    this.#publish('retry', { attempt: s.retries });
    s.retry = setTimeout(() => this.#dial(s), ms);
  }
  #dial(s) {
    if (s !== this.#session || s.conn) return;
    clearTimeout(s.retry);
    if (s.until && s.until <= Date.now()) return this.#fail(s, '重连超时，请重新配对');
    let ws;
    try {
      ws = this.#factory(s.url, PROTOCOL);
    } catch {
      return this.#fail(s, offline);
    }
    const c = { ws, pending: 0, reads: Promise.resolve(), step: 'dial', started: performance.now() };
    s.conn = c;
    const valid = () => s === this.#session && s.conn === c;
    ws.binaryType = 'arraybuffer';
    c.timeout = setTimeout(() => this.#lost(s, c), 8000);
    ws.onclose = (e) => {
      if (!valid()) return;
      // The original socket can outlive an abrupt network change. Keep this
      // pairing and wait for its slot instead of clearing the shared vault.
      if (s.ticket && e.code === 4010) return this.#lost(s, c, true);
      if (s.ticket?.v === 2 && e.code === 4008) return this.#lost(s, c, true);
      if (s.ticket?.v === 2 && (e.code === 4003 || e.code === 4004))
        return this.#fail(s, '设备授权已到期或已解除，请重新配对');
      const msg = failures[e.code];
      if (msg) this.#fail(s, e.code === 4004 && e.reason === 'denied' ? '电脑已拒绝配对' : msg);
      else this.#lost(s, c);
    };
    ws.onerror = () => {}; // Browsers follow errors with close. Never expose the raw event or URL.
    ws.onmessage = (event) => {
      if (!valid()) return;
      if (++c.pending > 64 || (event.data?.byteLength || event.data?.length) > MAX_FRAME)
        return this.#fail(s, '中继数据超限');
      c.reads = c.reads
        .then(async () => {
          if (!valid()) return;
          if (typeof event.data === 'string') await this.#control(s, c, control(event.data), valid);
          else await this.#frame(s, c, event.data, valid);
        })
        .catch(() => {
          if (valid()) this.#fail(s, '中继数据校验失败，已断开');
        })
        .finally(() => {
          c.pending--;
        });
    };
  }
  #inviteDeadline(s, ttl) {
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > 120000) throw Error();
    clearTimeout(s.deadline);
    s.deadline = setTimeout(() => this.#fail(s, '配对码已过期，请重新生成'), ttl);
    return Date.now() + ttl;
  }
  async #control(s, c, m, valid) {
    if (!m) throw Error();
    if (c.step === 'dial' && m.type === 'challenge' && m.protocol === PROTOCOL && isID(m.nonce)) {
      if (c.ws.protocol !== PROTOCOL) throw Error();
      if (s.invited && m.phoneCode !== true) return this.#fail(s, '请在电脑端检查配对功能是否已开启');
      if (s.invited && s.mode === 'test') {
        const ms = Math.max(1, Math.round(performance.now() - c.started));
        this.#dispose(s);
        this.#publish('tested', { ms, reachable: true });
        return;
      }
      const hello = {
        type: 'hello',
        binaryRelay: 1,
        mode: s.ticket ? 'resume' : s.mode,
        id: s.device.id,
        publicKey: s.device.publicKey,
        code: s.code,
        ticket: s.ticket ?? null,
      };
      if (s.forward) hello.forward = s.forward;
      if (!s.ticket && this.#vault?.role === s.mode) hello.remember = true;
      if (s.ticket?.v === 2) {
        const { mac, ...ticket } = s.ticket;
        hello.ticket = ticket;
        hello.access = 'paired';
        hello.proof = await sign(await ticketKey(mac), challenge(m.nonce, hello));
      } else if (s.invited) hello.access = 'invite';
      else if (s.prove) hello.proof = await s.prove(m.nonce, hello);
      else hello.proof = await sign(s.key, challenge(m.nonce, hello));
      if (!valid()) return;
      c.step = 'login';
      send(c.ws, hello);
      return;
    }
    if (c.step === 'login' && m.type === 'hello' && m.binaryRelay === 1 && Array.isArray(m.peers)) {
      c.step = 'ready';
      if (s.mode === 'test') {
        c.clock = performance.now();
        send(c.ws, { type: 'ping' });
        return;
      }
      c.heartbeat = setInterval(() => {
        if (!valid()) return;
        try {
          send(c.ws, { type: 'ping' });
          c.pingTimeout = setTimeout(() => this.#lost(s, c), 9000);
          if (c.step === 'online' && !c.probe) this.#probe(s, c);
        } catch {
          this.#lost(s, c);
        }
      }, HEARTBEAT);
      return;
    }
    if (m.type === 'forwarded' && s.forward && c.step === 'invite') {
      this.#dispose(s);
      this.#publish('idle', { forwarded: true });
      return;
    }
    if (
      m.type === 'forward' &&
      c.step === 'ready' &&
      s.mode === 'phone' &&
      s.invited &&
      !s.forwarded &&
      !s.ticket &&
      typeof m.code === 'string' &&
      /^\d{6}$/.test(m.code)
    ) {
      const url = address(m.url);
      if (url === s.url) throw Error();
      s.forwarded = true;
      this.#clear(c);
      s.conn = null;
      c.ws.close(1000);
      s.url = url;
      s.code = m.code;
      this.#dial(s);
      return;
    }
    if (m.type === 'pong' && !['dial', 'login'].includes(c.step)) {
      clearTimeout(c.pingTimeout);
      if (s.mode === 'test') {
        const ms = Math.max(1, Math.round(performance.now() - c.clock));
        this.#dispose(s);
        this.#publish('tested', { ms });
      }
      return;
    }
    if (
      c.step === 'ready' &&
      m.type === 'invite' &&
      !s.ticket &&
      s.mode === 'host' &&
      typeof m.code === 'string' &&
      /^\d{6}$/.test(m.code)
    ) {
      clearTimeout(c.timeout);
      c.step = 'invite';
      this.#publish('invite', { code: m.code, expires: this.#inviteDeadline(s, m.ttl) });
      return;
    }
    if (
      m.type === 'verify' &&
      !s.ticket &&
      ((c.step === 'invite' && s.mode === 'host') || (c.step === 'ready' && s.mode === 'phone')) &&
      isID(m.link) &&
      isID(m.peer?.id)
    ) {
      clearTimeout(c.timeout);
      c.step = 'verifying';
      s.code = '';
      const expires = this.#inviteDeadline(s, m.ttl);
      const cryptoBox = await secureChannel(s.device, s.mode, m.peer, m.link);
      if (!valid()) return;
      s.crypto = cryptoBox;
      s.link = m.link;
      s.peer = m.peer.id;
      c.step = 'verify';
      this.#publish('verify', { fingerprint: cryptoBox.fingerprint, expires });
      return;
    }
    if (
      m.type === 'waiting' &&
      s.ticket &&
      ['ready', 'exchange', 'checking', 'online', 'waiting'].includes(c.step)
    ) {
      clearTimeout(c.timeout);
      clearTimeout(c.probeTimeout);
      c.probe = null;
      c.early = [];
      c.step = 'waiting';
      if (s.ticket.v !== 2) {
        if (!s.until) s.until = Date.now() + RECOVERY;
        c.timeout = setTimeout(
          () => this.#fail(s, '对方离线，请重新配对'),
          Math.max(0, s.until - Date.now()),
        );
      } else s.retries = 0;
      this.#publish('waiting');
      return;
    }
    if (m.type === 'route' && (s.crypto || s.binding)) {
      if (!s.ticket) {
        if (c.step !== (s.mode === 'host' ? 'approved' : 'verify')) throw Error();
        const t = m.ticket;
        if (
          !t ||
          t.id !== s.device.id ||
          t.role !== s.mode ||
          t.link !== s.link ||
          t.peer !== s.peer ||
          !Number.isSafeInteger(t.until) ||
          typeof t.mac !== 'string'
        )
          throw Error();
        if (t.v === 2) {
          if (this.#vault?.role !== s.mode || t.until > Date.now() + PAIRING_TERM + 300000) throw Error();
          from64(t.mac, 32);
          const binding = await s.crypto.binding();
          if (!valid()) return;
          s.binding = binding;
          s.device = { id: s.device.id, publicKey: '' };
          s.key = null;
          s.prove = null;
        }
        s.ticket = t;
        clearTimeout(s.deadline);
        if (t.v === 2 && !this.#expiry(s)) return;
      } else if (!['waiting', 'ready', 'online', 'checking', 'exchange'].includes(c.step)) throw Error();
      clearTimeout(c.timeout);
      clearTimeout(c.probeTimeout);
      c.probe = null;
      c.early = [];
      this.#publish('checking');
      if (s.ticket.v === 2) {
        c.step = 'exchange';
        s.crypto = null;
        c.random = crypto.getRandomValues(new Uint8Array(32));
        c.timeout = setTimeout(() => this.#lost(s, c), 10000);
        send(c.ws, pack(s.peer, KEYS, c.random));
        return;
      }
      c.step = 'checking';
      this.#probe(s, c);
      return;
    }
    throw Error();
  }
  approve({ writable = false, manage = false } = {}) {
    const s = this.#session,
      c = s?.conn;
    if (s?.mode !== 'host' || c?.step !== 'verify') return;
    if (this.#view.expires <= Date.now()) return this.#fail(s, '配对码已过期');
    c.step = 'approved';
    try {
      s.writable = writable === true;
      s.manage = s.writable && manage === true;
      send(c.ws, { type: 'approve', link: s.link, remember: this.#vault?.role === 'host' });
      this.#publish('confirming');
    } catch {
      this.#lost(s, c);
    }
  }
  reject() {
    const s = this.#session;
    if (s?.mode === 'host' && s.conn?.step === 'verify') {
      try {
        send(s.conn.ws, { type: 'reject', link: s.link });
      } catch {}
    }
    this.disconnect();
  }
  #probe(s, c) {
    const token = crypto.randomUUID();
    c.probe = token;
    c.started = performance.now();
    c.probeTimeout = setTimeout(() => this.#lost(s, c), 8000);
    this.#system(s, c, { type: 'probe', token });
  }
  probe() {
    const s = this.#session,
      c = s?.conn;
    if (c?.step !== 'online' || c.probe) return;
    this.#publish('online', { ms: this.#view.ms, probing: true });
    this.#probe(s, c);
  }
  #system(s, c, message) {
    this.#send(s, c, SYS, utf8.encode(JSON.stringify(message))).catch(() => this.#lost(s, c));
  }
  async #frame(s, c, data, valid) {
    if (c.step === 'waiting') return;
    const frame = unpack(data);
    if (c.step === 'exchange' && s.ticket?.v === 2 && frame?.peerId === s.peer && frame.channelId === KEYS) {
      const box = await pairedChannel(s.binding, s.mode, s.ticket, c.random, frame.payload);
      if (!valid()) return;
      clearTimeout(c.timeout);
      c.random = null;
      s.crypto = box;
      c.step = 'checking';
      this.#probe(s, c);
      return;
    }
    if (!frame || frame.peerId !== s.peer || !['checking', 'online'].includes(c.step)) throw Error();
    const body = await s.crypto.open(frame.channelId, frame.payload);
    if (!valid()) return;
    if (frame.channelId !== SYS) {
      // The other peer may have verified its echo a network hop earlier.
      // Wait for our own echo before surfacing its first application frames.
      if (c.step === 'checking') {
        if (c.early.length >= 8) throw Error();
        c.early.push([frame.channelId, body]);
        return;
      }
      if (c.step !== 'online') return;
      this.#data(frame.channelId, body);
      return;
    }
    const m = control(strict.decode(body));
    if (!isID(m?.token)) throw Error();
    if (m.type === 'probe') return this.#system(s, c, { type: 'echo', token: m.token });
    if (m.type !== 'echo') throw Error();
    if (c.probe !== m.token) return;
    clearTimeout(c.probeTimeout);
    c.probe = null;
    const ms = Math.max(1, Math.round(performance.now() - c.started));
    if (s.ticket?.v === 2 && !s.stored) {
      const record = { ticket: s.ticket, url: s.url, binding: s.binding };
      if (s.mode === 'host') {
        record.writable = s.writable === true;
        record.manage = s.manage === true;
      }
      try {
        await this.#write(record);
      } catch {
        if (valid()) this.#fail(s, '无法保存设备授权，请检查本机后重试');
        return;
      }
      if (!valid()) return;
      s.stored = true;
    }
    c.step = 'online';
    s.retries = 0;
    s.retrySince = null;
    s.until = 0;
    this.#publish('online', { ms });
    for (const [channel, payload] of c.early.splice(0)) if (valid()) this.#data(channel, payload);
  }
  #send(s, c, channel, bytes) {
    if ((s.queued || 0) >= 32) return Promise.reject(Error('中继发送队列已满'));
    const box = s.crypto;
    const valid = () =>
      s === this.#session &&
      s.conn === c &&
      s.crypto === box &&
      (c.step === 'online' || (c.step === 'checking' && channel === SYS));
    s.queued = (s.queued || 0) + 1;
    const task = s.serial
      .then(async () => {
        if (!valid()) throw Error(offline);
        const data = await box.seal(channel, bytes);
        if (!valid()) throw Error(offline);
        send(c.ws, pack(s.peer, channel, data));
      })
      .finally(() => {
        s.queued--;
      });
    s.serial = task.catch(() => {});
    return task;
  }
  async send(channel, bytes) {
    const s = this.#session;
    if (s?.conn?.step !== 'online') throw Error('请先完成配对');
    if (
      channel === SYS ||
      channel === KEYS ||
      typeof channel !== 'string' ||
      !channel ||
      utf8.encode(channel).length > 256 ||
      !(bytes instanceof Uint8Array) ||
      !bytes.length ||
      bytes.length + 66 + utf8.encode(channel).length > MAX_FRAME
    )
      throw Error('通道或数据大小无效');
    return this.#send(s, s.conn, channel, bytes.slice());
  }
}
