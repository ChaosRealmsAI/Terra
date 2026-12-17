import { tr } from '../../src/locale.mjs';
import { useState, useRef, useCallback } from 'react';
import { Icon, Sheet } from './ui.jsx';
import { useSessions } from './Relay.jsx';
import { useRemote, Retry } from './remote.jsx';

const levels = () => ({
  none: tr('无'),
  minimal: tr('最低'),
  low: tr('低'),
  medium: tr('中'),
  high: tr('高'),
  xhigh: tr('超高'),
  max: tr('最高'),
  ultra: tr('极高'),
  persistent: tr('持久'),
});
export const intensity = (value) => levels()[value] || value || tr('默认');
export const provider = (value) => (value === 'codex' ? 'Codex' : value === 'wcodex' ? 'wCodex' : value);

// Match desktop/chat.js options(). Explicit choices survive in the room,
// defaults stay inherited, and a running turn displays its actual parameters.
export function parameters(c, settings = c?.settings || {}, actual = false) {
  const models = c?.models || [],
    local = c?.defaults || {},
    used = actual ? c?.effective || {} : {};
  const model =
    used.model ||
    settings.model ||
    local.model ||
    models.find((m) => m.default)?.id ||
    c?.effective?.model ||
    '';
  const current = models.find((m) => m.id === model);
  const efforts = current?.efforts || [];
  const effort =
    used.effort ||
    settings.effort ||
    (efforts.includes(local.effort) ? local.effort : current?.effort || local.effort || '');
  const canFast = !!current?.fast;
  const fast = canFast && (used.fast ?? settings.fast ?? local.fast ?? false);
  return { model, efforts, effort, canFast, fast, models };
}
export function FastSwitch({ fast, canFast, disabled, onChange, compact = false }) {
  const hint = canFast ? (fast ? tr('关闭 Fast') : tr('开启 Fast')) : tr('当前模型不支持 Fast');
  return (
    <button
      type="button"
      className="fast-toggle"
      role="switch"
      aria-checked={!!fast}
      aria-label="Fast"
      title={hint}
      disabled={disabled || !canFast}
      onMouseDown={compact ? (event) => event.preventDefault() : undefined}
      onClick={() => onChange(!fast)}
    >
      <Icon name="bolt" />
      <span className={compact ? undefined : 'grow'}>Fast</span>
      {!canFast && !compact && <small>{tr('当前模型不支持')}</small>}
      <i aria-hidden="true" />
    </button>
  );
}
export function ComposerControls({ controls: c, open, disabled, onFast }) {
  const { model, effort, fast, canFast } = parameters(c, c.settings, !!c.turn);
  return (
    <>
      <button
        className="param-line"
        aria-label={tr('会话参数')}
        type="button"
        onClick={open}
        disabled={disabled}
      >
        <span className="truncate">{model || tr('默认模型')}</span>
        {effort && <span className="effort-level">{intensity(effort)}</span>}
        <Icon name={c.locked ? 'lock' : 'down'} />
      </button>
      <FastSwitch
        compact
        fast={fast}
        canFast={canFast}
        disabled={disabled || c.locked || !!c.turn}
        onChange={onFast}
      />
    </>
  );
}
export function ParameterSheet({ data, fresh, save, close, busy }) {
  const sessions = useSessions();
  const [initial] = useState(data.controls);
  const [settings, set] = useState(initial.settings || {});
  const [choice, choose] = useState(null);
  const [folder, showFolder] = useState(false);
  const [error, fail] = useState('');
  const switched = useRef(false);
  const load = useCallback(async () => {
    const response = await sessions.ask('setup', { room: '', ...choice, open: !switched.current });
    switched.current = true;
    return response;
  }, [choice]);
  const remote = useRemote(load, !!choice);
  const context = choice ? remote.data : data;
  const c = context?.controls || initial;
  const loading = choice && (!context || c.source !== choice.source || c.workspace !== choice.workspace);
  const { model, efforts, effort, fast, canFast, models } = parameters(c, settings, !!c.turn);
  const outdated = !fresh && data.controls.version !== initial.version;
  const locked = !!(busy || loading || c.locked || outdated);
  const changeContext = (patch) => {
    switched.current = false;
    choose({ source: c.source, workspace: c.workspace, ...patch });
    set({});
    showFolder(false);
    fail('');
  };
  const changeModel = (id) => {
    const next = { ...settings, model: id };
    const after = parameters(c, { model: id });
    if (!after.efforts.includes(settings.effort || effort)) next.effort = after.effort;
    if (!after.canFast) next.fast = false;
    set(next);
  };
  async function apply() {
    if (locked) return;
    try {
      await save({ ...context, controls: { ...c, settings } }, initial.version);
      close();
    } catch (e) {
      fail(e.message);
    }
  }
  return (
    <Sheet title={tr('会话参数')} close={busy ? () => {} : close}>
      <div className="param-scroll">
        {fresh ? (
          <>
            <div className="source-tabs" aria-label={tr('AI 来源')}>
              {(data.sources || []).map((src) => (
                <button
                  key={src}
                  aria-pressed={src === c.source}
                  disabled={busy || !!loading}
                  onClick={() => changeContext({ source: src })}
                >
                  {provider(src)}
                </button>
              ))}
            </div>
            <button
              className="folder-choice"
              disabled={busy || !!loading}
              onClick={() => showFolder(!folder)}
              aria-expanded={folder}
            >
              <Icon name="folder" />
              <span className="truncate grow">{c.workspace === 'home' ? tr('个人目录') : c.folder}</span>
              <span>{tr('工作目录')}</span>
              <Icon name="down" />
            </button>
            {folder && (
              <div className="folder-options">
                {(context?.workspaces || []).map((w) => (
                  <button key={w.id} onClick={() => changeContext({ workspace: w.id })}>
                    <span className="grow truncate">
                      {w.id === 'home' ? tr('个人目录') : w.name}
                      {w.title && <small className="truncate">{w.title}</small>}
                    </span>
                    {w.id === c.workspace && <Icon name="check" />}
                  </button>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="param-context">
            <Icon name="folder" />
            {provider(c.source)}
            <span>·</span>
            <span className="truncate">{c.workspace === 'home' ? tr('个人目录') : c.folder}</span>
          </div>
        )}
        {choice && remote.error && <Retry error={remote.error} refresh={remote.refresh} />}
        {outdated ? (
          <p className="warn">{tr('电脑上的参数已变更，请关闭后重新查看。')}</p>
        ) : c.locked ? (
          <p className="hint">{tr('本轮结束后可以修改参数。')}</p>
        ) : c.loginRequired ? (
          <p className="warn">
            {tr('请先在电脑登录')} {provider(c.source)}。
          </p>
        ) : null}
        <div className="param-heading">
          {tr('模型')}
          <button className="blue" disabled={locked} onClick={() => set({})}>
            <Icon name="reset" />
            {tr('恢复默认')}
          </button>
        </div>
        {loading ? (
          <p>{tr('正在读取工作目录…')}</p>
        ) : (
          <>
            <div className="model-picker">
              {models.map((m) => (
                <button
                  key={m.id}
                  aria-pressed={model === m.id}
                  disabled={locked}
                  onClick={() => changeModel(m.id)}
                >
                  <span className="grow truncate">{m.id}</span>
                  {(c.defaults?.model ? c.defaults.model === m.id : m.default) && <small>{tr('默认')}</small>}
                  {model === m.id && <Icon name="check" />}
                </button>
              ))}
              {!models.length && (
                <p>{c.mode === 'connecting' ? tr('正在读取电脑模型…') : model || tr('跟随电脑默认模型')}</p>
              )}
            </div>
            {!!efforts.length && (
              <>
                <div className="param-heading">{tr('推理强度')}</div>
                <div className="efforts">
                  {efforts.map((level) => (
                    <button
                      key={level}
                      aria-pressed={level === effort}
                      disabled={locked}
                      onClick={() => set({ ...settings, effort: level })}
                    >
                      {intensity(level)}
                    </button>
                  ))}
                </div>
              </>
            )}
            <FastSwitch
              fast={fast}
              canFast={canFast}
              disabled={locked}
              onChange={(fast) => set({ ...settings, fast })}
            />
          </>
        )}
      </div>
      {error && (
        <p role="alert" className="warn">
          {error}
        </p>
      )}
      <button className="btn primary wide" disabled={locked || !!(choice && remote.error)} onClick={apply}>
        {busy ? tr('正在同步…') : fresh ? tr('使用这些参数') : tr('同步到电脑')}
      </button>
    </Sheet>
  );
}
