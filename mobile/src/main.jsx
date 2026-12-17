import { tr, locale, activityText, roomStatus } from '../../src/locale.mjs';
import { useState, useEffect, useRef, useLayoutEffect, useCallback, useMemo } from 'react';
import { useLanguage } from './Language.jsx';
import { createRoot } from 'react-dom/client';
import { Tile, Flat, Icon, Sheet, useBack } from './ui.jsx';
import { Settings, BottomTabs } from './Settings.jsx';
import { NewConversation } from './NewConversation.jsx';
import { ComputerChat } from './Direct.jsx';
import { Pairing, relay, useSessions, pairingEpoch, useRelay, useMessages, ready } from './Relay.jsx';

import { running, label, time, useRemote, Retry } from './remote.jsx';
import { RoomActions, PendingBar, RetryDelivery, QuestionSheet, TaskSheet } from './Actions.jsx';
import { ComposerControls, ParameterSheet, provider } from './Parameters.jsx';
import { addFiles, Staged, upload } from './Files.jsx';
import { plainPreview } from './Markdown.jsx';
import { Transcript } from './Transcript.jsx';
function avatar(room) {
  const glyph = room.source === 'wcodex' ? 'message' : 'codex';
  const tone = room.pinned ? 'teal' : 'blue';
  return <Tile item={{ glyph, tone }} />;
}

