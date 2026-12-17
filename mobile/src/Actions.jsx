import { tr, locale } from '../../src/locale.mjs';
import { useState, useCallback } from 'react';
import { Icon, Sheet, useBack } from './ui.jsx';
import { MessageText } from './Markdown.jsx';
import { useSessions } from './Relay.jsx';
import { label, time, running, Retry, useRemote } from './remote.jsx';

const taskKind = (task) =>
  locale() === 'en'
    ? { ai: 'Terra Subagent', job: 'Command', monitor: 'Monitor', timer: 'Loop' }[task.key] || tr(task.kind)
    : task.kind;

export function RoomActions({ view, change, busy, close, canDelete = false }) {
  const { room, controls } = view;
  const [editing, edit] = useState(false),
    [title, set] = useState(room.title);
  if (editing === 'delete')
    return (
      <Sheet title={tr('删除会话？')} close={close}>
        <p className="room-target">{room.title}</p>
        <p className="room-warning">
          {tr(
            '将删除 Terra 中的消息、子会话、附件和定时任务。原始 Codex 记录和项目文件会保留。此操作无法撤销。',
          )}
        </p>
        <div className="buttons">
          <button type="button" className="btn" onClick={close}>
            {tr('取消')}
          </button>
          <button
            type="button"
            className="btn red"
            disabled={busy}
            onClick={() => change('delete', { confirmed: true, title: room.title, at: room.at })}
          >
            {tr('确认删除')}
          </button>
        </div>
      </Sheet>
    );
  if (editing)
    return (
      <Sheet title={tr('重命名会话')} close={close}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (title.trim()) change('rename', { title: title.trim() });
          }}
        >
          <input
            className="field"
            aria-label={tr('会话名称')}
            maxLength={68}
            autoFocus
            value={title}
            onChange={(e) => set(e.target.value)}
          />
          <div className="buttons">
            <button type="button" className="btn" onClick={close}>
              {tr('取消')}
            </button>
            <button className="btn primary" disabled={busy || !title.trim()}>
              {tr('保存')}
            </button>
          </div>
        </form>
      </Sheet>
    );
  return (
    <Sheet title={tr('会话操作')} close={close}>
      <p className="room-target">{room.title}</p>
      <div className="action-list">
        <button onClick={() => change('pin', { pinned: !room.pinned })} disabled={busy}>
          <Icon name="pin" />
          {room.pinned ? tr('取消置顶') : tr('置顶会话')}
        </button>
        <button onClick={() => edit(true)} disabled={busy}>
          <Icon name="compose" />
          {tr('重命名')}
        </button>
        {controls?.turn && (
          <button className="danger" onClick={() => change('stop', { turn: controls.turn })} disabled={busy}>
            <Icon name="stop" />
            {tr('停止本轮')}
          </button>
        )}
        {canDelete && (
          <button className="danger" type="button" onClick={() => edit('delete')} disabled={busy}>
            <Icon name="trash" />
            {tr('删除会话')}
          </button>
        )}
      </div>
    </Sheet>
  );
}
export function PendingBar({ view, onQuestion, onRetry }) {
  const questions = view?.questions || [],
    retry = view?.retry || [];
  if (!questions.length && !retry.length) return null;
  return (
    <div className="needs-action">
      {questions.map((q) => (
        <button key={q.id} onClick={() => onQuestion(q)}>
          <Icon name="message" />
          <span className="grow truncate">{q.title}</span>
          {q.input ? tr('等待回复') : tr('请求确认')}
          <Icon name="chevron2" />
        </button>
      ))}
      {retry.map((r) => (
        <button key={r.id} onClick={() => onRetry(r)}>
          <Icon name="reset" />
          <span className="grow truncate">{r.title || tr('附件')}</span>
          {r.stage === 'uncertain' ? tr('核对发送') : tr('发送失败')}
          <Icon name="chevron2" />
        </button>
      ))}
    </div>
  );
}
export function RetryDelivery({ row, busy, change, close }) {
  return (
    <Sheet title={tr('重新发送这条消息？')} close={close}>
      <p>{row.title || tr('附件')}</p>
      {row.stage === 'uncertain' && (
        <p className="warn">{tr('电脑没有收到上次的回执，请先核对会话，以免重复执行。')}</p>
      )}
      <div className="buttons">
        <button className="btn" onClick={close}>
          {tr('取消')}
        </button>
        <button className="btn primary" disabled={busy} onClick={() => change('retry', { id: row.id })}>
          {tr('重新发送')}
        </button>
      </div>
    </Sheet>
  );
}
export function QuestionSheet({ room, question: q, busy, change, close }) {
  const sessions = useSessions();
  const [values, set] = useState({});
  const fetch = useCallback(() => sessions.ask('question', { room, id: q.id }), [room, q.id]);
  const { data, error, refresh } = useRemote(fetch);
  const qs = data?.questions || [];
  const ready = qs.every((p) => typeof values[p.id] === 'string' && values[p.id].trim());
  const respond = (allow) => change('respond', { id: q.id, allow, answers: allow ? values : {} });
  return (
    <Sheet title={q.input ? tr('回复 AI') : tr('确认电脑操作')} close={close}>
      {error ? (
        <Retry error={error} refresh={refresh} />
      ) : !data ? (
        <p>{tr('正在读取请求…')}</p>
      ) : (
        <>
          <div className="question-body">
            <div className="param-context">
              <Icon name="message" />
              <span className="truncate">{data.title}</span>
            </div>
            {data.reason && <p>{String(data.reason)}</p>}
            {qs.length ? (
              qs.map((p, i) => (
                <section key={p.id} className="user-question">
                  <h3>{p.header || tr('问题 ') + (i + 1)}</h3>
                  <p>{p.question}</p>
                  {(p.options || []).map((o, n) => (
                    <button
                      key={n}
                      aria-pressed={values[p.id] === o.label}
                      onClick={() => set({ ...values, [p.id]: o.label })}
                    >
                      <span className="grow">
                        {o.label}
                        {o.description && <small>{o.description}</small>}
                      </span>
                      {values[p.id] === o.label && <Icon name="check" />}
                    </button>
                  ))}
                  <textarea
                    aria-label={tr('回复 ') + (i + 1)}
                    placeholder={tr('输入回复')}
                    maxLength={4096}
                    rows="2"
                    value={Object.hasOwn(values, p.id) ? values[p.id] : ''}
                    onChange={(e) => set({ ...values, [p.id]: e.target.value })}
                  />
                </section>
              ))
            ) : (
              <>
                <p>{tr('请核对以下操作，仅在确认内容后允许本次执行。')}</p>
                {data.cwd && <small className="muted selectable">{String(data.cwd)}</small>}
                <pre>
                  {typeof data.details === 'string' ? data.details : JSON.stringify(data.details, null, 2)}
                </pre>
              </>
            )}
          </div>
          <div className="buttons">
            <button className="btn" disabled={busy} onClick={() => respond(false)}>
              {tr('拒绝')}
            </button>
            <button className="btn primary" disabled={!ready || busy} onClick={() => respond(true)}>
              {qs.length ? tr('提交回复') : tr('允许本次')}
            </button>
          </div>
        </>
      )}
    </Sheet>
  );
}

