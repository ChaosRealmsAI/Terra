import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRelay } from '../server/node.js';
import { devices, phase, waitFor } from './pair.js';

async function fixture(t, { tls, clock, phoneCode = false } = {}) {
  const key = crypto.randomUUID();
  const server = await startRelay({ key, clock, tls, phoneCode, path: '/custom/path' });
  const group = devices({
    key,
    url: 'wss://127.0.0.1:' + server.port + '/custom/path',
    ca: tls?.cert,
    local: !tls,
  });
  t.after(async () => {
    group.close();
    await server.close();
  });
  return { ...group, hub: server.hub };
}

test('phone-only invites are opt-in, rate limited, require desktop approval and cannot create hosts', async (t) => {
  const strict = await fixture(t);
  await strict.phone.start({ url: strict.config.url, mode: 'phone', phoneCode: true, code: '000001' });
  await phase(strict.phone, 'error');
  assert.match(strict.phone.snapshot().message, /电脑端/);
  const { host, phone, config, recover, online, message, make } = await fixture(t, { phoneCode: true });
  const guest = { url: config.url, phoneCode: true };
  await phone.start({ ...guest, mode: 'test' });
  await phase(phone, 'tested');
  assert.equal(phone.snapshot().reachable, true);
  await phone.start({ ...guest, mode: 'host' });
  await phase(phone, 'error');
  await host.start({ ...config, mode: 'host' });
  await phase(host, 'invite');
  const wrong = host.snapshot().code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 8; i++) {
    await phone.start({ ...guest, mode: 'phone', code: wrong });
    await phase(phone, 'error');
  }
  await phase(host, 'error');
  assert.match(host.snapshot().message, /次数过多/);
  await host.start({ ...config, mode: 'host' });
  await phase(host, 'invite');
  const code = host.snapshot().code;
  await phone.start({ ...guest, mode: 'phone', code });
  await Promise.all([phase(host, 'verify'), phase(phone, 'verify')]);
  assert.equal(phone.snapshot().fingerprint, host.snapshot().fingerprint);
  await assert.rejects(phone.send('chat', new Uint8Array([1])));
  const twin = make();
  await twin.start({ ...guest, mode: 'phone', code });
  await phase(twin, 'error');
  host.approve();
  await online();
  await message(phone, host, '仅用配对码');
  await recover();
});

test('real TLS, explicit approval, encrypted traffic both ways, no replay after reconnect', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'terra-local-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      '/CN=localhost',
      '-days',
      '1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      'test.key',
      '-out',
      'test.crt',
    ],
    { cwd, stdio: 'ignore' },
  );
  const tls = { cert: readFileSync(join(cwd, 'test.crt')), key: readFileSync(join(cwd, 'test.key')) };
  const { hub, host, phone, connect, online, message, recover, make, config } = await fixture(t, { tls });
  const code = await connect();
  await assert.rejects(phone.send('demo', new Uint8Array([1])));
  const extra = make();
  await extra.start({ ...config, mode: 'phone', code });
  await phase(extra, 'error');
  assert.match(extra.snapshot().message, /配对码/);
  host.approve();
  await online();
  const sample = crypto.randomUUID();
  const frames = [];
  for (const conn of hub.sessions.keys())
    conn.on('message', (data, isBinary) => {
      if (isBinary) frames.push(data);
    });
  await message(host, phone, sample);
  await message(phone, host, '来自手机');
  assert.ok(frames.length >= 2 && frames.every((b) => !b.includes(Buffer.from(sample))));
  assert.ok(!JSON.stringify(host.snapshot()).includes(config.key));
  host.probe();
  await waitFor(() => !host.snapshot().probing, 'probe');
  await recover();
  assert.ok(host.trace.includes('waiting'));
  const count = phone.received.length;
  host.sockets.at(-1).terminate();
  phone.sockets.at(-1).terminate();
  await waitFor(() => host.trace.includes('retry') && phone.sockets.length >= 3, 'both sockets reconnected');
  await online();
  await message(host, phone, 'both back');
  assert.equal(phone.received.length, count + 1);
  host.disconnect();
  await phase(phone, 'error');
  await waitFor(() => hub.sessions.size === 0, 'all sockets closed');
});

test('probe is distinct from pairing, wrong key, decline, retry from scratch', async (t) => {
  const { hub, host, phone, config, connect, online } = await fixture(t);
  await host.start({ ...config, mode: 'test' });
  await phase(host, 'tested');
  await waitFor(() => !hub.sessions.size, 'test closed');
  await host.start({ ...config, key: crypto.randomUUID(), mode: 'test' });
  await phase(host, 'error');
  assert.match(host.snapshot().message, /密钥/);
  await connect();
  host.reject();
  await phase(phone, 'error');
  assert.match(phone.snapshot().message, /拒绝/);
  await connect();
  host.approve();
  await online();
});

