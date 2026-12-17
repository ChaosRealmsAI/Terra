// Relay v1 framing is deliberately independent from login, pairing and encryption.
export const PROTOCOL = 'terra.relay.v1';
export const PAIRING_TERM = 30 * 24 * 60 * 60 * 1000;
export const MAX_FRAME = 128 * 1024;
export const MAX_CONTROL = 4096;
export const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const KEY = /^[A-Za-z0-9_-]{24,128}$/;
export const utf8 = new TextEncoder();
export const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const isID = (value) => typeof value === 'string' && UUID.test(value);

export function address(value) {
  const input = String(value ?? '').trim();
  const problem = '请填写完整的 wss:// 地址，不含账号、密钥、查询或片段';
  if (!/^wss:\/\/[^/]/i.test(input) || input.length > 512 || /[\\\s@?#\u0000-\u001f\u007f]/.test(input))
    throw Error(problem);
  let url;
  try {
    url = new URL(input);
  } catch {
    throw Error(problem);
  }
  if (
    url.protocol !== 'wss:' ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.port === '0' ||
    url.hostname.includes('*')
  )
    throw Error(problem);
  return url.href;
}

export function pack(peer, channel, payload) {
  if (!isID(peer) || typeof channel !== 'string' || !(payload instanceof Uint8Array) || !payload.length)
    throw Error('无效的中继帧');
  const name = utf8.encode(channel);
  const head = 36 + name.length;
  if (
    !name.length ||
    name.length > 256 ||
    strict.decode(name) !== channel ||
    2 + head + payload.length > MAX_FRAME
  )
    throw Error('中继帧超过限制或通道名无效');
  const bytes = new Uint8Array(2 + head + payload.length);
  new DataView(bytes.buffer).setUint16(0, head);
  bytes.set(utf8.encode(peer), 2);
  bytes.set(name, 38);
  bytes.set(payload, 2 + head);
  return bytes;
}

export function unpack(input) {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
  if (!(bytes instanceof Uint8Array) || bytes.length < 40 || bytes.length > MAX_FRAME) return null;
  const head = (bytes[0] << 8) | bytes[1];
  if (head < 37 || head > 292 || head + 2 >= bytes.length) return null;
  try {
    const peerId = strict.decode(bytes.subarray(2, 38));
    const channelId = strict.decode(bytes.subarray(38, head + 2));
    if (!isID(peerId)) return null;
    return { peerId, channelId, payload: bytes.subarray(head + 2) };
  } catch {
    return null;
  }
}
export function control(text) {
  if (typeof text !== 'string' || text.length > MAX_CONTROL || utf8.encode(text).length > MAX_CONTROL)
    return null;
  try {
    const value = JSON.parse(text);
    return typeof value?.type === 'string' ? value : null;
  } catch {
    return null;
  }
}
export const to64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
export function from64(s, expected) {
  if (typeof s !== 'string' || s.length !== 4 * Math.ceil(expected / 3)) throw Error('中继数据格式不正确');
  const bytes = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  if (bytes.length !== expected || to64(bytes) !== s) throw Error('中继数据长度不正确');
  return bytes;
}
export async function importSecret(key) {
  if (typeof key !== 'string' || !KEY.test(key))
    throw Error('接入密钥应为 24 至 128 位字母、数字、短横线或下划线');
  return crypto.subtle.importKey('raw', utf8.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}
export function challenge(nonce, hello) {
  return utf8.encode(
    JSON.stringify([
      PROTOCOL,
      'login',
      nonce,
      hello.mode,
      hello.id,
      hello.publicKey,
      hello.code ?? '',
      hello.ticket ?? null,
      ...(hello.forward ? [hello.forward] : []),
    ]),
  );
}
export const sign = async (key, data) => to64(await crypto.subtle.sign('HMAC', key, data));
// The signed device ticket authenticates only this route. The relay issues it
// once over TLS. Reopens send a proof for the fresh socket challenge.
export function ticketKey(mac) {
  return crypto.subtle.importKey('raw', from64(mac, 32), {name:'HMAC',hash:'SHA-256'}, false, ['sign','verify']);
}
export async function verify(key, data, signature) {
  try {
    return await crypto.subtle.verify('HMAC', key, from64(signature, 32), data);
  } catch {
    return false;
  }
}
