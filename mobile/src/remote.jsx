import { tr, dateLabel } from '../../src/locale.mjs';
import { useState, useCallback, useEffect, useRef } from 'react';
import { relay, useSessions } from './Relay.jsx';
export { running, label, time, useRemote, Retry };
const running = (s) => ['queued', 'running', 'waiting', 'stopping'].includes(s);
const labels = () => ({
  paused: tr('已暂停'),
  delivered: tr('已送达'),
  sent: tr('已发送'),
  idle: tr('就绪'),
  scheduled: tr('已计划'),
  queued: tr('排队中'),
  running: tr('进行中'),
  waiting: tr('等待中'),
  done: tr('已完成'),
  completed: tr('已完成'),
  succeeded: tr('已完成'),
  failed: tr('失败'),
  interrupted: tr('已中断'),
  cancelled: tr('已取消'),
  stopped: tr('已停止'),
  stopping: tr('正在停止'),
  uncertain: tr('待核对'),
  sending: tr('发送中'),
  read: tr('已读'),
});
const label = (s) => labels()[s] || s;
function time(at, day = false) {
  if (!at) return '';
  const d = new Date(at);
  if (day && d.toDateString() !== new Date().toDateString()) return dateLabel(d);
  return [d.getHours(), d.getMinutes()].map((x) => String(x).padStart(2, '0')).join(':');
}
// One read in flight per surface. Coalesce changes while a request is pending.
function useRemote(fetch, active = true, interval = 20000) {
  const sessions = useSessions();
  const [data, setData] = useState(null),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(false);
  const current = useRef(null);
  const revision = useRef(0);
  // An acknowledged edit takes priority over a read started before the edit.
  const replace = useCallback((next) => {
    revision.current++;
    setData(next);
    setError('');
  }, []);
  const refresh = useCallback(() => current.current?.(), []);
  useEffect(() => {
    if (!active) return;
    let dead = false,
      pending = false,
      again = false;
    async function update() {
      if (dead || document.hidden || relay.snapshot().phase !== 'online') return;
      if (pending) {
        again = true;
        return;
      }
      pending = true;
      const ticket = revision.current;
      setLoading(true);
      try {
        const result = await fetch();
        if (!dead && revision.current === ticket) {
          setData(result);
          setError('');
        }
      } catch (e) {
        if (!dead && revision.current === ticket) setError(e.message);
      } finally {
        pending = false;
        if (!dead) {
          setLoading(false);
          if (again) {
            again = false;
            update();
          }
        }
      }
    }
    current.current = update;
    const unsub = sessions.subscribe(update);
    const focus = () => {
      if (!document.hidden) update();
    };
    document.addEventListener('visibilitychange', focus);
    const timer = setInterval(focus, interval);
    update();
    return () => {
      clearInterval(timer);
      dead = true;
      unsub();
      current.current = null;
      document.removeEventListener('visibilitychange', focus);
    };
  }, [fetch, active, interval, sessions]);
  return { data, error, loading, refresh, replace };
}

function Retry({ error, refresh }) {
  return (
    <div className="remote-retry" role="status">
      {tr(error)}
      <button onClick={refresh} className="blue">
        {tr('重试')}
      </button>
    </div>
  );
}
