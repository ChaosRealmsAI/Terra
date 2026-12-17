import { Uploads, uploadRequest, MAX_FILES } from './uploads.js';
import { isID, strict, utf8 } from './wire.js';

const CHANNEL = 'terra/conversations/v1';
const attached = (phase) => ['online', 'retry', 'waiting', 'checking'].includes(phase);
function decode(bytes, max) {
  if (!bytes?.length || bytes.length > max) return;
  try {
    return JSON.parse(strict.decode(bytes));
  } catch {
    return null;
  }
}
function write(relay, packet) {
  return relay.send(CHANNEL, utf8.encode(JSON.stringify(packet)));
}

// Only the last open conversation is retained. Clients identify the exact
// snapshot they received. A missed ACK, changed room or new host falls back
// to a full page. History paging never changes the live baseline.
function livePage(grant, m, result) {
  const prior = grant.page;
  // The native adapter may reuse arrays as more text arrives. Never compare
  // against a moving reference that already contains the latest messages.
  grant.page = { room: m.room, revision: m.request, data: structuredClone(result) };
  if (!prior || prior.room !== m.room || m.basis !== prior.revision)
    return { ...result, revision: m.request };
  const delta = {};
  const old = prior.data;
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const [key, value] of Object.entries(result)) {
    if (equal(value, old[key])) continue;
    if (key === 'messages' && Array.isArray(old.messages)) {
      const indices = new Map(old.messages.map((row, i) => [row.id, i]));
      delta[key] = value.map((row) => {
        const i = indices.get(row.id);
        return i !== undefined && equal(row, old.messages[i]) ? i : row;
      });
    } else delta[key] = value;
  }
  return { delta, revision: m.request, removed: Object.keys(old).filter((k) => !(k in result)) };
}

// Rebuild every request. Capability flags come from the desktop's local grant,
// never from the linked device. Legacy send grants stay text-only.
const short = (s, n = 128) => typeof s === 'string' && s.length <= n && !s.includes('\0');
const natural = (n) => (Number.isSafeInteger(n) && n > 0 ? n : 0);
const fileIds = (ids) =>
  Array.isArray(ids) &&
  ids.length &&
  ids.length <= MAX_FILES &&
  ids.every(isID) &&
  new Set(ids).size === ids.length;
