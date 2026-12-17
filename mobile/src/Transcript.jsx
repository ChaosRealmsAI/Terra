import { tr, activityText } from '../../src/locale.mjs';
import { useState, useRef, useLayoutEffect, useEffect } from 'react';
import { Icon } from './ui.jsx';
import { useSessions } from './Relay.jsx';
import { time, label, running } from './remote.jsx';
import { intensity, provider } from './Parameters.jsx';
import { MessageText } from './Markdown.jsx';
import { FileTile, MediaViewer } from './Files.jsx';

function meta(m) {
  const p = m.parameters;
  return [time(m.at), label(m.status), p?.model, p?.effort && intensity(p.effort), p?.fast && 'Fast']
    .filter(Boolean)
    .join(' · ');
}
export function Transcript({ view, submitting, notify, progress }) {
  const sessions = useSessions();
  const scroll = useRef(null),
    before = useRef(null),
    follow = useRef(true);
  const [older, prepend] = useState([]),
    [cursor, page] = useState(null),
    [busy, wait] = useState(false);
  const [selection, display] = useState(null),
    [away, setAway] = useState(false);
  const room = view?.room.id;
  const all = [...older, ...(view?.messages || [])];
  const messages = [...new Map(all.map((m) => [m.id, m])).values()];
  const hint = activityText(view?.room, messages.at(-1)?.status === 'streaming');
  const next = cursor ?? view?.older;
  useLayoutEffect(() => {
    const el = scroll.current;
    if (before.current && older.length !== before.current.n) {
      el.scrollTop += el.scrollHeight - before.current.h;
      before.current = null;
    } else if (follow.current || submitting) el.scrollTop = el.scrollHeight;
  }, [view, older, submitting, progress]);
  useEffect(() => {
    const resize = () => {
      const el = scroll.current;
      if (el && follow.current) el.scrollTop = el.scrollHeight;
    };
    const observer = new ResizeObserver(resize);
    observer.observe(scroll.current);
    return () => observer.disconnect();
  }, []);
  async function loadMore() {
    if (!next || busy) return;
    const el = scroll.current;
    wait(true);
    try {
      const result = await sessions.ask('read', { room, before: next });
      if (result.messages.length) before.current = { h: el.scrollHeight, n: older.length };
      prepend((prev) => [...result.messages, ...prev]);
      page(result.older);
    } catch (e) {
      notify(e.message);
    } finally {
      wait(false);
    }
  }
  function show(m) {
    const files =
      m.file.kind === 'image'
        ? messages.filter((row) => row.role === m.role && row.file?.kind === 'image').map((row) => row.file)
        : [m.file];
    display({ files, index: files.findIndex((f) => f.id === m.file.id) });
  }
  return (
    <>
      <div className="timeline">
        <div
          className="scroll chatlog real-log"
          role="log"
          ref={scroll}
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 60;
            setAway(!follow.current);
          }}
        >
          {next > 0 && (
            <button className="older" disabled={busy} onClick={loadMore}>
              {busy ? tr('正在读取…') : tr('查看更早消息')}
            </button>
          )}
          {!messages.length && view && !submitting && !next && (
            <div className="empty new-intro">
              <Icon name="message" />
              <b>{tr('开始新会话')}</b>
              <span>
                {view.controls?.folder
                  ? provider(view.controls.source) + ' · ' + view.controls.folder
                  : tr('消息将发送给电脑上的 AI')}
              </span>
            </div>
          )}
          {messages.map((m) => (
            <div
              key={m.id}
              className={'remote-msg ' + (m.role === 'me' ? 'own' : m.role === 'ai' ? 'assistant' : 'notice')}
            >
              {m.role === 'ai' && m.file && (
                <div className="row bothead">
                  <Icon name="codex" />
                  {provider(view.room.source)}
                  <time>{time(m.at)}</time>
                </div>
              )}
              {m.file ? (
                <FileTile file={m.file} open={() => show(m)} />
              ) : (
                <MessageText
                  room={room}
                  source={view.room.source}
                  msg={m}
                  notify={notify}
                  canExpand={view.sync >= 2}
                />
              )}
              {m.role === 'me' && <small>{meta(m)}</small>}
            </div>
          ))}
          {submitting && (
            <div className="remote-msg own pending">
              <p>{submitting}</p>
              <small>{progress != null ? tr('正在上传 ') + progress + '%' : tr('等待电脑确认')}</small>
            </div>
          )}
          {hint && (
            <div className="running-hint" role="status">
              <Icon name="codex" />
              {hint}
              <span className="pulse-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            </div>
          )}
        </div>
        {away && (
          <button
            className="jump-to-end"
            aria-label={tr('回到最新消息')}
            onClick={() => {
              follow.current = true;
              scroll.current.scrollTop = scroll.current.scrollHeight;
              setAway(false);
            }}
          >
            <Icon name="down" />
          </button>
        )}
      </div>
      {selection && <MediaViewer room={room} selection={selection} close={() => display(null)} />}
    </>
  );
}
