import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { address, pack, unpack, MAX_FRAME, utf8 } from '../shared/wire.js';
import { secureChannel, makeDevice, pairedChannel } from '../shared/secure.js';
import { allowOrigin, Hub } from '../server/hub.js';
const f = JSON.parse(readFileSync(new URL('./relay-v1.json', import.meta.url)));

test('byte-for-byte compatible with the BurnOS V32 shared relay-v1 fixture', () => {
  const bytes = Uint8Array.from(f.bytes);
  assert.deepEqual(pack(f.peerId, f.channelId, Uint8Array.from(f.payload)), bytes);
  const { peerId, channelId, payload } = unpack(bytes);
  assert.deepEqual([peerId, channelId, [...payload]], [f.peerId, f.channelId, f.payload]);
  for (let n = 0; n <= bytes.length - 4; n++) assert.equal(unpack(bytes.slice(0, n)), null);
  for (const i of [0, 1, 2, 42]) {
    const bad = bytes.slice();
    bad[i] = 255;
    assert.equal(unpack(bad), null);
  }
  assert.throws(() => pack(f.peerId, '界'.repeat(86), payload));
  assert.equal(unpack(new Uint8Array(MAX_FRAME + 1)), null);
  assert.equal(pack(f.peerId, 'a', new Uint8Array(MAX_FRAME - 39)).length, MAX_FRAME);
  assert.throws(() => pack(f.peerId, 'a', new Uint8Array(MAX_FRAME - 38)));
});

test('only configured endpoints, no credentials in URL, strict origins', () => {
  assert.equal(address(' wss://Relay.example:8443/room-X '), 'wss://relay.example:8443/room-X');
  for (const bad of [
    '',
    'ws://test',
    'https://host',
    'wss:///x',
    'wss://u:p@host',
    'wss://host?key=foo',
    'wss://host#',
    'wss://*',
    'wss://host\\\\test',
    'wss://host:0',
  ])
    assert.throws(() => address(bad));
  assert.equal(allowOrigin('tauri://localhost'), true);
  assert.equal(allowOrigin('https://appassets.androidplatform.net'), true);
  assert.equal(allowOrigin('https://unlisted.example'), false);
  assert.equal(allowOrigin('null'), false);
  assert.throws(() => new Hub(''));
});

test('encrypted channel binds direction and channel name, rejects duplicates and modified bytes', async () => {
  const desktop = await makeDevice(),
    mobile = await makeDevice(),
    link = crypto.randomUUID();
  const host = await secureChannel(desktop, 'host', mobile, link);
  const phone = await secureChannel(mobile, 'phone', desktop, link);
  assert.equal(host.fingerprint, phone.fingerprint);
  const msg = await host.seal('ping', utf8.encode('demo'));
  const changed = msg.slice();
  changed[15] ^= 1;
  await assert.rejects(phone.open('ping', changed));
  await assert.rejects(phone.open('pong', msg));
  await assert.rejects(host.open('ping', msg));
  assert.deepEqual(await phone.open('ping', msg), utf8.encode('demo'));
  await assert.rejects(phone.open('ping', msg));
});

test('a new transport gets fresh traffic keys while the device authorization stays the same', async () => {
  const h = await makeDevice();
  const p = await makeDevice();
  const ticket = { link: crypto.randomUUID(), until: Date.now() + 300000 };
  const host = await secureChannel(h, 'host', p, ticket.link);
  const phone = await secureChannel(p, 'phone', h, ticket.link);
  const binding = await host.binding();
  assert.ok(binding === (await phone.binding()));
  const create = async () => {
    const a = crypto.getRandomValues(new Uint8Array(32));
    const b = crypto.getRandomValues(new Uint8Array(32));
    return Promise.all([
      pairedChannel(binding, 'host', ticket, a, b),
      pairedChannel(binding, 'phone', ticket, b, a),
    ]);
  };
  const [firstHost, firstPhone] = await create();
  const [secondHost, secondPhone] = await create();
  const text = utf8.encode('test delivery');
  const first = await firstHost.seal('messages', text);
  const second = await secondHost.seal('messages', text);
  assert.notDeepEqual(first, second);
  assert.deepEqual(await firstPhone.open('messages', first), text);
  await assert.rejects(secondPhone.open('messages', first));
  assert.deepEqual(await secondPhone.open('messages', second), text);
});