function settings(s) {
  if (
    !s ||
    typeof s !== 'object' ||
    Array.isArray(s) ||
    !short(s.model ?? '') ||
    !short(s.effort ?? '') ||
    (s.fast != null && typeof s.fast !== 'boolean')
  )
    return;
  return { model: s.model ?? '', effort: s.effort ?? '', fast: s.fast ?? null };
}
const source = (s) => ['codex', 'wcodex'].includes(s);
const workspace = (id) => id === 'home' || isID(id);
function setup(value) {
  const config = settings(value?.settings);
  if (config && workspace(value.workspace) && source(value.source))
    return { source: value.source, workspace: value.workspace, settings: config };
}
function request(m, { writable, manage }) {
  const { room, op, request, id } = m;
  if (op === 'list') return { op, offset: natural(m.offset) };
  if (!short(room)) return;
  const path = { op, room };
  if (op === 'read' && room) {
    const args = { ...path, before: natural(m.before) };
    if (manage) {
      args.manage = true;
      if (m.open === true) args.open = true;
    }
    return args;
  }
  if (op === 'message' && room && short(id, 512) && id) return { ...path, id, offset: natural(m.offset) };
  if (op === 'tasks' && room) return { ...path, offset: natural(m.offset) };
  if (op === 'send' && writable && (room || m.new === true) && short(m.text, 16000)) {
    const args = { ...path, new: !room, request, text: m.text };
    if (m.attachments !== undefined) {
      if (!manage || !fileIds(m.attachments)) return;
      args.attachments = m.attachments;
    }
    if (!m.text.trim() && !args.attachments) return;
    if (m.setup !== undefined) {
      const config = setup(m.setup);
      if (room || !manage || !config) return;
      args.setup = config;
    }
    if (m.expected !== undefined) {
      if (!manage || !short(m.expected)) return;
      args.expected = m.expected;
    }
    if (manage) args.manage = true;
    return args;
  }
  if (!manage) return;
  if (op === 'upload') return uploadRequest(m);
  if (op === 'discard' && fileIds(m.attachments)) return { ...path, attachments: m.attachments };
  const base = { ...path, manage: true };
  if (op === 'quota' && !room) return { ...base, refresh: m.refresh === true };
  if (op === 'create' && !room) {
    const config = setup(m.setup);
    if (config) return { ...base, request, setup: config };
    return;
  }
  if (op === 'setup' && !room && (!m.source || source(m.source)) && (!m.workspace || workspace(m.workspace)))
    return {
      ...base,
      source: m.source || '',
      workspace: m.workspace || '',
      open: m.open === true,
      ...(m.creating === true && { creating: true }),
    };
  if (!room) return;
  if (op === 'media' && isID(id)) return { ...base, id, offset: natural(m.offset) };
  if (op === 'question' && isID(id)) return { ...base, id };
  if (op === 'taskMessage' && short(m.task) && m.task && short(id, 512) && id)
    return { ...base, task: m.task, id, offset: natural(m.offset) };
  if (op === 'task' && short(id) && id && ['ai', 'job', 'monitor', 'timer'].includes(m.kind))
    return { ...base, kind: m.kind, id, before: natural(m.before) };
  const action = { ...base, request };
  if (op === 'settings' && settings(m.settings) && short(m.expected) && m.expected)
    return { ...action, settings: settings(m.settings), expected: m.expected };
  if (op === 'seen' && natural(m.at)) return { ...base, at: m.at };
  if (op === 'pin' && typeof m.pinned === 'boolean') return { ...action, pinned: m.pinned };
  if (op === 'rename' && short(m.title, 136) && m.title.trim()) return { ...action, title: m.title.trim() };
  if (op === 'delete' && m.confirmed === true && natural(m.at) && short(m.title, 160))
    return { ...action, confirmed: true, at: m.at, title: m.title };
  if (op === 'stop' && short(m.turn) && m.turn) return { ...action, turn: m.turn };
  if (op === 'retry' && isID(id)) return { ...action, id };
  if (op === 'respond' && isID(id) && typeof m.allow === 'boolean') {
    const answers = m.answers ?? {};
    if (
      Array.isArray(answers) ||
      typeof answers !== 'object' ||
      Object.keys(answers).length > 32 ||
      !Object.entries(answers).every(([k, v]) => short(k, 256) && short(v, 4096))
    )
      return;
    return { ...action, id, allow: m.allow, answers };
  }
  if (
    op === 'taskAction' &&
    short(id) &&
    id &&
    ['ai', 'job', 'monitor', 'timer'].includes(m.kind) &&
    ['stop', 'pause', 'resume', 'cancel', 'continue'].includes(m.action)
  )
    return {
      ...action,
      kind: m.kind,
      id,
      action: m.action,
      turn: short(m.turn) ? m.turn : '',
      text: m.action === 'continue' && short(m.text, 16000) ? m.text : '',
    };
}

const safeErrors = new Set([
  '附件缓存已满，请稍后重试',
  '附件分片不一致',
  '附件尚未传完，请重新发送',
  '重复请求内容不一致',
  '本轮结束后可修改参数',
  '电脑上的参数已变更，请确认后重试',
  '当前模型不可用',
  '当前模型不支持此推理强度',
  '当前模型不支持 Fast',
  '请求已经处理',
  '请在电脑上处理这项请求',
  '该轮次已结束或已切换',
  '任务已结束',
  '图片格式需为 PNG、JPEG、WebP 或 GIF',
  '请使用 UTF-8 编码的 HTML',
  '消息格式或长度不正确',
  '会话不存在',
  '会话标题无效',
  '会话已更新，请重新确认删除',
  '请先停止会话和后台任务，再删除',
  '无法删除会话',
  '工作目录已不可用',
  '请在电脑上确认当前登录状态',
  '此会话不允许手机续聊',
  '请先回答全部问题',
  '找不到定时任务',
  '该定时任务已结束',
  '没有可停止的轮次',
  '附件内容不完整',
]);

