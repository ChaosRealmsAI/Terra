// Explicit opt-in. Only ephemeral peers created in this process participate.
// Never log a URL, code, error body, ticket or application payload.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { KEY, PAIRING_TERM, address } from '../shared/wire.js';
import { devices, phase, waitFor } from './pair.js';

const groups = [];
const vault = (role) => ({
  role,
  save(data) {
    if (this.record) assert.equal(this.record.ticket.link, data.ticket.link);
    this.record = structuredClone(data);
  },
  load() {
    return structuredClone(this.record);
  },
  clear(link) {
    if (this.record?.ticket.link === link) this.record = null;
  },
});

async function pair(url, key) {
  const group = devices({ url, key, stores: { host: vault('host'), phone: vault('phone') } });
  groups.push(group);
  const { host, phone } = group;
  await host.start({ mode: 'host', url, key });
  await phase(host, 'invite');
  await phone.start({ mode: 'phone', url, code: host.snapshot().code, phoneCode: true });
  await Promise.all([phase(host, 'verify'), phase(phone, 'verify')]);
  assert.ok(host.snapshot().fingerprint && host.snapshot().fingerprint === phone.snapshot().fingerprint);
  host.approve();
  await group.online();
  assert.equal(host.snapshot().pairedUntil, phone.snapshot().pairedUntil);
  assert.ok(Math.abs(host.snapshot().pairedUntil - Date.now() - PAIRING_TERM) < 300000);
  return group;
}

async function exchange({ host, phone, message }, label) {
  await Promise.all([message(host, phone, label + ' phone'), message(phone, host, label + ' host')]);
}

async function checkOccupied(group, role) {
  const other = group.make(role);
  assert.ok(await other.restore());
  let code;
  other.sockets[0].once('close', (value) => (code = value));
  await waitFor(() => code !== undefined, 'duplicate refused');
  assert.equal(code, 4010);
  assert.equal(other.snapshot().phase, 'retry');
  other.suspend();
  assert.equal(group[role].snapshot().phase, 'online');
  assert.equal(other.received.length, 0);
}

let step = '配置';
try {
  if (!process.argv.includes('--live')) throw Error();
  const url = address(process.env.TERRA_RELAY_URL);
  const key = process.env.TERRA_RELAY_KEY;
  if (!KEY.test(key)) throw Error();
  step = '两组独立配对';
  const [a, b] = await Promise.all([pair(url, key), pair(url, key)]);
  step = '双向收发';
  await Promise.all([exchange(a, 'A'), exchange(b, 'B')]);
  step = '拒绝重复连接并保留原连接';
  await Promise.all([checkOccupied(a, 'phone'), checkOccupied(b, 'host')]);
  step = '消息隔离';
  await Promise.all([exchange(a, 'A'), exchange(b, 'B')]);
  for (const [group, label] of [
    [a, 'A'],
    [b, 'B'],
  ]) {
    for (const role of ['phone', 'host']) {
      const received = group[role].received;
      assert.equal(received.length, 2);
      assert.ok(received.every((packet) => packet.text === label + ' ' + role));
    }
  }
  step = '断线恢复';
  await Promise.all([a.recover(), b.recover()]);
  step = '离线撤销';
  a.phone.suspend();
  await phase(a.host, 'waiting');
  a.host.disconnect();
  await delay(500);
  await a.phone.restore();
  await phase(a.phone, 'error');
  step = '在线撤销';
  await exchange(b, 'B');
  b.phone.disconnect();
  await phase(b.host, 'error');
  console.log('两组配对、双向收发、重复连接保护、消息隔离、重连和在线及离线撤销均通过。');
} catch {
  console.error('中继实测未通过 · ' + step);
  process.exitCode = 1;
} finally {
  for (const group of groups) group.close();
}
