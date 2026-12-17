import { PROTOCOL, utf8, to64, from64 } from './wire.js';

// The pairing secret stays on the two devices. Traffic keys are never saved.
export async function makeDevice() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return {
    id: crypto.randomUUID(),
    privateKey: keys.privateKey,
    publicKey: to64(await crypto.subtle.exportKey('raw', keys.publicKey)),
  };
}
export async function secureChannel(device, role, peer, link) {
  const host = role === 'host' ? device : peer;
  const phone = role === 'host' ? peer : device;
  if (peer.id === device.id || peer.publicKey === device.publicKey) throw Error('配对信息重复');
  const other = await crypto.subtle.importKey(
    'raw',
    from64(peer.publicKey, 65),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: other }, device.privateKey, 256);
  const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey', 'deriveBits']);
  new Uint8Array(secret).fill(0);
  const context = utf8.encode(
    JSON.stringify([PROTOCOL, link, host.id, host.publicKey, phone.id, phone.publicKey]),
  );
  const salt = await crypto.subtle.digest('SHA-256', context);
  const params = (purpose) => ({
    name: 'HKDF',
    hash: 'SHA-256',
    salt,
    info: utf8.encode(PROTOCOL + '/' + purpose),
  });
  const check = new Uint8Array(await crypto.subtle.deriveBits(params('verify'), material, 64));
  const fingerprint = Array.from(check, (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()
    .match(/.{4}/g)
    .join(' ');
  return {
    ...(await traffic(role, material, params)),
    fingerprint,
    binding: async () => to64(await crypto.subtle.deriveBits(params('pairing-v2'), material, 256)),
  };
}

// Each endpoint contributes fresh randomness on EVERY route, including both
// sides restarting. An old encrypted probe cannot confirm this new channel.
export async function pairedChannel(binding, role, ticket, ours, theirs) {
  if (ours.length !== 32 || theirs.length !== 32) throw Error('配对数据异常');
  const nonces = [to64(ours), to64(theirs)];
  if (nonces[0] === nonces[1]) throw Error('配对数据异常');
  if (role === 'phone') nonces.reverse();
  const salt = await crypto.subtle.digest(
    'SHA-256',
    utf8.encode(JSON.stringify([PROTOCOL, 'pairing-v2', ticket.link, ticket.until, ...nonces])),
  );
  const bytes = from64(binding, 32);
  const material = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
  bytes.fill(0);
  return traffic(role, material, (purpose) => ({
    name: 'HKDF',
    hash: 'SHA-256',
    salt,
    info: utf8.encode(PROTOCOL + '/traffic-v2/' + purpose),
  }));
}
async function traffic(role, material, params) {
  const direction = (side, use) =>
    crypto.subtle.deriveKey(params(side), material, { name: 'AES-GCM', length: 256 }, false, [use]);
  const tx = await direction(role, 'encrypt'),
    rx = await direction(role === 'host' ? 'phone' : 'host', 'decrypt');
  let sent = 0,
    received = 0;
  const alg = (iv, channel) => ({
    name: 'AES-GCM',
    iv,
    additionalData: utf8.encode(channel),
    tagLength: 128,
  });
  return {
    async seal(channel, data) {
      if (sent >= 0xffffffff) throw Error('请重新配对');
      const iv = new Uint8Array(12);
      new DataView(iv.buffer).setUint32(8, ++sent);
      const encrypted = await crypto.subtle.encrypt(alg(iv, channel), tx, data);
      const frame = new Uint8Array(12 + encrypted.byteLength);
      frame.set(iv);
      frame.set(new Uint8Array(encrypted), 12);
      return frame;
    },
    async open(channel, bytes) {
      if (bytes.length < 29 || bytes.subarray(0, 8).some((b) => b !== 0)) throw Error('无效的加密帧');
      const iv = bytes.subarray(0, 12);
      const counter = new DataView(iv.buffer, iv.byteOffset, iv.byteLength).getUint32(8);
      if (counter <= received) throw Error('已丢弃重复帧');
      const data = await crypto.subtle.decrypt(alg(iv, channel), rx, bytes.subarray(12));
      if (counter <= received) throw Error('已丢弃重复帧');
      received = counter;
      return new Uint8Array(data);
    },
  };
}