export class SessionHost {
  #relay;
  #dispatch;
  #grant;
  #refresh;
  #pending = 0;
  #last = 0;
  #burst = 0;
  constructor(relay, dispatch) {
    this.#relay = relay;
    this.#dispatch = dispatch;
    relay.subscribe(({ phase, pairedUntil, writable, manage }) => {
      if (attached(phase) && pairedUntil && !this.#grant)
        this.#grant = {
          writable: writable === true,
          manage: writable === true && manage === true,
          files: new Uploads(),
        };
      if (!attached(phase) && !['verify', 'confirming'].includes(phase)) {
        this.#grant?.files.clear();
        this.#grant = null;
        this.#last = 0;
        this.#burst = 0;
        clearTimeout(this.#refresh);
        this.#refresh = null;
      }
    });
  }
  approve(writable, manage = false) {
    if (this.#relay.snapshot().phase !== 'verify') return;
    this.#grant = { writable: !!writable, manage: !!writable && !!manage, files: new Uploads() };
    this.#relay.approve({ writable: this.#grant.writable, manage: this.#grant.manage });
  }
  changed() {
    if (!this.#grant || this.#refresh || this.#relay.snapshot().phase !== 'online') return;
    this.#refresh = setTimeout(() => {
      this.#refresh = null;
      if (this.#grant && this.#relay.snapshot().phase === 'online')
        write(this.#relay, { op: 'changed' }).catch(() => {});
    }, 350);
  }
  async receive(channel, bytes) {
    const grant = this.#grant;
    if (channel !== CHANNEL || !grant || this.#relay.snapshot().phase !== 'online') return;
    const m = decode(bytes, 124 * 1024);
    if (!isID(m?.request)) return;
    const safe = request(m, grant);
    const reply = (data) => {
      if (this.#grant !== grant || this.#relay.snapshot().phase !== 'online') return;
      return write(this.#relay, {
        request: m.request,
        writable: grant.writable,
        manage: grant.manage,
        ...data,
      }).catch(() => {});
    };
    if (!safe) return reply({ error: '电脑未授权此操作' });
    const now = Date.now();
    if (now - this.#last > 1000) {
      this.#last = now;
      this.#burst = 0;
    }
    if (this.#pending >= 6 || ++this.#burst > 16) return reply({ error: '请求过于频繁，请稍后再试' });
    this.#pending++;
    try {
      let result;
      if (safe.op === 'upload') result = grant.files.put(safe);
      else if (safe.op === 'discard') result = grant.files.drop(safe.room, safe.attachments);
      else if (safe.op === 'send' && safe.attachments)
        result = await grant.files.submit(safe, this.#dispatch);
      else result = await this.#dispatch(safe);
      if (safe.op === 'delete' && grant.page?.room === safe.room) grant.page = null;
      if (result && safe.op === 'read' && !safe.before && (m.basis === '' || isID(m.basis)))
        result = livePage(grant, m, result);
      if (!result || utf8.encode(JSON.stringify(result)).length > 124 * 1024)
        return reply({ error: '请在电脑上查看这部分内容' });
      return reply({ data: result });
    } catch (e) {
      const error = typeof e === 'string' ? e : e?.message;
      if (error === '会话不存在' && grant.page?.room === safe.room) grant.page = null;
      if (safeErrors.has(error)) return reply({ error });
      if (safe.op === 'send') return reply({ error: '电脑未确认发送，请检查会话或重试' });
      return reply({ error: safe.request ? '操作未完成，请刷新会话后重试' : '无法读取电脑会话，请刷新' });
    } finally {
      this.#pending--;
    }
  }
}

export class SessionPeer {
  #relay;
  #page;
  #epoch = 0;
  #requests = new Map();
  #listeners = new Set();
  #online = false;
  constructor(relay) {
    this.#relay = relay;
    relay.subscribe(({ phase }) => {
      if (phase === 'online' && !this.#online) {
        this.#online = true;
        for (const row of this.#requests.values()) this.#send(row);
        this.#notify();
      } else if (phase !== 'online') {
        this.#online = false;
        this.#page = null;
        if (!attached(phase)) this.#epoch++;
        for (const [id, row] of this.#requests) {
          clearTimeout(row.timer);
          if (!attached(phase)) {
            this.#requests.delete(id);
            row.reject(Error('配对已结束'));
          }
        }
      }
    });
  }
  get epoch() {
    return this.#epoch;
  }
  // A component can still have async work pending after it unmounts.
  // A network retry keeps the same scope, a different pairing never does.
  scope() {
    const epoch = this.#epoch;
    const guard =
      (fn) =>
      (...args) =>
        epoch === this.#epoch ? fn(...args) : Promise.reject(Error('配对已结束'));
    return {
      ask: guard(this.ask.bind(this)),
      read: guard(this.read.bind(this)),
      subscribe: (fn) =>
        this.subscribe(() => {
          if (epoch === this.#epoch) fn();
        }),
    };
  }
  subscribe = (fn) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };
  #notify() {
    for (const fn of this.#listeners) fn();
  }
  async read(room, open = false) {
    const epoch = this.#epoch;
    const previous = this.#page?.room.id === room ? this.#page : null;
    const payload = await this.ask('read', { room, open, basis: previous?.revision || '' });
    if (epoch !== this.#epoch) throw Error('配对已结束');
    let result = payload;
    if (payload.delta) {
      if (!previous) throw Error('会话已变更，请刷新');
      const { delta, removed, ...flags } = payload;
      result = { ...previous, ...delta, ...flags };
      for (const field of removed) delete result[field];
      if (delta.messages)
        result.messages = delta.messages.map((row) => (Number.isInteger(row) ? previous.messages[row] : row));
    }
    if (result.room?.id !== room || !Array.isArray(result.messages) || result.messages.some((m) => !m?.id)) {
      this.#page = null;
      throw Error('会话数据异常，请刷新');
    }
    this.#page = result;
    return { ...result };
  }
  #send(row) {
    const id = row.m.request;
    clearTimeout(row.timer);
    const fail = () => {
      if (!this.#online || this.#requests.get(id) !== row || timer !== row.timer) return;
      if (++row.tries < 2) return this.#send(row);
      this.#requests.delete(id);
      row.reject(Error('电脑响应超时，请重试'));
    };
    const timer = (row.timer = setTimeout(fail, 10000));
    write(this.#relay, row.m).catch(fail);
  }
  ask(op, args = {}, id = crypto.randomUUID()) {
    if (!this.#online) return Promise.reject(Error('等待电脑重新连接'));
    if (utf8.encode(JSON.stringify({ ...args, op, request: id })).length > 124 * 1024)
      return Promise.reject(Error('内容太长，请拆分后发送'));
    if (this.#requests.size >= 8 || this.#requests.has(id)) return Promise.reject(Error('请等待电脑响应'));
    return new Promise((resolve, reject) => {
      const row = { m: { ...args, op, request: id }, tries: 0, resolve, reject };
      this.#requests.set(id, row);
      this.#send(row);
    });
  }
  receive(channel, bytes) {
    if (channel !== CHANNEL || !this.#online) return;
    const m = decode(bytes, 128 * 1024);
    if (m?.op === 'changed') return this.#notify();
    const row = this.#requests.get(m?.request);
    if (!row) return;
    clearTimeout(row.timer);
    this.#requests.delete(m.request);
    if (
      (m.error === '会话不存在' || (!m.error && row.m.op === 'delete')) &&
      row.m.room === this.#page?.room.id
    )
      this.#page = null;
    if (m.error || !m.data || typeof m.data !== 'object')
      row.reject(Error(typeof m.error === 'string' ? m.error.slice(0, 120) : '会话数据异常'));
    else
      row.resolve({
        ...m.data,
        writable: m.writable === true,
        manage: m.manage === true && m.writable === true,
      });
  }
}