function TaskDetail({ task, room, back, notify, refreshParent, close }) {
  const sessions = useSessions();
  const [text, set] = useState(''),
    [busy, wait] = useState(false),
    [confirm, ask] = useState(''),
    [older, prepend] = useState([]),
    [cursor, setCursor] = useState(null);
  const { key: kind, id } = task;
  const fetch = useCallback(() => sessions.ask('task', { room, id, kind }), [room, id, kind]);
  const { data, error, refresh } = useRemote(fetch);
  const state = data?.state || task.state;
  const before = cursor ?? data?.older;
  useBack(3, confirm ? () => ask('') : back);
  const [request, setRequest] = useState(null);
  async function act(action) {
    if (busy) return;
    wait(true);
    const args = { room, id, kind, action, text: text.trim(), turn: data?.turn || '' };
    const signature = JSON.stringify(args);
    const key = signature === request?.signature ? request.key : crypto.randomUUID();
    setRequest({ key, signature });
    try {
      await sessions.ask('taskAction', args, key);
      if (action === 'continue') set('');
      setRequest(null);
      notify(action === 'continue' ? tr('已发送追问') : tr('已提交操作'));
      refreshParent();
    } catch (e) {
      notify(e.message);
    } finally {
      ask('');
      wait(false);
      refresh();
    }
  }
  async function load() {
    wait(true);
    try {
      const res = await sessions.ask('task', { room, id, kind, before });
      prepend((v) => [...res.messages, ...v]);
      setCursor(res.older);
    } catch (e) {
      notify(e.message);
    } finally {
      wait(false);
    }
  }
  const messages = [...new Map([...older, ...(data?.messages || [])].map((m) => [m.id, m])).values()];
  const canStop = (kind === 'ai' && data?.turn) || (['job', 'monitor'].includes(kind) && state === 'running');
  return (
    <Sheet title={task.title} close={close}>
      <div className="between task-caption">
        <button onClick={back}>
          <Icon name="left" />
          {tr('全部任务')}
        </button>
        <span>
          {taskKind(task)} · {label(state)}
        </span>
      </div>
      {error ? (
        <Retry error={error} refresh={refresh} />
      ) : !data ? (
        <p>{tr('正在读取任务…')}</p>
      ) : (
        <>
          <div className="task-output">
            {before > 0 && (
              <button className="older" onClick={load} disabled={busy}>
                {tr('查看更早消息')}
              </button>
            )}
            {messages.map((m) =>
              m.role === 'ai' ? (
                <div className="task-chat assistant" key={m.id}>
                  <MessageText
                    room={room}
                    task={id}
                    msg={m}
                    notify={notify}
                    canExpand={data.canExpand}
                    source={data.source}
                  />
                </div>
              ) : (
                <div key={m.id} className="task-chat">
                  <small className="blue">
                    {m.role === 'me' ? tr('指令') : tr('进度')} · {time(m.at, true)}
                  </small>
                  <MessageText room={room} task={id} msg={m} notify={notify} canExpand={data.canExpand} />
                </div>
              ),
            )}
            {kind === 'ai' && !messages.length && <p>{tr('等待任务更新')}</p>}
            {kind === 'timer' && (
              <>
                <p>{data.prompt}</p>
                {data.next > 0 && (
                  <p>
                    {tr('下次运行 ·')} {new Date(data.next).toLocaleString(locale())}
                  </p>
                )}
              </>
            )}
            {kind === 'job' && (
              <>
                {data.partial && <small className="muted">{tr('以下为最新输出')}</small>}
                <pre>{data.output || tr('暂无输出')}</pre>
                {data.exit != null && (
                  <small>
                    {tr('退出码')} {data.exit}
                  </small>
                )}
              </>
            )}
            {kind === 'monitor' && (
              <>
                <p>
                  {tr('已收到')} {data.events} {tr('条事件')}
                  {data.reason ? ' · ' + data.reason : ''}
                </p>
                {data.recent?.map((r, i) => (
                  <pre key={i}>
                    {time(r.at)}　{r.text}
                  </pre>
                ))}
              </>
            )}
          </div>
          {confirm ? (
            <div className="buttons">
              <button className="btn" onClick={() => ask('')}>
                {tr('返回')}
              </button>
              <button className="btn red" disabled={busy} onClick={() => act(confirm)}>
                {confirm === 'cancel' ? tr('确认取消任务') : tr('确认停止')}
              </button>
            </div>
          ) : (
            <>
              {data.canContinue && (
                <form
                  className="child-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (text.trim()) act('continue');
                  }}
                >
                  <textarea
                    rows="1"
                    maxLength={16000}
                    placeholder={tr('继续追问…')}
                    aria-label={tr('追问任务')}
                    value={text}
                    onChange={(e) => set(e.target.value)}
                    disabled={busy}
                  />
                  <button className="flat send" aria-label={tr('发送追问')} disabled={busy || !text.trim()}>
                    <Icon name="upward" />
                  </button>
                </form>
              )}
              {canStop && (
                <button className="btn wide danger" disabled={busy} onClick={() => ask('stop')}>
                  {tr('停止任务')}
                </button>
              )}
              {kind === 'timer' && ['scheduled', 'paused'].includes(state) && (
                <div className="buttons">
                  <button
                    className="btn"
                    disabled={busy}
                    onClick={() => act(state === 'paused' ? 'resume' : 'pause')}
                  >
                    {state === 'paused' ? tr('恢复任务') : tr('暂停任务')}
                  </button>
                  <button className="btn danger" disabled={busy} onClick={() => ask('cancel')}>
                    {tr('取消任务')}
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </Sheet>
  );
}
export function TaskSheet({ rooms, view, select, close, notify, refreshParent }) {
  const sessions = useSessions();
  const [choose, setChoose] = useState(false),
    [selected, detail] = useState(null),
    [extra, append] = useState([]),
    [busy, wait] = useState(false);
  const room = view?.room.id;
  const tasks = [...new Map([...(view?.tasks || []), ...extra].map((t, i) => [t.id || i, t])).values()];
  async function more() {
    wait(true);
    try {
      const res = await sessions.ask('tasks', { room, offset: tasks.length });
      append((prev) => [...prev, ...res.tasks]);
    } catch (e) {
      notify(e.message);
    } finally {
      wait(false);
    }
  }
  if (selected)
    return (
      <TaskDetail
        task={selected}
        room={room}
        close={close}
        back={() => detail(null)}
        refreshParent={refreshParent}
        notify={notify}
      />
    );
  return (
    <Sheet title={tr('会话任务')} close={close}>
      <button className="task-selector" onClick={() => setChoose(!choose)} aria-expanded={choose}>
        <Icon name="message" />
        <b className="truncate grow">{view?.room.title || tr('正在读取')}</b>
        <Icon name="down" />
      </button>
      {choose ? (
        <div className="room-picks">
          {rooms.map((r) => (
            <button
              className="row"
              key={r.id}
              onClick={() => {
                select(r.id);
                setChoose(false);
              }}
            >
              <span className="grow truncate">{r.title}</span>
              {r.id === room && <Icon name="check" />}
            </button>
          ))}
        </div>
      ) : view ? (
        <div className="live-tasks">
          {tasks.length ? (
            tasks.map((task, i) => {
              const clickable = !!(view.manage && task.key && task.id);
              const Element = clickable ? 'button' : 'div';
              return (
                <Element
                  key={task.id || i}
                  className="row live-task"
                  onClick={clickable ? () => detail(task) : undefined}
                >
                  <div className="grow">
                    <b>{task.title}</b>
                    <small>
                      {taskKind(task)} · {time(task.at, true)}
                    </small>
                  </div>
                  <span className={running(task.state) ? 'green' : 'muted'}>{label(task.state)}</span>
                  {clickable && <Icon name="chevron2" />}
                </Element>
              );
            })
          ) : (
            <p>{tr('当前会话暂无任务')}</p>
          )}
          {view.taskCount > tasks.length && view.sync >= 2 && (
            <button className="older" disabled={busy} onClick={more}>
              {tr('加载更多任务')}
            </button>
          )}
        </div>
      ) : (
        <p>{tr('正在读取任务…')}</p>
      )}
    </Sheet>
  );
}