test('expired invitations and unrelated sessions are isolated', async (t) => {
  let now = Date.now();
  const { hub, host, phone, config, connect, online, message } = await fixture(t, {
    clock: { time: () => now },
  });
  await host.start({ ...config, mode: 'host' });
  await phase(host, 'invite');
  const code = host.snapshot().code;
  now += 120001;
  hub.sweep();
  await phase(host, 'error');
  await phone.start({ ...config, mode: 'phone', code });
  await phase(phone, 'error');
  assert.match(phone.snapshot().message, /配对码/);
  const b = devices({ ...config, local: true });
  t.after(b.close);
  await Promise.all([connect(), b.connect()]);
  host.approve();
  b.host.approve();
  await Promise.all([online(), b.online()]);
  await message(host, phone, 'one');
  await b.message(b.host, b.phone, 'two');
  assert.deepEqual(
    phone.received.map((d) => d.text),
    ['one'],
  );
  assert.deepEqual(
    b.phone.received.map((d) => d.text),
    ['two'],
  );
  b.phone.disconnect();
  await phase(b.host, 'error');
  await message(host, phone, 'three');
});

test('ordered burst, endpoint switch, clear and cancel release all sessions', async (t) => {
  const { host, phone, config, connect, online, hub } = await fixture(t);
  await connect();
  host.approve();
  await online();
  const messages = Array.from({ length: 18 }, (_, i) => 'm' + i);
  await Promise.all(messages.map((text) => host.send('events', new TextEncoder().encode(text))));
  await waitFor(() => phone.received.length === messages.length, 'ordered delivery');
  assert.deepEqual(
    phone.received.map((m) => m.text),
    messages,
  );
  await assert.rejects(host.send('events', new Uint8Array(131072)));
  const switched = await fixture(t);
  await assert.rejects(host.start({ ...switched.config, mode: 'test' }), /先解除/);
  assert.equal(host.snapshot().phase, 'online');
  assert.equal(switched.hub.sessions.size, 0);
  host.disconnect();
  await host.start({ ...switched.config, mode: 'test' });
  await phase(host, 'tested');
  await waitFor(() => !hub.sessions.size && !switched.hub.sessions.size, 'no connections');
  const pending = host.start({ ...config, mode: 'host' });
  host.disconnect();
  await pending;
  assert.deepEqual(host.snapshot(), { phase: 'idle' });
});

test('six digits resolve a desktop-selected endpoint, single-use and no secret on phone', async (t) => {
  const discovery = await fixture(t, { phoneCode: true, clock: { code: () => '150011' } });
  const service = await fixture(t, { phoneCode: true, clock: { code: () => '260022' } });
  const { host, config } = service,
    { phone } = discovery;
  await host.start({ ...config, mode: 'host' });
  await phase(host, 'invite');
  await discovery.host.start({
    ...discovery.config,
    mode: 'host',
    forward: { url: config.url, code: host.snapshot().code },
  });
  await phase(discovery.host, 'invite');
  const claim = {
    url: discovery.config.url,
    mode: 'phone',
    phoneCode: true,
    code: discovery.host.snapshot().code,
  };
  assert.notEqual(claim.code, host.snapshot().code);
  await phone.start(claim);
  await Promise.all([phase(phone, 'verify'), phase(host, 'verify')]);
  assert.equal(phone.snapshot().fingerprint, host.snapshot().fingerprint);
  assert.equal(discovery.host.snapshot().forwarded, true);
  await waitFor(() => discovery.hub.sessions.size === 0, 'directory released');
  host.approve();
  await Promise.all([phase(phone, 'online'), phase(host, 'online')]);
  await service.message(phone, host, 'new relay from the desktop');
  await service.message(host, phone, 'reply');
  const replay = discovery.make();
  await replay.start(claim);
  await phase(replay, 'error');
  assert.match(replay.snapshot().message, /配对码/);
});

test('simultaneous phone claims admit just one peer and never reuse a live code', async (t) => {
  const codes = ['100001', '100001', '100002'];
  const { host, phone, config, make, message, hub } = await fixture(t, {
    phoneCode: true,
    clock: { code: () => codes.shift() },
  });
  await host.start({ ...config, mode: 'host' });
  await phase(host, 'invite');
  const claim = { mode: 'phone', url: config.url, phoneCode: true, code: host.snapshot().code };
  const phones = [phone, make()];
  await Promise.all(phones.map((p) => p.start(claim)));
  await waitFor(() => phones.every((p) => ['verify', 'error'].includes(p.snapshot().phase)), 'race');
  assert.equal(phones.filter((p) => p.snapshot().phase === 'verify').length, 1);
  const [winner, loser] = ['verify', 'error'].map((phase) =>
    phones.find((p) => p.snapshot().phase === phase),
  );
  await phase(host, 'verify');
  assert.equal(winner.snapshot().fingerprint, host.snapshot().fingerprint);
  await assert.rejects(host.start({ ...config, mode: 'host' }), /先解除/);
  host.approve();
  await Promise.all([phase(host, 'online'), phase(winner, 'online')]);
  const other = make();
  await other.start({ ...config, mode: 'host' });
  await phase(other, 'invite');
  assert.notEqual(other.snapshot().code, claim.code);
  await loser.start(claim);
  await phase(loser, 'error');
  assert.equal(other.snapshot().phase, 'invite');
  await message(host, winner, 'only to the verified device');
  assert.equal(loser.received.length + other.received.length, 0);
  assert.equal([...hub.sessions.values()].filter((s) => s.phase === 'linked').length, 2);
});
