import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRelay } from '../server/node.js';
import { RelayClient } from '../shared/client.js';
import { SessionHost, SessionPeer } from '../shared/sessions.js';
import { PAIRING_TERM, utf8 } from '../shared/wire.js';
import { devices, phase, waitFor } from './pair.js';

function store(role) {
  let data;
  return {
    role,
    save: (record) => {
      data = structuredClone(record);
    },
    load: () => structuredClone(data),
    clear: () => {
      data = null;
    },
  };
}
async function setup(t, writable, manage = false) {
  const now = Date.now();
  const clock = { value: now };
  const key = crypto.randomUUID();
  const server = await startRelay({ key, phoneCode: true, clock: { time: () => clock.value } });
  const url = 'wss://127.0.0.1:' + server.port + '/';
  const stores = { host: store('host'), phone: store('phone') };
  const clients = [];
  const calls = [];
  const create = (role) => {
    let api;
    const ws = [];
    const client = new RelayClient({
      vault: stores[role],
      socket: (addr, protocol) => {
        const socket = new WebSocket(addr.replace('wss:', 'ws:'), protocol);
        ws.push(socket);
        return socket;
      },
      onPacket: (...args) => api.receive(...args),
    });
    api =
      role === 'host'
        ? new SessionHost(client, async (fields) => {
            calls.push(fields);
            switch (fields.op) {
              case 'list':
                return { rooms: [{ id: 'r1' }], total: 1 };
              case 'send':
                return { room: fields.room };
              default:
                return { messages: [{ text: 'read' }] };
            }
          })
        : new SessionPeer(client);
    clients.push(client);
    return { client, api, ws };
  };
  t.after(async () => {
    for (const x of clients) x.suspend();
    await server.close();
  });
  const host = create('host'),
    phone = create('phone');
  await host.client.start({ url, key, mode: 'host' });
  await phase(host.client, 'invite');
  await phone.client.start({ url, mode: 'phone', phoneCode: true, code: host.client.snapshot().code });
  await Promise.all([phase(host.client, 'verify'), phase(phone.client, 'verify')]);
  await assert.rejects(phone.api.ask('list'));
  assert.equal(calls.length, 0);
  host.api.approve(writable, manage);
  await Promise.all([phase(host.client, 'online'), phase(phone.client, 'online')]);
  assert.equal(stores.host.load().ticket.until, now + PAIRING_TERM);
  assert.equal(stores.phone.load().ticket.until, now + 30 * 86400000);
  assert.equal(JSON.stringify(stores.phone.load()).includes(key), false);
  assert.equal(JSON.stringify(stores.host.load()).includes(key), false);
  assert.equal('binding' in phone.client.snapshot(), false);
  return { host, phone, create, stores, clock, server, calls, url, key };
}

test('a delayed task from the previous pairing cannot run on the next desktop', async (t) => {
  const { host, phone, create, stores, calls, url, key } = await setup(t, true, true);
  const before = phone.api.scope();
  const first = stores.phone.load().ticket.link;
  const stale = () => before.ask('send', { room: 'r1', text: 'previous draft' });
  phone.ws.at(-1).terminate();
  await phase(host.client, 'waiting');
  await Promise.all([phase(host.client, 'online'), phase(phone.client, 'online')]);
  assert.ok((await before.ask('list')).manage);
  phone.client.disconnect();
  await phase(host.client, 'error');
  await waitFor(() => !stores.host.load() && !stores.phone.load(), 'cleared both');
  const other = create('host');
  await other.client.start({ url, mode: 'host', key });
  await phase(other.client, 'invite');
  await phone.client.start({ url, mode: 'phone', phoneCode: true, code: other.client.snapshot().code });
  await Promise.all([phase(other.client, 'verify'), phase(phone.client, 'verify')]);
  other.api.approve(true, true);
  await Promise.all([phase(other.client, 'online'), phase(phone.client, 'online')]);
  assert.notEqual(stores.phone.load().ticket.link, first);
  await assert.rejects(stale(), /配对已结束/);
  await assert.rejects(before.read('r1'), /配对已结束/);
  await assert.rejects(before.ask('upload', { room: 'r1' }), /配对已结束/);
  await phone.api.scope().ask('send', { room: 'r1', text: 'current' });
  assert.deepEqual(
    calls.map((x) => x.text || x.op),
    ['list', 'current'],
  );
});

