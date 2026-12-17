import { tr } from '../../src/locale.mjs';
import { useMemo, useRef, useState } from 'react';
import { Flat, Icon, Sheet, useBack } from './ui.jsx';
import { useRelay, useSessions } from './Relay.jsx';
import { useRemote, Retry } from './remote.jsx';
import { FastSwitch, parameters, intensity, provider } from './Parameters.jsx';

function Picker({ title, options, current, choose, close }) {
  return (
    <Sheet title={title} close={close}>
      <div className="folder-options new-options">
        {options.map(({ id, name, title }) => (
          <button key={id} aria-pressed={id === current} onClick={() => choose(id)}>
            <span className="grow truncate">
              {id === 'home' ? tr('个人目录') : name}
              {title && <small className="truncate">{title}</small>}
            </span>
            {id === current && <Icon name="check" />}
          </button>
        ))}
      </div>
    </Sheet>
  );
}
const stateLabel = () => ({ login: tr('请在电脑登录'), unavailable: tr('暂不可用'), loading: tr('读取中…') });
export function NewConversation({ modern, back, open }) {
  const sessions = useSessions();
  const { phase } = useRelay();
  const [choice, choose] = useState(null);
  const [settings, update] = useState({});
  const [picker, show] = useState('');
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const receipt = useRef({}),
    submitting = useRef(false);
  // Pin the first returned folder, even when the desktop switches rooms.
  const load = useMemo(() => {
    let context = choice;
    let first = true;
    return async () => {
      const response = await sessions.ask('setup', { room: '', ...context, creating: true, open: first });
      const c = response.controls;
      if (
        !c ||
        !response.sources?.includes(c.source) ||
        !c.workspace ||
        (context && (context.source !== c.source || context.workspace !== c.workspace))
      )
        throw Error(tr('请重新读取电脑账号和工作目录'));
      first = false;
      context = { source: c.source, workspace: c.workspace };
      return { ...response, context, choice };
    };
  }, [choice, sessions]);
  const { data, error: readError, refresh } = useRemote(load);
  const c = data?.controls;
  const switching = !!data && choice !== data.choice;
  const accounts = data?.accounts || data?.sources.map((source) => ({ source })) || [];
  const selected = accounts.find((a) => a.source === c?.source);
  const needsLogin = c?.loginRequired || selected?.state === 'login';
  const unavailable = c?.mode === 'error' || selected?.state === 'unavailable';
  const pending = switching || c?.mode === 'connecting' || selected?.state === 'loading';
  const blocked = !c || busy || !!readError || phase !== 'online' || pending || unavailable || needsLogin;
  const { model, models, effort, efforts, canFast, fast } = parameters(c, settings);
  const close = () => show('');
  useBack(2, busy ? () => {} : null);
  function change(patch) {
    close();
    const next = { ...data.context, ...patch };
    if (!switching && next.source === c.source && next.workspace === c.workspace && !readError) return;
    choose(next);
    if (next.source !== c.source) update({});
    fail('');
  }
  function changeModel(id) {
    close();
    if (id === (settings.model || '')) return;
    const next = parameters(c, { model: id });
    update(
      id
        ? {
            model: id,
            ...(next.efforts.includes(settings.effort) && { effort: settings.effort }),
            ...(next.canFast && settings.fast != null && { fast: settings.fast }),
          }
        : {},
    );
    fail('');
  }
  async function create() {
    if (blocked || submitting.current) return;
    const setup = { ...data.context, settings };
    if (!modern) return open('', setup);
    const key = JSON.stringify(setup);
    if (receipt.current.key !== key) receipt.current = { key, id: crypto.randomUUID() };
    submitting.current = true;
    setBusy(true);
    fail('');
    try {
      const result = await sessions.ask('create', { room: '', setup }, receipt.current.id);
      if (!result.room) throw Error(tr('电脑没有确认新会话，请重试'));
      open(result.room);
    } catch (e) {
      fail(e.message);
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <div className="bar chat-head new-heading">
        <Flat icon="left" label={tr('返回')} action={back} disabled={busy} />
        <h1>{tr('新建会话')}</h1>
        <Flat
          icon="reset"
          label={tr('刷新电脑账号')}
          action={() => {
            if (data) choose({ ...data.context });
            else refresh();
          }}
          disabled={busy || phase !== 'online'}
        />
      </div>
      <div className="scroll create-options">
        {readError && <Retry error={readError} refresh={refresh} />}
        {!data && !readError && (
          <div className="empty" role="status">
            {tr('正在读取电脑账号…')}
          </div>
        )}
        {c && (
          <>
            <h2>{tr('Codex 账号')}</h2>
            <div className="account-choices" role="group" aria-label={tr('CLI 来源')}>
              {accounts.map(({ source, state }, index) => (
                <button
                  key={source}
                  aria-label={provider(source)}
                  aria-pressed={source === (choice?.source || c.source)}
                  disabled={busy || phase !== 'online'}
                  onClick={() => change({ source })}
                >
                  <span className="between">
                    <Icon name="terminal" />
                    <i>{source === (choice?.source || c.source) && <Icon name="check" />}</i>
                  </span>
                  <b>{provider(source)}</b>
                  <small>{stateLabel()[state] || (index ? tr('电脑账号') : tr('默认账号'))}</small>
                </button>
              ))}
            </div>
            {pending && !readError ? (
              <p className="settings-note" role="status">
                {tr('正在读取账号参数…')}
              </p>
            ) : needsLogin ? (
              <p className="warn">
                {tr('请在电脑登录')} {provider(c.source)} {tr('后刷新。')}
              </p>
            ) : unavailable ? (
              <p className="warn">{tr('此账号暂不可用，请检查电脑端或切换账号。')}</p>
            ) : null}
            <div className="between model-heading">
              <h2>{tr('模型')}</h2>
              <button className="blue" disabled={blocked} onClick={() => update({})}>
                {tr('恢复默认')}
              </button>
            </div>
            <button
              className="choice-row"
              aria-label={tr('新会话模型')}
              disabled={blocked}
              onClick={() => show('model')}
            >
              <Icon name="codex" />
              <span className="grow truncate">{pending ? tr('读取中…') : model || tr('跟随 CLI 默认')}</span>
              {!pending && !settings.model && model && <small>{tr('默认')}</small>}
              <Icon name="down" />
            </button>
            {!pending && !!efforts.length && (
              <>
                <h2>{tr('推理强度')}</h2>
                <div className="efforts">
                  {efforts.map((level) => (
                    <button
                      key={level}
                      disabled={blocked}
                      aria-pressed={effort === level}
                      onClick={() => update({ ...settings, effort: level })}
                    >
                      {intensity(level)}
                    </button>
                  ))}
                </div>
              </>
            )}
            <FastSwitch
              fast={!pending && fast}
              canFast={pending || canFast}
              disabled={blocked}
              onChange={(fast) => update({ ...settings, fast })}
            />
            <h2>{tr('工作目录')}</h2>
            <button
              className="choice-row"
              aria-label={tr('工作目录')}
              disabled={busy || switching || phase !== 'online'}
              onClick={() => show('folder')}
            >
              <Icon name="folder" />
              <span className="grow truncate">{c.workspace === 'home' ? tr('个人目录') : c.folder}</span>
              <Icon name="down" />
            </button>
          </>
        )}
      </div>
      <div className="create-actions">
        {error && (
          <p role="alert" className="warn">
            {error}
          </p>
        )}
        <button className="btn primary wide" disabled={blocked} onClick={create}>
          {busy ? tr('正在创建…') : tr('创建会话')}
        </button>
      </div>
      {picker === 'model' && (
        <Picker
          title={tr('选择模型')}
          current={settings.model || ''}
          close={close}
          options={[{ id: '', name: tr('跟随 CLI 默认') }, ...models.map((m) => ({ id: m.id, name: m.id }))]}
          choose={changeModel}
        />
      )}
      {picker === 'folder' && (
        <Picker
          title={tr('工作目录')}
          current={c.workspace}
          close={close}
          options={data.workspaces}
          choose={(workspace) => change({ workspace })}
        />
      )}
    </>
  );
}
