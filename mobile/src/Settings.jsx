import { tr, dateLabel } from '../../src/locale.mjs';
import { useCallback, useRef } from 'react';
import { Language } from './Language.jsx';
import { Icon, Flat } from './ui.jsx';
import { useRelay, useSessions } from './Relay.jsx';
import { useRemote, Retry, time } from './remote.jsx';
import { provider } from './Parameters.jsx';

export function BottomTabs({ page, home, settings, unread }) {
  return (
    <nav className="bottom-tabs" aria-label={tr('主导航')} role="tablist">
      <button role="tab" aria-selected={page === 'home'} onClick={home}>
        <Icon name="message" />
        {tr('对话')}
      </button>
      <button role="tab" aria-selected={page === 'settings'} onClick={settings}>
        <span>
          <Icon name="settings" />
          {unread > 0 && <i aria-hidden="true" />}
        </span>
        {tr('设置')}
      </button>
    </nav>
  );
}

function date(at) {
  const d = new Date(at);
  return dateLabel(d) + ' ' + time(at);
}
function QuotaRow({ account }) {
  const { source, used, state, resetsAt, stale, pending, refreshedAt } = account;
  const valid = typeof used === 'number' && used >= 0 && used <= 100;
  const waiting = pending || state === 'loading';
  const empty =
    state === 'login'
      ? tr('请在电脑登录')
      : state === 'unavailable'
        ? tr('电脑端不可用')
        : waiting
          ? tr('正在读取…')
          : tr('暂未获取周额度');
  const name = provider(source);
  const remaining = valid ? Math.round((100 - used) * 100) / 100 : null;
  return (
    <article className="quota-row" data-spent={valid && used >= 100}>
      <div className="between">
        <span className="source-label">
          <Icon name="terminal" />
          {name}
        </span>
        {valid ? (
          <span className="balance">
            {tr('剩余')} <b>{remaining}%</b>
          </span>
        ) : (
          <small>{empty}</small>
        )}
      </div>
      {valid && (
        <>
          <div
            className="usage-track"
            role="meter"
            aria-label={name + tr(' 本周已用')}
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow={used}
          >
            <div style={{ width: used + '%' }} />
          </div>
          <small className="between">
            <span>
              {tr('已用')} {used}%
            </span>
            <span>{resetsAt > 0 ? date(resetsAt * 1000) + tr(' 重置') : tr('重置时间待更新')}</span>
          </small>
          {stale && !waiting && (
            <small className="warn">
              {tr('刷新失败')}
              {refreshedAt ? tr('，显示 ') + date(refreshedAt) + tr(' 的额度') : ''}
            </small>
          )}
        </>
      )}
    </article>
  );
}

function WeeklyQuota({ catalog }) {
  const sessions = useSessions();
  const requested = useRef(true);
  const load = useCallback(async () => {
    // Only entry and deliberate refresh start a CLI read. Desktop change events
    // fetch the cached result without triggering another round of RPCs.
    const refresh = requested.current;
    requested.current = false;
    const data = await sessions.ask('quota', { room: '', refresh });
    if (!Array.isArray(data.accounts)) throw Error(tr('电脑未返回账号列表'));
    return data;
  }, [sessions]);
  const enabled = !!catalog?.manage && catalog.sync >= 3;
  const remote = useRemote(load, enabled, 60000);
  const { data, error, loading } = remote;
  const refresh = () => {
    requested.current = true;
    remote.refresh();
  };
  const pending = data?.accounts.some((a) => a.pending);
  const { phase } = useRelay();
  return (
    <section className="quota-section" aria-label={tr('Codex 周额度')}>
      <div className="between settings-section">
        <h2>{tr('Codex 周额度')}</h2>
        {enabled && (
          <Flat
            cls={pending ? 'is-pending' : ''}
            disabled={loading || pending || phase !== 'online'}
            label={tr('刷新额度')}
            icon="reset"
            action={refresh}
          />
        )}
      </div>
      <div className="settings-card">
        {!enabled ? (
          <p className="settings-note">
            {!catalog
              ? tr('正在读取电脑授权…')
              : !catalog.manage
                ? tr('需要电脑授权同步操作')
                : tr('更新电脑端后可查看周额度')}
          </p>
        ) : (
          <>
            {error && <Retry error={error} refresh={refresh} />}
            {!data && !error && (
              <p className="settings-note" role="status">
                {tr('正在读取电脑的账号额度…')}
              </p>
            )}
            {data?.accounts.map((account) => (
              <QuotaRow account={account} key={account.source} />
            ))}
            {data?.accounts.length === 0 && <p className="settings-note">{tr('电脑还没有可用账号')}</p>}
          </>
        )}
      </div>
    </section>
  );
}
export function Settings({ catalog, unread, direct, unpair }) {
  const { phase, ms, pairedUntil } = useRelay();
  const online = phase === 'online';
  const scope = !catalog
    ? tr('正在读取授权…')
    : catalog.manage
      ? tr('同步操作')
      : catalog?.writable
        ? tr('允许发送')
        : tr('只读');
  return (
    <>
      <div className="bar">
        <h1>{tr('设置')}</h1>
      </div>
      <div className="scroll preferences">
        <section className="settings-card" aria-label={tr('电脑连接')}>
          <div className="computer-summary">
            <span className="computer-glyph">
              <Icon name="laptop" />
            </span>
            <div className="grow">
              <div className="between">
                <h2>{tr('我的电脑')}</h2>
                <small className={online ? 'online' : ''}>
                  {online ? tr('在线') + (ms > 0 ? ' · ' + ms + ' ms' : '') : tr('重连中')}
                </small>
              </div>
              <small>
                {scope}
                {pairedUntil > 0 && ' · ' + date(pairedUntil) + tr(' 到期')}
              </small>
            </div>
          </div>
          <button className="computer-link" aria-label={tr('电脑消息')} onClick={direct}>
            <Icon name="message" />
            <span className="grow">{tr('电脑消息')}</span>
            {unread > 0 && <b>{unread > 99 ? '99+' : unread}</b>}
            <Icon name="chevron2" />
          </button>
        </section>
        <Language />
        <WeeklyQuota catalog={catalog} />
        <button className="unpair-button" onClick={unpair}>
          {tr('解除配对')}
        </button>
      </div>
    </>
  );
}
