import { tr, eventLabel } from '../../src/locale.mjs';
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './ui.jsx';
import { time } from './remote.jsx';
import { provider } from './Parameters.jsx';
import { useSessions } from './Relay.jsx';

// A local classic script shared by the packaged clients. Icons are renderer
// constants, never derived from the content of a conversation.
const { markdownParts, plainPreview } = window.createTerraMarkdown({
  tr,
  icon: (name) =>
    '<svg class="ic icon" aria-hidden="true" viewBox="0 0 24 24"><use href="#i-' + name + '"></use></svg>',
});
export { plainPreview };

const Markdown = memo(function Markdown({ text }) {
  const host = useRef(null);
  const content = useMemo(() => markdownParts(text), [text]);
  useLayoutEffect(() => {
    const el = host.current;
    // Streaming changes only this answer. Keep the reader's place in wide
    // tables and code, including a fence that has not closed yet.
    const selectors = '.md-code pre, .md-table';
    const left = Array.from(el.querySelectorAll(selectors), (node) => node.scrollLeft);
    el.innerHTML = content.html;
    if (left.some(Boolean))
      el.querySelectorAll(selectors).forEach((node, i) => {
        if (left[i]) node.scrollLeft = left[i];
      });
  }, [content]);
  async function handleCode(event) {
    const button = event.target.closest('[data-act="copy-code"]');
    if (!button || button.dataset.busy) return;
    button.dataset.busy = 'true';
    const code = button.closest('.md-code').querySelector('code').textContent;
    const ok = await window.putClipboard(code);
    if (!button.isConnected) return;
    const label = ok ? tr('已复制') : tr('复制失败');
    button.classList.toggle('copied', ok);
    button.setAttribute('aria-label', label);
    button.lastChild.textContent = label;
    setTimeout(() => {
      if (!button.isConnected) return;
      delete button.dataset.busy;
      button.classList.remove('copied');
      button.setAttribute('aria-label', tr('复制代码'));
      button.lastChild.textContent = tr('复制');
    }, 1400);
  }
  return <div ref={host} className={'md' + (content.single ? ' compact' : '')} onClick={handleCode} />;
});

function CopyAnswer({ text }) {
  const [copied, setCopied] = useState('');
  const timer = useRef(null);
  useLayoutEffect(() => () => clearTimeout(timer.current), []);
  async function copy(event) {
    if (copied) return;
    const button = event.currentTarget;
    const ok = await window.putClipboard(text);
    if (!button.isConnected) return;
    setCopied(ok ? tr('已复制') : tr('复制失败'));
    timer.current = setTimeout(() => setCopied(''), 1400);
  }
  return (
    <button
      type="button"
      className="copy-markdown"
      aria-label={copied || tr('复制 Markdown 原文')}
      title={tr('复制 Markdown 原文')}
      onClick={copy}
    >
      <Icon name={copied === tr('已复制') ? 'check' : 'copy'} />
      {copied && <span role="status">{copied}</span>}
    </button>
  );
}

function AssistantAnswer({ text, source, at, kind, streaming, complete = true, children }) {
  return (
    <>
      <div className="row bothead">
        <Icon name="codex" />
        {source}
        {kind === 'commentary' && <span className="answer-progress">{tr('进度')}</span>}
      </div>
      <div className="assistant-bubble" data-streaming={!!streaming}>
        <Markdown text={text} />
        {children}
      </div>
      <div className="row answer-meta">
        <time>{time(at)}</time>
        {complete && !streaming && <CopyAnswer text={text} />}
      </div>
    </>
  );
}

export function MessageText({ room, msg, notify, canExpand, source, task }) {
  const sessions = useSessions();
  const [body, set] = useState(''),
    [busy, wait] = useState(false),
    [cursor, page] = useState(0);
  async function expand() {
    if (busy) return;
    wait(true);
    try {
      const args = { room, id: msg.id, offset: cursor };
      const res = task
        ? await sessions.ask('taskMessage', { ...args, task })
        : await sessions.ask('message', args);
      if (typeof res.text !== 'string' || !Number.isSafeInteger(res.next) || (res.next && res.next <= cursor))
        throw Error(tr('长消息读取失败，请重试'));
      set((prev) => (cursor ? prev + res.text : res.text));
      page(res.next);
    } catch (e) {
      notify(e.message);
    } finally {
      wait(false);
    }
  }
  const text = body || msg.text;
  const complete = !msg.short || (!!body && cursor === 0);
  const more =
    msg.short &&
    (msg.status === 'streaming' ? (
      <small>{tr('正在生成，完成后可展开全文。')}</small>
    ) : canExpand ? (
      <button
        className="expand-text"
        disabled={busy}
        onClick={
          complete
            ? () => {
                set('');
                page(0);
              }
            : expand
        }
      >
        {busy ? tr('正在读取…') : complete ? tr('收起') : body ? tr('继续展开') : tr('展开长消息')}
        <Icon name="down" cls={complete ? 'flip' : ''} />
      </button>
    ) : (
      <small>{tr('长消息已折叠，请在电脑上查看全文。')}</small>
    ));
  if (msg.role === 'ai')
    return (
      <AssistantAnswer
        source={source ? provider(source) : 'AI'}
        text={text}
        at={msg.at}
        kind={msg.kind}
        streaming={msg.status === 'streaming'}
        complete={complete}
      >
        {more}
      </AssistantAnswer>
    );
  if (msg.role === 'event') {
    const glyph =
      { info: 'codex', done: 'check', dispatch: 'layers', monitorStart: 'terminal', schedule: 'reset' }[
        msg.kind
      ] || 'bolt';
    return (
      <>
        <div
          className={'event-note' + (['error', 'failed', 'failure'].includes(msg.kind) ? ' problem' : '')}
          role="note"
        >
          <Icon name={glyph} />
          <span>{eventLabel(msg.kind, text)}</span>
          <time>{time(msg.at)}</time>
        </div>
        {more}
      </>
    );
  }
  return (
    <>
      <p>{text}</p>
      {more}
    </>
  );
}
