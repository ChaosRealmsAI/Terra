import { tr } from '../../src/locale.mjs';
import { useEffect, useState, useRef, useMemo } from 'react';
import { CHUNK, MAX_BATCH, MAX_HTML, MAX_FILES } from '../../relay/shared/uploads.js';
import { useSessions } from './Relay.jsx';
import { Icon, Flat, Layer } from './ui.jsx';

const types = /^image\/(jpeg|png|webp|gif)$/i;
const isHTML = (f) => /\.html?$/i.test(f.name);
const size = (n) =>
  n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let nextPart = 0;
// A transfer shares the 1 MiB/s connection with chat and live status updates.
// A small window keeps replies moving on high latency mobile connections.
async function parts(total, signal, transfer, progress) {
  let cursor = 0,
    done = 0,
    failed = false;
  function check() {
    if (signal.aborted || failed) throw Error(tr('已取消传输'));
  }
  async function worker() {
    while (cursor < total) {
      check();
      const offset = cursor;
      cursor += CHUNK;
      const start = Math.max(performance.now(), nextPart);
      nextPart = start + 145;
      await sleep(start - performance.now());
      check();
      try {
        await transfer(offset);
        done += Math.min(total - offset, CHUNK);
        if (!signal.aborted && !failed) progress(done);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, Math.ceil(total / CHUNK)) }, worker));
}
export function addFiles(previous, input) {
  if (previous.length + input.length > MAX_FILES) throw Error(tr('每次最多 12 个附件'));
  const files = [...previous];
  for (const file of input) {
    if (!file.size || !file.name.trim() || /[\\/\u0000-\u001f]/.test(file.name) || file.name.length > 220)
      throw Error(tr('请选择有效的文件'));
    if (isHTML(file)) {
      if (file.size > MAX_HTML) throw Error(tr('HTML 最大为 1 MB'));
    } else if (!types.test(file.type)) throw Error(tr('支持 PNG、JPEG、GIF、WebP 和 HTML'));
    files.push({ file, id: crypto.randomUUID() });
  }
  if (files.reduce((n, f) => n + f.file.size, 0) > MAX_BATCH) throw Error(tr('每次附件合计最多 24 MB'));
  return files;
}
export async function upload(sessions, room, files, signal, progress) {
  const total = files.reduce((n, f) => n + f.file.size, 0);
  let sent = 0;
  for (const { file, id } of files) {
    await parts(
      file.size,
      signal,
      async (offset) => {
        const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
        if (signal.aborted) throw Error(tr('已取消传输'));
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192)
          binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        const response = await sessions.ask('upload', {
          room,
          id,
          name: file.name,
          offset,
          total: file.size,
          chunk: btoa(binary),
        });
        if (response.id !== id || response.offset !== offset) throw Error(tr('附件分片不一致'));
      },
      (bytes) => progress(Math.floor((100 * (sent + bytes)) / total)),
    );
    sent += file.size;
  }
}
async function download(sessions, room, file, signal, progress) {
  if (
    (!types.test(file.mime) && file.mime !== 'text/html') ||
    !Number.isSafeInteger(file.size) ||
    file.size < 1 ||
    file.size > (file.kind === 'html' ? MAX_HTML : MAX_BATCH)
  )
    throw Error(tr('附件格式或大小不支持'));
  const output = new Uint8Array(file.size);
  await parts(
    file.size,
    signal,
    async (offset) => {
      const d = await sessions.ask('media', { room, id: file.id, offset });
      if (d.id !== file.id || d.total !== file.size || d.offset !== offset || typeof d.chunk !== 'string')
        throw Error(tr('附件分片不一致'));
      const raw = atob(d.chunk);
      if (raw.length !== Math.min(CHUNK, file.size - offset)) throw Error(tr('附件内容不完整'));
      for (let i = 0; i < raw.length; i++) output[offset + i] = raw.charCodeAt(i);
    },
    (n) => progress(Math.floor((100 * n) / file.size)),
  );
  return new Blob([output], { type: file.mime });
}
function useBlob(blob) {
  const [src, set] = useState('');
  useEffect(() => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    set(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return src;
}
function Thumb({ file }) {
  const url = useBlob(isHTML(file) ? null : file);
  return url ? <img src={url} alt="" /> : <Icon name="file" />;
}
export function Staged({ files, remove, pending }) {
  return (
    <div className="staged">
      {files.map(({ file, id }) => (
        <div key={id} className="file-chip">
          <Thumb file={file} />
          <span className="truncate">
            {file.name}
            <small>{size(file.size)}</small>
          </span>
          <Flat icon="x" label={tr('移除 ') + file.name} action={() => remove(id)} disabled={pending} />
        </div>
      ))}
    </div>
  );
}

export function FileTile({ file, open }) {
  return (
    <button type="button" className="attachment" onClick={open} aria-label={tr('查看 ') + file.name}>
      <Icon name={file.kind === 'image' ? 'image' : 'file'} />
      <span className="grow truncate">
        {file.name}
        <small>
          {size(file.size)} {tr('· 查看')}
          {file.kind === 'image' ? tr('图片') : tr('网页')}
        </small>
      </span>
      <Icon name="chevron2" />
    </button>
  );
}
function staticPage(text) {
  const parsed = document.createElement('template');
  parsed.innerHTML = text;
  for (const el of parsed.content.querySelectorAll(
    'script,base,meta,iframe,object,embed,frame,link,portal,template,foreignObject',
  ))
    el.remove();
  for (const el of parsed.content.querySelectorAll('*'))
    for (const a of [...el.attributes]) {
      if (
        /^(?:on|href|srcset|xlink:href|formaction|action|target|ping|download|autofocus)/i.test(a.name) ||
        (a.name === 'src' && !a.value.startsWith('data:'))
      )
        el.removeAttribute(a.name);
    }
  return (
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">` +
    parsed.innerHTML
  );
}
function Media({ room, file }) {
  const sessions = useSessions();
  const [percent, set] = useState(0),
    [result, show] = useState(null),
    [error, fail] = useState(''),
    [attempt, retry] = useState(0);
  const [zoom, setZoom] = useState(false);
  const url = useBlob(result?.blob);
  useEffect(() => {
    const ctl = new AbortController();
    fail('');
    set(0);
    download(sessions, room, file, ctl.signal, set)
      .then(async (blob) => {
        const value = file.kind === 'html' ? { content: staticPage(await blob.text()) } : { blob };
        if (!ctl.signal.aborted) show(value);
      })
      .catch((e) => {
        if (!ctl.signal.aborted) fail(e.message);
      });
    return () => ctl.abort();
  }, [room, file.id, attempt]);
  if (error)
    return (
      <button className="blue" onClick={() => retry((n) => n + 1)}>
        {error} {tr('· 重试')}
      </button>
    );
  if (!result)
    return (
      <div className="media-loading">
        {tr('正在接收')} {percent}%<progress value={percent} max="100" />
      </div>
    );
  if (result.content)
    return <iframe title={file.name} referrerPolicy="no-referrer" sandbox="" srcDoc={result.content} />;
  return (
    <div className={'media-image' + (zoom ? ' zoom' : '')}>
      {url && (
        <img
          alt={file.name}
          src={url}
          onClick={() => setZoom((prev) => !prev)}
          onError={() => fail(tr('图片无法显示'))}
        />
      )}
    </div>
  );
}
export function MediaViewer({ room, selection, close }) {
  const { files, index } = selection;
  const [pos, move] = useState(index),
    [pair, compare] = useState(false);
  const items = useMemo(
    () => (pair ? files.slice(pos ? pos - 1 : 0, (pos ? pos - 1 : 0) + 2) : [files[pos]]),
    [files, pos, pair],
  );
  const start = useRef(null);
  return (
    <Layer title={tr('附件预览')} close={close} cls="media-layer">
      <div className="bar">
        <Flat icon="x" label={tr('关闭预览')} action={close} />
        <b className="grow truncate">{files[pos].name}</b>
        {files.length > 1 && (
          <button onClick={() => compare((v) => !v)} className="blue">
            {pair ? tr('单张') : tr('对比')}
          </button>
        )}
      </div>
      <div
        className="media-canvas"
        onTouchStart={(e) => {
          start.current = e.touches[0].clientX;
        }}
        onTouchEnd={(e) => {
          if (e.target.closest('.zoom') || files.length < 2 || start.current == null) return;
          const delta = e.changedTouches[0].clientX - start.current;
          if (Math.abs(delta) > 70)
            move((n) => Math.min(files.length - 1, Math.max(0, n + (delta > 0 ? -1 : 1))));
        }}
      >
        {items.map((file) => (
          <Media key={file.id} room={room} file={file} />
        ))}
      </div>
      {files.length > 1 && (
        <div className="pager">
          <Flat icon="left" label={tr('上一张')} disabled={!pos} action={() => move((n) => n - 1)} />
          {pos + 1} / {files.length}
          <Flat
            icon="chevron2"
            label={tr('下一张')}
            disabled={pos === files.length - 1}
            action={() => move((n) => n + 1)}
          />
        </div>
      )}
    </Layer>
  );
}