test('a remembered pairing is exclusive across cold start, offline wait and endpoint changes', async (t) => {
  const { host, phone, stores, server } = await setup(t, true, true);
  const until = stores.phone.load().ticket.until;
  const attempt = { mode: 'phone', url: 'wss://other.invalid/', code: '100001', phoneCode: true };
  await assert.rejects(phone.client.start(attempt), /先解除/);
  assert.equal(phone.ws.length, 1);
  phone.client.suspend();
  await phase(host.client, 'waiting');
  await assert.rejects(host.client.start({ url: attempt.url, mode: 'test' }), /先解除/);
  await assert.rejects(phone.client.start(attempt), /先解除/);
  await Promise.all([phase(phone.client, 'online'), phase(host.client, 'online')]);
  assert.equal(phone.client.snapshot().pairedUntil, until);
  assert.equal(server.hub.sessions.size, 2);
  assert.equal((await phone.api.ask('list')).manage, true);
  phone.client.suspend();
  await phase(host.client, 'waiting');
  const load = stores.phone.load;
  let ready;
  stores.phone.load = () => new Promise((resolve) => (ready = () => resolve(load())));
  const restoring = phone.client.restore();
  assert.equal(phone.client.restore(), restoring);
  await assert.rejects(phone.client.start(attempt), /先解除/);
  ready();
  await restoring;
  stores.phone.load = load;
  await Promise.all([phase(phone.client, 'online'), phase(host.client, 'online')]);
  assert.equal(phone.ws.length, 3);
  assert.equal((await phone.api.ask('list')).manage, true);
});

test('a duplicate connection cannot evict either active endpoint or receive its data', async (t) => {
  const { host, phone, create, server, stores } = await setup(t, true, true);
  const original = [...server.hub.sessions.keys()];
  const rivals = [create('host'), create('phone')];
  await Promise.all(rivals.map((p) => p.client.restore()));
  await waitFor(() => rivals.every((p) => p.ws[0]?.readyState === WebSocket.CLOSED), 'occupied slots');
  for (const rival of rivals) {
    assert.equal(rival.client.snapshot().phase, 'retry');
    rival.client.suspend();
  }
  assert.equal(server.hub.sessions.size, 2);
  assert.ok(original.every((socket) => server.hub.sessions.has(socket)));
  assert.equal(host.client.snapshot().phase, 'online');
  assert.equal(phone.client.snapshot().phase, 'online');
  assert.equal(stores.host.load().ticket.link, stores.phone.load().ticket.link);
  assert.equal((await phone.api.ask('list')).manage, true);
  await assert.rejects(rivals[1].api.ask('list'), /重新连接/);
});

test('an unreadable native vault never opens a replacement socket', async () => {
  let dials = 0;
  const client = new RelayClient({
    vault: {
      role: 'phone',
      load: async () => {
        throw Error('busy');
      },
    },
    socket() {
      dials++;
    },
  });
  await assert.rejects(
    client.start({ mode: 'phone', url: 'wss://other.invalid/', code: '100002' }),
    /原配对/,
  );
  assert.equal(dials, 0);
  assert.equal(client.snapshot().phase, 'error');
});

