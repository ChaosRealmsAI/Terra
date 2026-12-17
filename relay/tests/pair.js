import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { RelayClient } from '../shared/client.js';

export async function waitFor(check, label) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > 6000) throw Error('Timed out waiting for ' + label);
    await delay(12);
  }
}
export const phase = (c, name) => waitFor(() => c.snapshot().phase === name, name);
export function devices({ url, key, ca, local = false, stores }) {
  const clients = [],
    config = { key, url };
  const make = (role) => {
    const sockets = [],
      received = [],
      trace = [];
    const client = new RelayClient({
      vault: stores?.[role],
      socket(address, protocol) {
        const target = local ? address.replace('wss://127.0.0.1:', 'ws://127.0.0.1:') : address;
        const socket = new WebSocket(target, protocol, {
          ca,
          origin: 'tauri://localhost',
          perMessageDeflate: false,
        });
        sockets.push(socket);
        return socket;
      },
      onPacket: (channel, bytes) => received.push({ channel, text: new TextDecoder().decode(bytes) }),
    });
    client.subscribe((view) => trace.push(view.phase));
    Object.assign(client, { sockets, received, trace });
    clients.push(client);
    return client;
  };
  const host = make('host'),
    phone = make('phone');
  async function connect() {
    await host.start({ ...config, mode: 'host' });
    await phase(host, 'invite');
    const code = host.snapshot().code;
    assert.match(code, /^\d{6}$/);
    await phone.start({ ...config, mode: 'phone', code });
    await Promise.all([phase(host, 'verify'), phase(phone, 'verify')]);
    assert.equal(host.snapshot().fingerprint, phone.snapshot().fingerprint);
    assert.match(host.snapshot().fingerprint, /^[0-9A-F]{4}( [0-9A-F]{4}){3}$/);
    return code;
  }
  async function online() {
    await waitFor(
      () => host.snapshot().phase === 'online' && phone.snapshot().phase === 'online',
      'both online',
    );
    assert.ok(host.snapshot().ms >= 1 && phone.snapshot().ms >= 1);
  }
  async function message(a, b, value) {
    const channel = 'check/β';
    const count = b.received.length;
    await a.send(channel, new TextEncoder().encode(value));
    await waitFor(() => b.received.length === count + 1, 'delivery');
    assert.deepEqual(b.received.at(-1), { channel, text: value });
  }
  async function recover() {
    const before = phone.trace.length;
    phone.sockets.at(-1).terminate();
    await waitFor(() => phone.trace.slice(before).includes('retry'), 'retry');
    await online();
    await message(phone, host, 'after resume');
  }
  return {
    host,
    phone,
    connect,
    online,
    message,
    recover,
    config,
    make,
    close: () => clients.forEach((c) => c.disconnect()),
  };
}
