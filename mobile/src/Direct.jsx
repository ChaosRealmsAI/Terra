import { tr } from '../../src/locale.mjs';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { stamp, LIMIT } from '../../relay/shared/inbox.js';
import { inbox, useRelay, useMessages } from './Relay.jsx';
import { Flat, Icon } from './ui.jsx';
export function ComputerChat({ back, notify }) {
  const { phase, ms } = useRelay();
  const { items } = useMessages();
  const [draft, setDraft] = useState('');
  const input = useRef(null),
    history = useRef(null);
  const online = phase === 'online';
  useEffect(() => {
    const check = () => inbox.visible(!document.hidden);
    check();
    document.addEventListener('visibilitychange', check);
    return () => {
      document.removeEventListener('visibilitychange', check);
      inbox.visible(false);
    };
  }, []);
  useLayoutEffect(() => {
    const list = history.current;
    const resize = () => {
      list.scrollTop = list.scrollHeight;
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [items]);
  function send(event) {
    event.preventDefault();
    if (!online || !draft.trim()) return;
    try {
      inbox.send(draft);
      setDraft('');
      input.current.style.height = '';
      input.current.focus();
    } catch (error) {
      notify(error.message);
    }
  }
  return (
    <>
      <div className="bar chat-head peer-head">
        <Flat icon="left" label={tr('返回')} action={back} />
        <div className="info">
          <h1>{tr('我的电脑')}</h1>
          <small className={online ? 'green' : 'muted'}>
            {online ? tr('加密连接 · ') + ms + ' ms' : tr('等待电脑重新连接')}
          </small>
        </div>
        <span className="peer-spacer" aria-hidden="true" />
      </div>
      <div
        ref={history}
        className="scroll peer-messages"
        role="log"
        aria-label={tr('电脑与手机的消息')}
        aria-live="polite"
      >
        <div className="peer-hint">
          <Icon name="lock" />
          {tr('仅本次配对期间可见')}
        </div>
        {!items.length && (
          <div className="peer-first">
            <Icon name="laptop" />
            <b>{tr('已与电脑配对')}</b>
            <span>{tr('发一条消息，电脑「设置」里的「手机消息」会收到。')}</span>
          </div>
        )}
        {items.map((row) => (
          <div className={'peer-item ' + (row.mine ? 'peer-mine' : 'peer-theirs')} key={row.id}>
            <p>{row.text}</p>
            <small>
              {stamp(row)}
              {row.status === 'failed' && (
                <button type="button" disabled={!online} onClick={() => inbox.retry(row.id)}>
                  {tr('重发')}
                </button>
              )}
            </small>
          </div>
        ))}
      </div>
      <form className="composer peer-composer" onSubmit={send} autoComplete="off">
        <textarea
          ref={input}
          className="draft"
          value={draft}
          rows="1"
          maxLength={LIMIT}
          autoComplete="off"
          aria-label={tr('发消息给电脑')}
          placeholder={online ? tr('发消息给电脑…') : tr('正在恢复连接…')}
          onChange={(event) => {
            const el = event.target;
            setDraft(el.value);
            el.style.height = 'auto';
            el.style.height = Math.min(96, el.scrollHeight) + 'px';
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            )
              send(event);
          }}
        />
        <button
          className="send flat"
          type="submit"
          disabled={!online || !draft.trim()}
          aria-label={tr('发送到电脑')}
        >
          <Icon name="upward" />
        </button>
      </form>
    </>
  );
}