function RoomRow({ room, onClick, manage }) {
  const press = useRef(null);
  const held = useRef(false);
  function cancelPress() {
    clearTimeout(press.current?.timer);
    press.current = null;
  }
  useEffect(() => cancelPress, [room.id]);
  function menu() {
    cancelPress();
    if (!manage || held.current) return;
    held.current = true;
    manage(room);
  }
  function pressStart(event) {
    cancelPress();
    held.current = false;
    if (!manage || !event.isPrimary || event.button !== 0) return;
    press.current = { x: event.clientX, y: event.clientY, timer: setTimeout(menu, 520) };
  }
  function move(event) {
    const start = press.current;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 9) cancelPress();
  }
  const preview = useMemo(
    () => (room.preview ? plainPreview(room.preview) : tr('还没有消息')),
    [room.preview, locale()],
  );
  return (
    <button
      className="roomline"
      onPointerDown={pressStart}
      onPointerMove={move}
      onPointerUp={cancelPress}
      onPointerCancel={cancelPress}
      onPointerLeave={cancelPress}
      aria-haspopup={manage ? 'dialog' : undefined}
      onKeyDown={(e) => {
        if (manage && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
          held.current = false;
          e.preventDefault();
          menu();
        }
      }}
      onContextMenu={(e) => {
        if (manage) {
          e.preventDefault();
          menu();
        }
      }}
      onClick={(e) => {
        if (held.current && e.detail) {
          held.current = false;
          return;
        }
        onClick();
      }}
    >
      {avatar(room)}
      <span className="room-info">
        <span className="room-meta">
          <span className="row grow">
            <b className="truncate">{room.title === '新会话' && !room.preview ? tr('新会话') : room.title}</b>
            {room.pinned && <Icon name="pin" cls="pin" />}
          </span>
          <time>{time(room.at, true)}</time>
        </span>
        <span className="room-meta summary">
          <span className="truncate">{room.activity === 'compacting' ? activityText(room) : preview}</span>
          {activityText(room) ? (
            <span className="eq" aria-label={activityText(room)}>
              <i />
              <i />
              <i />
              <i />
            </span>
          ) : (
            room.unread && <span aria-label={tr('未读')} className="dot" />
          )}
        </span>
      </span>
    </button>
  );
}
function Home({ catalog, onOpen, create, more, drafts, notify }) {
  const sessions = useSessions();
  const [selected, select] = useState(null);
  const [acting, setActing] = useState(false);
  async function change(op, fields) {
    if (!selected || acting) return;
    const id = selected.id;
    setActing(true);
    try {
      await sessions.ask(op, { room: id, ...fields });
      if (op === 'delete') drafts.delete(id);
      select(null);
    } catch (e) {
      notify(e.message);
      if (op === 'delete') select(null);
    } finally {
      setActing(false);
      catalog.refresh();
    }
  }
  const { data, error, loading, refresh } = catalog;
  const rooms = data?.rooms || [];
  const row = (r) => (
    <RoomRow
      key={r.id}
      room={r}
      manage={data.manage && !r.readOnly ? select : null}
      onClick={() => onOpen(r.id)}
    />
  );
  return (
    <>
      <div className="bar">
        <h1>Terra</h1>
        {data?.writable && <Flat icon="compose" label={tr('新建会话')} action={create} />}
      </div>
      <div className="scroll inbox real-list">
        <div className="between group">
          <h2>{tr('全部会话')}</h2>
          <Flat icon="reset" label={tr('刷新会话')} action={refresh} disabled={loading} />
        </div>
        {error && <Retry error={error} refresh={refresh} />}
        {!data && !error && (
          <div className="empty" role="status">
            {tr('正在从电脑读取会话…')}
          </div>
        )}
        {data && (
          <div className="roomlist">
            {rooms.map(row)}
            {!rooms.length && <div className="empty">{tr('电脑上还没有会话')}</div>}
            {data.rooms.length < data.total && (
              <button className="more-rooms blue" disabled={loading} onClick={more}>
                {tr('加载更多会话')}
              </button>
            )}
          </div>
        )}
      </div>
      {selected && data?.manage && (
        <RoomActions
          key={selected.id}
          view={{ room: selected }}
          canDelete={data.canDelete}
          busy={acting}
          change={change}
          close={() => !acting && select(null)}
        />
      )}
    </>
  );
}
function Conversation({
  canDelete,
  id,
  select,
  rooms,
  back,
  refreshList,
  drafts,
  openTasks,
  setTasks,
  notify,
  canSend,
  full,
}) {
  const fresh = !id;
  const sessions = useSessions();
  const initial = drafts.get(id);
  const first = useRef(true),
    target = useRef(initial?.setup || null);
  const current = useRef(null);
  const read = useCallback(async () => {
    if (fresh) {
      const ctx = target.current;
      const snapshot = await sessions.ask('setup', {
        room: '',
        source: ctx?.source,
        workspace: ctx?.workspace,
        open: first.current,
      });
      if (ctx !== target.current) return current.current;
      first.current = false;
      const controls = { ...snapshot.controls, settings: ctx?.settings || snapshot.controls.settings };
      target.current = {
        source: controls.source,
        workspace: controls.workspace,
        settings: controls.settings,
      };
      current.current = {
        ...snapshot,
        controls,
        room: { title: tr('新会话'), source: controls.source, id: '' },
        messages: [],
        tasks: [],
      };
      return current.current;
    }
    const snapshot = await sessions.read(id, first.current);
    first.current = false;
    // Keep messages that rolled out of a moving latest page while reading.
    // A gap after a lengthy disconnection starts a fresh, contiguous page.
    const past = current.current;
    const head = snapshot.messages[0];
    const at = head && past?.messages.findIndex((m) => m.id === head.id);
    if (at > 0) {
      snapshot.messages = [...past.messages.slice(0, at), ...snapshot.messages];
      snapshot.older = past.older;
      if (snapshot.messages.length > 240) {
        snapshot.messages = snapshot.messages.slice(-180);
        snapshot.older = snapshot.messages[0].seq;
      }
    }
    current.current = snapshot;
    return snapshot;
  }, [fresh, id]);
  const { data, error, refresh, replace } = useRemote(read, !fresh || full, 12000);
  useEffect(() => {
    if (!fresh && error === '会话不存在') {
      drafts.delete(id);
      back();
    }
  }, [id, error]);
  const basic = {
    room: { title: tr('新会话'), source: 'codex', id: '' },
    messages: [],
    tasks: [],
    writable: canSend,
  };
  const view = fresh && !full ? basic : data;
  const [draft, setDraft] = useState(initial?.text || ''),
    [files, stage] = useState(initial?.files || []);
  const [submitting, submit] = useState(''),
    [progress, uploading] = useState(null);
  const [panel, show] = useState(null),
    [busy, setBusy] = useState(false);
  const live = useRef(true),
    input = useRef(null),
    chooser = useRef(null),
    pending = useRef(false),
    transfer = useRef(null);
  const { phase } = useRelay();
  const writable = view?.writable && !view.room.readOnly;
  const manage = !!(writable && view.manage && view.controls);
  const online = phase === 'online';
  const ready = !!(writable && online && (draft.trim() || files.length) && !busy && !submitting);
  const refreshAll = () => {
    refresh();
    refreshList();
  };
  const close = () => show(null);
  const controls = view?.controls;
  useEffect(
    () => () => {
      live.current = false;
      transfer.current?.abort();
    },
    [],
  );
  useLayoutEffect(() => {
    const el = input.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = Math.min(el.scrollHeight, 108) + 'px';
    }
  }, [draft, !!writable, submitting]);
  useEffect(() => {
    if (!manage || !view.room.unread || !online || document.hidden || openTasks) return;
    const at = view.room.at;
    const timer = setTimeout(() => sessions.ask('seen', { room: id, at }).catch(() => {}), 450);
    return () => clearTimeout(timer);
  }, [id, manage, view?.room.at, view?.room.unread, online, openTasks]);
  useEffect(() => {
    if (panel?.question && !view?.questions?.some((q) => q.id === panel.question.id)) close();
    if (panel?.retry && !view?.retry?.some((r) => r.id === panel.retry.id)) close();
  }, [view, panel]);
  function saveDraft(text, items, request = null) {
    drafts.set(id, { text, files: items, setup: fresh ? target.current : null, request });
  }
  function update(text, items) {
    setDraft(text);
    stage(items);
    saveDraft(text, items);
  }
  function chooseFiles(e) {
    try {
      update(draft, addFiles(files, [...e.target.files]));
    } catch (err) {
      notify(err.message);
    }
    e.target.value = '';
  }
  async function saveParams(context, expected, quick = false) {
    if (pending.current) return;
    if (fresh) {
      const { source, workspace, settings } = context.controls;
      target.current = { source, workspace, settings };
      current.current = { ...current.current, ...context, room: { ...current.current.room, source } };
      replace(current.current);
      saveDraft(draft, files);
      refresh();
      return;
    }
    const saved = drafts.get(id);
    pending.current = true;
    setBusy(true);
    try {
      const ack = await sessions.ask('settings', { room: id, settings: context.controls.settings, expected });
      // A quick toggle can finish after more typing or a room switch.
      if (saved?.request && drafts.get(id) === saved) saveDraft(draft, files);
      if (!live.current) return;
      if (ack.controls) replace((prev) => ({ ...prev, controls: ack.controls }));
      if (!quick) notify(tr('会话参数已同步'));
    } finally {
      pending.current = false;
      setBusy(false);
      refreshAll();
    }
  }
  async function toggleFast(fast) {
    if (!manage || !online || controls.locked || controls.turn || pending.current) return;
    const settings = { ...controls.settings, fast };
    try {
      await saveParams({ controls: { ...controls, settings } }, controls.version, true);
    } catch (e) {
      if (live.current) notify(e.message);
    }
  }
  async function change(op, args) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await sessions.ask(op, { room: id, ...args });
      close();
      if (op === 'delete') {
        drafts.delete(id);
        back();
        return;
      }
      if (op === 'respond') notify(args.allow ? tr('已回复电脑') : tr('已拒绝'));
      if (op === 'stop') notify(tr('已请求停止本轮'));
    } catch (e) {
      notify(e.message);
    } finally {
      pending.current = false;
      setBusy(false);
      refreshAll();
    }
  }
  async function send(e) {
    e.preventDefault();
    if (pending.current || !ready) return;
    const request = drafts.get(id)?.request || crypto.randomUUID();
    saveDraft(draft, files, request);
    const attachments = files.map((f) => f.id);
    const args = { room: id, new: fresh, text: draft };
    if (manage) {
      if (fresh) args.setup = target.current;
      else args.expected = controls.version;
      if (files.length) args.attachments = attachments;
    }
    pending.current = true;
    submit(draft || tr('发送 ') + files.length + tr(' 个附件'));
    try {
      if (files.length) {
        const controller = new AbortController();
        transfer.current = controller;
        uploading(0);
        await upload(sessions, id, files, controller.signal, uploading);
        if (!live.current || controller.signal.aborted) throw Error(tr('已取消传输'));
        transfer.current = null;
        uploading(null);
      }
      const ack = await sessions.ask('send', args, request);
      if (drafts.get(id)?.request === request) drafts.delete(id);
      refreshList();
      if (!live.current) return;
      setDraft('');
      stage([]);
      if (fresh) select(ack.room);
      else refresh();
    } catch (e) {
      if (attachments.length) sessions.ask('discard', { room: id, attachments }).catch(() => {});
      if (!live.current) return;
      notify(e.message);
      refresh();
    } finally {
      pending.current = false;
      transfer.current = null;
      submit('');
      uploading(null);
    }
  }
  const stop = !!controls?.turn;
  const detail = controls
    ? [
        provider(controls.source),
        controls.workspace === 'home' && controls.folder === '个人目录' ? tr('个人目录') : controls.folder,
        !fresh && roomStatus(view.room, label(view.room.state)),
      ]
        .filter(Boolean)
        .join(' · ')
    : fresh
      ? tr('使用电脑当前会话的工作目录和模型')
      : [provider(view?.room.source), view?.room.model, roomStatus(view?.room, label(view?.room.state))]
          .filter(Boolean)
          .join(' · ');
  return (
    <>
      <div className="bar chat-head peer-head">
        <Flat icon="left" label={tr('返回')} action={back} />
        <div className="info">
          <h1 className="truncate">
            {view?.room.title === '新会话' && !view.room.preview
              ? tr('新会话')
              : view?.room.title || tr('正在读取…')}
          </h1>
          <small className="muted">
            {view?.room.activity === 'compacting' ? activityText(view.room) : detail}
          </small>
        </div>
        {!fresh && (
          <button
            className="task-entry"
            disabled={!view || !!submitting}
            onClick={() => setTasks(true)}
            aria-label={tr('会话任务')}
          >
            <Icon name="layers" />
            {locale() === 'en' && view?.taskCount !== 1 ? 'Tasks' : tr('任务')}
            {view?.taskCount > 0 ? ' ' + view.taskCount : ''}
          </button>
        )}
        {!fresh && manage && (
          <Flat
            icon="more"
            label={tr('会话操作')}
            action={() => show('menu')}
            disabled={!!submitting || !online}
          />
        )}
      </div>
      {error && <Retry error={error} refresh={refresh} />}
      <Transcript view={view} submitting={submitting} notify={notify} progress={progress} />
      {manage && (
        <PendingBar
          view={view}
          onQuestion={(question) => show({ question })}
          onRetry={(retry) => show({ retry })}
        />
      )}
      {writable ? (
        <form className={'composer ' + (manage ? 'ai-composer' : 'peer-composer')} onSubmit={send}>
          {files.length > 0 && (
            <Staged
              files={files}
              pending={!!submitting}
              remove={(key) =>
                update(
                  draft,
                  files.filter((f) => f.id !== key),
                )
              }
            />
          )}
          <textarea
            className="draft"
            rows="1"
            ref={input}
            value={submitting ? '' : draft}
            readOnly={!!submitting}
            autoComplete="off"
            maxLength={view.sync >= 2 || manage ? 16000 : 2000}
            aria-label={tr('发送给 AI')}
            placeholder={submitting ? tr('正在发送…') : controls?.turn ? tr('补充指令…') : tr('发消息给 AI…')}
            onChange={(e) => update(e.target.value, files)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229)
                send(e);
            }}
          />
          {manage ? (
            <div className="composer-tools" inert={!!panel || openTasks}>
              <input
                ref={chooser}
                type="file"
                multiple
                hidden
                accept="image/jpeg,image/png,image/webp,image/gif,text/html,.html,.htm"
                onChange={chooseFiles}
              />
              <Flat
                icon="clip"
                label={tr('添加附件')}
                action={() => chooser.current.click()}
                disabled={!!submitting}
              />
              <ComposerControls
                controls={controls}
                open={() => show('params')}
                onFast={toggleFast}
                disabled={!online || !!submitting || busy}
              />
              {progress != null ? (
                <Flat
                  icon="x"
                  label={tr('取消上传')}
                  cls="abort-upload"
                  action={() => transfer.current?.abort()}
                />
              ) : null}
              {stop && (
                <Flat
                  icon="stop"
                  label={tr('停止本轮')}
                  cls="stop-turn"
                  action={() => change('stop', { turn: controls.turn })}
                  disabled={!!submitting || busy || !online}
                />
              )}
              <button className="flat send" type="submit" aria-label={tr('发送消息')} disabled={!ready}>
                <Icon name="upward" />
              </button>
            </div>
          ) : (
            <button className="flat send" type="submit" aria-label={tr('发送消息')} disabled={!ready}>
              <Icon name="upward" />
            </button>
          )}
          {progress != null && <progress className="upload-progress" max="100" value={progress} />}
        </form>
      ) : (
        view && (
          <div className="view-only">
            <Icon name="lock" />
            {tr('只读会话')}
          </div>
        )
      )}
      {openTasks && (
        <TaskSheet
          rooms={rooms}
          view={view}
          select={select}
          notify={notify}
          refreshParent={refreshAll}
          close={() => setTasks(false)}
        />
      )}
      {panel === 'params' && controls && (
        <ParameterSheet data={view} fresh={fresh} close={close} busy={busy} save={saveParams} />
      )}
      {panel === 'menu' && manage && (
        <RoomActions canDelete={canDelete} view={view} close={close} busy={busy} change={change} />
      )}
      {panel?.question && (
        <QuestionSheet question={panel.question} room={id} busy={busy} close={close} change={change} />
      )}
      {panel?.retry && <RetryDelivery row={panel.retry} busy={busy} close={close} change={change} />}
    </>
  );
}
function Connected() {
  const sessions = useSessions();
  const [page, setPage] = useState('home'),
    [room, setRoom] = useState(''),
    [end, setEnd] = useState(false),
    [tasks, setTasks] = useState(false);
  const [pages, setPages] = useState(1);
  const { phase } = useRelay();
  const [toast, setToast] = useState('');
  const timer = useRef(null),
    drafts = useRef(new Map());
  useEffect(() => () => clearTimeout(timer.current), []);
  const notify = (text) => {
    setToast(tr(text));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setToast(''), 3000);
  };
  const load = useCallback(async () => {
    const result = await sessions.ask('list');
    if (!Array.isArray(result.rooms)) throw Error(tr('电脑会话列表异常'));
    for (let i = 1; i < pages && result.rooms.length < result.total; i++) {
      const next = await sessions.ask('list', { offset: i * 40 });
      if (!next.rooms.length) break;
      result.rooms.push(...next.rooms);
    }
    // Older desktop versions included test fixtures in normal responses.
    const visible = result.rooms.filter((r) => !r.record && r.sessionKind !== 'debug');
    result.total = Math.max(visible.length, result.total - (result.rooms.length - visible.length));
    result.rooms = [...new Map(visible.map((r) => [r.id, r])).values()];
    return result;
  }, [pages]);
  // Keep the initial grant request alive if Settings is tapped before the first list arrives.
  const [hasCatalog, markLoaded] = useState(false);
  const catalog = useRemote(load, page === 'home' || tasks || !hasCatalog);
  useEffect(() => {
    if (catalog.data) markLoaded(true);
  }, [catalog.data]);
  useEffect(() => {
    clearTimeout(timer.current);
    setToast('');
  }, [page]);
  const home = () => {
    setTasks(false);
    setPage('home');
    catalog.refresh();
  };
  const chat = (id) => {
    setRoom(id);
    setPage('chat');
  };
  const { unread } = useMessages();
  const settings = () => setPage('settings');
  const full = catalog.data?.manage && catalog.data?.sync >= 2;
  const modern = full && catalog.data.sync >= 3;
  const openNew = (id, setup) => {
    if (!id) drafts.current.set('', { ...drafts.current.get(''), setup });
    chat(id);
  };
  useBack(1, page === 'home' ? null : page === 'direct' ? settings : home);
  return (
    <main className="screen">
      {phase !== 'online' && (
        <div className="rejoining" role="status">
          {tr('等待电脑重新连接…')}
        </div>
      )}
      {page === 'home' ? (
        <Home
          drafts={drafts.current}
          notify={notify}
          catalog={catalog}
          onOpen={chat}
          create={() => (full ? setPage('create') : chat(''))}
          more={() => setPages((n) => n + 1)}
        />
      ) : page === 'settings' ? (
        <Settings
          catalog={catalog.data}
          unread={unread}
          direct={() => setPage('direct')}
          unpair={() => setEnd(true)}
        />
      ) : page === 'direct' ? (
        <ComputerChat back={settings} notify={notify} />
      ) : page === 'create' ? (
        <NewConversation modern={modern} open={openNew} back={home} />
      ) : (
        <Conversation
          canDelete={catalog.data?.canDelete}
          key={room}
          id={room}
          select={chat}
          rooms={catalog.data?.rooms || []}
          drafts={drafts.current}
          back={home}
          refreshList={catalog.refresh}
          openTasks={tasks}
          setTasks={setTasks}
          notify={notify}
          canSend={catalog.data?.writable}
          full={full}
        />
      )}
      {(page === 'home' || page === 'settings') && (
        <BottomTabs page={page} home={home} settings={settings} unread={unread} />
      )}
      {end && (
        <Sheet title={tr('解除配对？')} close={() => setEnd(false)}>
          <p>{tr('下次需要重新输入配对码。手机会清空会话和草稿，电脑上保存的消息不受影响。')}</p>
          <div className="buttons">
            <button className="btn" onClick={() => setEnd(false)}>
              {tr('取消')}
            </button>
            <button className="btn red" onClick={() => relay.disconnect()}>
              {tr('解除配对')}
            </button>
          </div>
        </Sheet>
      )}
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </main>
  );
}

function App() {
  useLanguage();
  const { phase } = useRelay();
  const [paired, setPaired] = useState(false);
  useLayoutEffect(() => {
    if (phase === 'online') setPaired(true);
    if (['idle', 'error', 'dialing'].includes(phase)) setPaired(false);
  }, [phase]);
  return paired && !['idle', 'error', 'dialing'].includes(phase) ? (
    <Connected key={pairingEpoch()} />
  ) : (
    <Pairing />
  );
}
ready.then(() => createRoot(document.getElementById('root')).render(<App />));
