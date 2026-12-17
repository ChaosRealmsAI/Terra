import { RelayClient } from './client.js';
import { isID, strict, utf8 } from './wire.js';

// The desktop is authoritative for this one conversation. No frame is an AI
// input, tool request, filename, URL or HTML. The relay only forwards bytes.
export const INBOX = 'terra/inbox/v1';
export const LIMIT = 2000;
const valid = (s) => typeof s === 'string' && s.length <= LIMIT && s.trim().length > 0;
const empty = () => ({ items: [], unread: 0 });
const retained = new Set(['checking', 'online', 'waiting', 'retry']);

export class Inbox {
  #desktop;
  #online = false;
  #open = false;
  #store = empty();
  #listeners = new Set();
  #timers = new Map();
  #recent = new Set();
  #counter = 0;
  constructor(role, options = {}) {
    if (!['host', 'phone'].includes(role)) throw Error('未知设备');
    this.#desktop = role === 'host';
    this.relay = new RelayClient({
      ...options,
      onPacket: (channel, data) =>
        channel === INBOX ? this.#receive(channel, data) : options.onPacket?.(channel, data),
    });
    this.relay.subscribe(({ phase }) => {
      const before = this.#online;
      this.#online = phase === 'online';
      if (!this.#online) this.#stopTimers();
      if (!retained.has(phase)) {
        this.#recent.clear();
        this.#counter = 0;
        if (this.#store.items.length) this.#publish(empty());
      } else if (this.#online && !before) {
        // The other side may still be checking the secure channel. A ready
        // exchange and idempotent IDs cover either order of reconnection.
        this.#write({ type: 'ready' });
        this.#resume();
      }
    });
  }

  snapshot = () => this.#store;
  subscribe = (fn) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };
  #publish(value) {
    this.#store = value;
    for (const listener of this.#listeners) listener(value);
  }
  visible(open) {
    this.#open = open;
    if (open && this.#store.unread) this.#publish({ ...this.#store, unread: 0 });
  }
  #stopTimers() {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }
  #write(data, onError = () => {}) {
    this.relay.send(INBOX, utf8.encode(JSON.stringify(data))).catch(onError);
  }
  #append(row) {
    const items = [...this.#store.items, row];
    if (items.length > 100) {
      const i = items.findIndex((r) => r.status !== 'sending');
      if (i >= 0) items.splice(i, 1);
    }
    this.#publish({
      items,
      unread: !row.mine && !this.#open ? Math.min(100, this.#store.unread + 1) : this.#store.unread,
    });
  }
  #status(id, status, seq) {
    const row = this.#store.items.find((r) => r.id === id && r.mine);
    if (!row || row.status === 'delivered') return;
    clearTimeout(this.#timers.get(id));
    this.#timers.delete(id);
    const items = this.#store.items.map((r) => (r === row ? { ...row, status, seq: seq ?? row.seq } : r));
    this.#publish({ ...this.#store, items });
  }
  #transmit(row) {
    const { id, text, seq } = row;
    clearTimeout(this.#timers.get(id));
    const timeout = () => {
      if (this.#timers.get(id) === timer && this.#online) this.#status(id, 'failed');
    };
    const timer = setTimeout(timeout, 10000);
    this.#timers.set(id, timer);
    this.#write({ type: this.#desktop ? 'entry' : 'submit', id, text, seq }, timeout);
  }
  #resume() {
    for (const row of this.#store.items) {
      if (row.status === 'sending') this.#transmit(row);
    }
  }
  send(value) {
    if (!this.#online) throw Error('请等设备重新连接');
    if (!valid(value)) throw Error('请输入 1 至 2000 个字符');
    if (this.#store.items.filter((r) => r.status === 'sending').length >= 8)
      throw Error('正在等待回执，请稍后发送');
    const row = {
      id: crypto.randomUUID(),
      text: value.trim(),
      mine: true,
      at: Date.now(),
      status: 'sending',
      seq: this.#desktop ? ++this.#counter : undefined,
    };
    this.#append(row);
    this.#transmit(row);
    return row.id;
  }
  retry(id) {
    const row = this.#store.items.find((r) => r.id === id && r.status === 'failed');
    if (!row || !this.#online || this.#timers.size >= 8) return;
    this.#status(id, 'sending');
    this.#transmit(row);
  }
  #receive(channel, data) {
    if (channel !== INBOX || !this.#online || data.length > 12500) return;
    let m;
    try {
      m = JSON.parse(strict.decode(data));
    } catch {
      return;
    }
    if (m?.type === 'ready') return this.#resume();
    if (!isID(m?.id)) return;
    const { type, id, text, seq } = m;
    const existing = this.#store.items.find((r) => r.id === id);
    if (type === (this.#desktop ? 'receipt' : 'accepted')) {
      if (!existing?.mine || !Number.isSafeInteger(seq) || seq < 1) return;
      if (this.#desktop && seq !== existing.seq) return;
      this.#status(id, 'delivered', seq);
      return;
    }
    if (type !== (this.#desktop ? 'submit' : 'entry') || !valid(text)) return;
    if (!this.#desktop && (!Number.isSafeInteger(seq) || seq < 1)) return;
    if (existing && (existing.mine || existing.text !== text || (!this.#desktop && existing.seq !== seq)))
      return;
    if (!existing && this.#recent.has(id)) return;
    const order = existing?.seq ?? (this.#desktop ? ++this.#counter : seq);
    if (!existing) {
      this.#recent.add(id);
      if (this.#recent.size > 512) this.#recent.delete(this.#recent.values().next().value);
      this.#append({ id, mine: false, text, at: Date.now(), seq: order });
    }
    this.#write({ type: this.#desktop ? 'accepted' : 'receipt', id, seq: order });
  }
}

export function stamp(row) {
  const date = new Date(row.at);
  const time = [date.getHours(), date.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
  return (
    time + (row.mine ? ' · ' + { sending: '发送中', delivered: '已送达', failed: '未确认' }[row.status] : '')
  );
}