test('standalone restart retains offline revocation and one-use code reservation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'terra-pair-'));
  const blocksFile = join(dir, 'blocks.json');
  const key = crypto.randomUUID();
  const stores = { host: store('host'), phone: store('phone') };
  const codes = ['300001', '300001', '300002'];
  const cfg = { key, blocksFile, phoneCode: true, clock: { code: () => codes.shift() } };
  let server = await startRelay(cfg);
  const port = server.port;
  const group = devices({ url: 'wss://127.0.0.1:' + port + '/', key, local: true, stores });
  t.after(async () => {
    group.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const code = await group.connect();
  group.host.approve();
  await group.online();
  group.phone.suspend();
  await phase(group.host, 'waiting');
  group.host.disconnect();
  await waitFor(() => !server.hub.sessions.size, 'host unpaired');
  await server.close();
  const content = readFileSync(blocksFile, 'utf8');
  for (const secret of [key, stores.phone.load().binding, stores.phone.load().ticket.mac])
    assert.equal(content.includes(secret), false);
  assert.ok(JSON.parse(content).every(([name]) => name !== code));
  server = await startRelay({ ...cfg, port });
  await group.phone.restore();
  await phase(group.phone, 'error');
  await group.host.start({ ...group.config, mode: 'host' });
  await phase(group.host, 'invite');
  assert.notEqual(group.host.snapshot().code, code);
  await waitFor(() => !stores.phone.load(), 'old phone grant removed');
});

test('fixed 30 days, new processes, one side absent, restored read-only grant, offline revocation', async (t) => {
  const { host, phone, create, stores, clock, server, calls } = await setup(t, false);
  const until = stores.host.load().ticket.until;
  assert.equal((await phone.api.ask('list')).writable, false);
  await assert.rejects(phone.api.ask('send', { room: 'r1', text: 'x' }), /未授权/);
  phone.client.suspend();
  await phase(host.client, 'waiting');
  host.client.suspend();
  await waitFor(() => !server.hub.sessions.size, 'suspended');
  clock.value = until - 2 * 86400000;
  const b = create('phone'),
    a = create('host');
  await b.client.restore();
  await phase(b.client, 'waiting');
  clock.value += 60001;
  for (const s of server.hub.sessions.values()) s.last = clock.value;
  server.hub.sweep();
  await a.client.restore();
  await Promise.all([phase(b.client, 'online'), phase(a.client, 'online')]);
  assert.equal(a.client.snapshot().pairedUntil, until);
  assert.equal((await b.api.ask('read', { room: 'r1' })).writable, false);
  await assert.rejects(b.api.ask('send', { room: 'r1', text: 'x' }), /未授权/);
  assert.deepEqual(
    calls.map((x) => x.op),
    ['list', 'read'],
  );
  b.client.suspend();
  await phase(a.client, 'waiting');
  a.client.disconnect();
  await waitFor(() => !server.hub.sessions.size, 'revoked');
  await b.client.restore();
  await phase(b.client, 'error');
  await waitFor(() => !stores.host.load() && !stores.phone.load(), 'forgotten');
});

test('only named fields reach the desktop, events refresh, process restarts and ticket expiry', async (t) => {
  const { host, phone, create, stores, clock, server, calls } = await setup(t, true);
  const id = crypto.randomUUID();
  await phone.api.ask(
    'send',
    { room: 'r1', type: 'dispatch', cwd: '/', text: 'hi', source: 'elsewhere' },
    id,
  );
  assert.deepEqual(calls, [{ op: 'send', new: false, room: 'r1', text: 'hi', request: id }]);
  await assert.rejects(phone.api.ask('dispatch', { room: 'r1' }), /未授权/);
  await phone.client.send('other', utf8.encode('ignored'));
  assert.equal(calls.length, 1);
  let n = 0;
  phone.api.subscribe(() => ++n);
  for (let i = 0; i < 6; i++) host.api.changed();
  await waitFor(() => n === 1, 'refresh');
  phone.ws.at(-1).terminate();
  await phase(host.client, 'waiting');
  await phase(phone.client, 'online');
  await phase(host.client, 'online');
  await phone.api.ask('list');
  host.client.suspend();
  await phase(phone.client, 'waiting');
  const again = create('host');
  await again.client.restore();
  await phase(again.client, 'online');
  await phase(phone.client, 'online');
  assert.equal((await phone.api.ask('list')).writable, true);
  clock.value = stores.host.load().ticket.until;
  server.hub.sweep();
  await phase(again.client, 'error');
  await phase(phone.client, 'error');
  await waitFor(() => !stores.host.load() && !stores.phone.load(), 'expired credentials deleted');
});

test('an expired local grant is deleted without creating a socket', async (t) => {
  const { host, phone, stores, create } = await setup(t, false);
  host.client.suspend();
  phone.client.suspend();
  const rec = stores.phone.load();
  rec.ticket.until = Date.now() - 1;
  stores.phone.save(rec);
  const p = create('phone');
  assert.equal(await p.client.restore(), false);
  assert.equal(p.ws.length, 0);
  await assert.rejects(p.api.ask('list'));
  await waitFor(() => !stores.phone.load(), 'stale credential removed');
});

test('a text-only pairing cannot be upgraded by the peer or a restart', async (t) => {
  const { phone, host, calls, create, stores } = await setup(t, true);
  assert.equal(stores.host.load().manage, false);
  const id = crypto.randomUUID();
  for (const op of [
    'settings',
    'taskMessage',
    'upload',
    'respond',
    'retry',
    'taskAction',
    'seen',
    'stop',
    'media',
    'question',
    'setup',
    'rename',
    'pin',
  ]) {
    await assert.rejects(
      phone.api.ask(op, {
        manage: true,
        writable: true,
        room: 'r1',
        id,
        task: 'child',
        allow: true,
        at: 123,
        pinned: true,
        title: 'test',
        turn: 'other',
        expected: 'tag',
        settings: {},
      }),
      /未授权/,
    );
  }
  await assert.rejects(
    phone.api.ask('send', { room: 'r1', text: 'abc', manage: true, attachments: [id] }),
    /未授权/,
  );
  assert.equal(calls.length, 0);
  const record = stores.host.load();
  delete record.manage;
  stores.host.save(record);
  host.client.suspend();
  await phase(phone.client, 'waiting');
  const again = create('host');
  await again.client.restore();
  await phase(again.client, 'online');
  await phase(phone.client, 'online');
  const latest = await phone.api.ask('read', { room: 'r1', manage: true, open: true });
  assert.equal(latest.manage, false);
  assert.equal(calls.at(-1).manage, undefined);
  await assert.rejects(phone.api.ask('stop', { room: 'r1', turn: 'value' }), /未授权/);
});
test('control grant only forwards typed controls and complete, room-bound attachment bytes', async (t) => {
  const { phone, host, calls, stores, create } = await setup(t, true, true);
  const { CHUNK } = await import('../shared/uploads.js');
  assert.equal(stores.host.load().manage, true);
  const id = crypto.randomUUID();
  const room = 'r1';
  const settings = { model: 'plus', effort: 'low', fast: true };
  const state = await phone.api.ask('settings', {
    room,
    settings: { ...settings, launch: 'x' },
    type: 'create',
    cwd: '/',
    expected: 'old',
  });
  assert.equal(state.manage, true);
  assert.deepEqual(calls[0].settings, settings);
  assert.equal(calls[0].cwd, undefined);
  assert.equal(calls[0].type, undefined);
  const data = Buffer.alloc(CHUNK + 7, 105);
  const first = {
    id,
    room,
    name: 'a.png',
    total: data.length,
    offset: 0,
    chunk: data.subarray(0, CHUNK).toString('base64'),
  };
  const last = { ...first, offset: CHUNK, chunk: data.subarray(CHUNK).toString('base64') };
  const send = { room, attachments: [id], text: '', files: ['wrong'] };
  await assert.rejects(phone.api.ask('upload', { ...first, name: '../a.png' }), /未授权/);
  await phone.api.ask('upload', last);
  await assert.rejects(phone.api.ask('send', send), /尚未传完/);
  await assert.rejects(phone.api.ask('upload', { ...first, room: 'r2' }), /不一致/);
  await phone.api.ask('upload', first);
  await phone.api.ask('upload', first);
  await assert.rejects(phone.api.ask('send', { ...send, room: 'r2' }), /尚未传完/);
  const key = crypto.randomUUID();
  await phone.api.ask('send', send, key);
  await phone.api.ask('send', send, key);
  assert.equal(calls.length, 2);
  assert.equal(calls.at(-1).files, undefined);
  assert.equal(calls.at(-1).uploads.length, 1);
  assert.ok(data.equals(Buffer.from(calls.at(-1).uploads[0].data, 'base64')));
  await assert.rejects(phone.api.ask('send', { ...send, text: 'mismatch' }, key), /不一致/);
  host.client.suspend();
  await phase(phone.client, 'waiting');
  const again = create('host');
  await again.client.restore();
  await phase(again.client, 'online');
  await phase(phone.client, 'online');
  const result = await phone.api.ask('read', { room, open: true });
  assert.equal(result.manage, true);
  assert.equal(calls.at(-1).manage, true);
  assert.equal(calls.at(-1).open, true);
});

test('live pages patch streaming text, remove stale fields and recover after a lost frame', async () => {
  const sent = [];
  let online;
  const transport = {
    snapshot: () => ({ phase: 'online' }),
    subscribe: (f) => {
      online = f;
    },
    send: async (channel, bytes) => {
      sent.push(bytes.length);
      peer.receive(channel, bytes);
    },
  };
  const question = { id: 'question-for-old-page' };
  const rows = Array.from({ length: 32 }, (_, i) => ({ id: 'row' + i, text: 'a'.repeat(1400) }));
  let page = {
    room: { id: 'r1' },
    messages: rows,
    questions: [question],
    controls: { settings: { effort: 'low' } },
  };
  const host = new SessionHost(transport, async () => structuredClone(page));
  const phoneTransport = {
    subscribe: (f) => f({ phase: 'online' }),
    send: (...args) => host.receive(...args),
  };
  const peer = new SessionPeer(phoneTransport);
  online({ phase: 'online', pairedUntil: Date.now() + 30000, manage: true, writable: true });
  const first = await peer.read('r1', true);
  assert.equal(first.messages.length, 32);
  const next = await peer.read('r1');
  assert.equal(next.questions[0].id, question.id);
  assert.ok(sent[1] < sent[0] * 0.01);
  delete page.questions;
  page.messages = [...rows.slice(1), { id: 'answer', text: 'partial' }];
  const b = await peer.read('r1');
  assert.equal(b.messages[0].id, 'row1');
  assert.equal(b.messages.at(-1).text, 'partial');
  assert.equal(b.questions, undefined);
  assert.ok(sent.at(-1) < 1000);
  page.messages.at(-1).text = 'complete';
  page.controls.settings.effort = 'high';
  const updated = await peer.read('r1');
  assert.equal(updated.messages.at(-1).text, 'complete');
  assert.equal(updated.controls.settings.effort, 'high');
  const stale = await peer.ask('read', { room: 'r1', basis: first.revision });
  assert.equal(stale.delta, undefined);
  assert.equal(stale.messages.at(-1).text, 'complete');
  page = { room: { id: 'r2' }, messages: [] };
  const other = await peer.read('r2');
  assert.equal(other.messages.length, 0);
  assert.equal(other.controls, undefined);
});

test('weekly quota and empty conversation creation require desktop control and a valid setup', async (t) => {
  const { phone, calls } = await setup(t, true, true);
  const fields = {
    source: 'wcodex',
    workspace: 'home',
    settings: { model: 'test', effort: 'high', fast: true },
  };
  await phone.api.ask('quota', { room: '', refresh: true, source: 'ignored', type: 'boot' });
  assert.deepEqual(calls.at(-1), { op: 'quota', room: '', manage: true, refresh: true });
  await phone.api.ask('setup', { room: '', creating: true, open: true });
  assert.equal(calls.at(-1).creating, true);
  const id = crypto.randomUUID();
  await phone.api.ask('create', { room: '', setup: { ...fields, path: '/ignored' }, text: 'ignored' }, id);
  assert.deepEqual(calls.at(-1), { op: 'create', request: id, room: '', manage: true, setup: fields });
  const count = calls.length;
  for (const patch of [{ workspace: '/tmp' }, { source: 'unknown' }, { settings: { fast: 'true' } }])
    await assert.rejects(phone.api.ask('create', { room: '', setup: { ...fields, ...patch } }), /未授权/);
  for (const op of ['quota', 'create'])
    await assert.rejects(phone.api.ask(op, { room: 'r1', setup: fields }), /未授权/);
  assert.equal(calls.length, count);
});

test('read and text grants cannot request quota or create empty conversations', async (t) => {
  for (const writable of [false, true]) {
    const { phone, calls } = await setup(t, writable);
    const count = calls.length;
    for (const op of ['quota', 'create', 'setup'])
      await assert.rejects(
        phone.api.ask(op, {
          room: '',
          manage: true,
          writable: true,
          refresh: true,
          setup: { source: 'codex', workspace: 'home', settings: {} },
        }),
        /未授权/,
      );
    assert.equal(calls.length, count);
  }
});

test('chat rename and deletion require management and an explicit delete confirmation', async (t) => {
  const target = { room: 'r1', title: 'Original name', at: Date.now(), confirmed: true };
  for (const writable of [false, true]) {
    const { phone, calls } = await setup(t, writable, false);
    for (const op of ['rename', 'delete'])
      await assert.rejects(phone.api.ask(op, { ...target, manage: true }), /未授权/);
    assert.equal(calls.length, 0);
  }
  const { phone, calls } = await setup(t, true, true);
  await assert.rejects(phone.api.ask('delete', { ...target, confirmed: false }), /未授权/);
  await assert.rejects(phone.api.ask('delete', { ...target, at: 0 }), /未授权/);
  await phone.api.ask('rename', { room: target.room, title: '  New name ' });
  await phone.api.ask('delete', { ...target, title: 'New name', unrelated: true });
  assert.deepEqual(
    calls.map((m) => m.op),
    ['rename', 'delete'],
  );
  assert.equal(calls[0].title, 'New name');
  assert.equal(calls[1].manage, true);
  assert.equal(calls[1].confirmed, true);
  assert.equal(calls[1].unrelated, undefined);
});
