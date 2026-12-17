// Each encrypted frame stays well below 128 KiB. Chunks are multiples of
// three bytes so concatenating their base64 encodings is lossless.
import { isID } from './wire.js';
export const CHUNK = 60 * 1024;
export const MAX_BATCH = 24 * 1024 * 1024;
export const MAX_HTML = 1024 * 1024;
export const MAX_FILES = 12;
const LIFE = 5 * 60 * 1000;
const validIndex = (n) => Number.isSafeInteger(n) && n >= 0;

export function uploadRequest(m) {
  if (
    !isID(m.id) ||
    typeof m.name !== 'string' ||
    !m.name.trim() ||
    m.name.length > 220 ||
    /[\\/\u0000-\u001f]/.test(m.name) ||
    !validIndex(m.total) ||
    !m.total ||
    m.total > (/\.html?$/i.test(m.name) ? MAX_HTML : MAX_BATCH) ||
    !validIndex(m.offset) ||
    m.offset >= m.total ||
    m.offset % CHUNK ||
    typeof m.chunk !== 'string'
  )
    return;
  const size = Math.min(m.total - m.offset, CHUNK);
  const padding = (3 - (size % 3)) % 3;
  if (
    m.chunk.length !== Math.ceil(size / 3) * 4 ||
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(m.chunk) ||
    m.chunk.length - m.chunk.replace(/=+$/, '').length !== padding
  )
    return;
  const { room, id, name, total, offset, chunk } = m;
  return { op: 'upload', room, id, name, total, offset, chunk };
}

// The relay never stages files. A buffer is private to a single Mac grant,
// a single conversation and one random upload ID. No remote paths or local
// attachment IDs are accepted. Only a complete batch reaches the native API.
export class Uploads {
  #files = new Map();
  #expiry;
  #acks = new Map();
  clear() {
    clearTimeout(this.#expiry);
    this.#files.clear();
    this.#acks.clear();
  }
  #trim() {
    clearTimeout(this.#expiry);
    const now = Date.now();
    let next = Infinity;
    for (const [id, f] of this.#files) {
      if (f.until <= now) this.#files.delete(id);
      else next = Math.min(f.until, next);
    }
    if (next < Infinity) this.#expiry = setTimeout(() => this.#trim(), next - now + 1);
  }
  put({ room, id, name, total, offset, chunk }) {
    let file = this.#files.get(id);
    if (!file) {
      this.#trim();
      const used = [...this.#files.values()].reduce((n, f) => n + f.total, 0);
      if (used + total > MAX_BATCH || this.#files.size >= MAX_FILES) throw Error('附件缓存已满，请稍后重试');
      file = { room, name, total, chunks: new Map() };
      this.#files.set(id, file);
    }
    if (
      file.room !== room ||
      file.name !== name ||
      file.total !== total ||
      (file.chunks.has(offset) && file.chunks.get(offset) !== chunk)
    )
      throw Error('附件分片不一致');
    file.chunks.set(offset, chunk);
    file.until = Date.now() + LIFE;
    this.#trim();
    return { id, offset };
  }
  drop(room, ids) {
    for (const id of ids) if (this.#files.get(id)?.room === room) this.#files.delete(id);
    this.#trim();
    return { ok: true };
  }
  async submit(req, dispatch) {
    const { attachments, ...plain } = req;
    const signature = JSON.stringify(req);
    const ack = this.#acks.get(req.request);
    if (ack) {
      if (ack.signature !== signature) throw Error('重复请求内容不一致');
      this.drop(req.room, attachments);
      return ack.result;
    }
    const uploads = attachments.map((id) => {
      const f = this.#files.get(id);
      if (!f || f.room !== req.room || f.chunks.size !== Math.ceil(f.total / CHUNK))
        throw Error('附件尚未传完，请重新发送');
      return {
        name: f.name,
        data: Array.from({ length: f.chunks.size }, (_, i) => f.chunks.get(i * CHUNK)).join(''),
      };
    });
    const result = await dispatch({ ...plain, uploads });
    this.drop(req.room, attachments);
    this.#acks.set(req.request, { signature, result });
    if (this.#acks.size > 16) this.#acks.delete(this.#acks.keys().next().value);
    return result;
  }
}
