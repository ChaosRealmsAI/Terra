import { tr } from '../../src/locale.mjs';
import { Language } from './Language.jsx';
import { useState, useSyncExternalStore, useRef, useEffect } from 'react';
import { busy, phases } from '../../relay/shared/client.js';
import { Inbox } from '../../relay/shared/inbox.js';
import { SessionPeer } from '../../relay/shared/sessions.js';
import { Icon, useBack } from './ui.jsx';
import { vault } from './pair-store.js';

// A distribution has a public pairing directory. A code may resolve to a
// different relay selected by the desktop. Only a confirmed device grant is saved.
export const inbox = new Inbox('phone', {
  vault,
  onPacket: (channel, data) => sessions.receive(channel, data),
});
export const relay = inbox.relay;
const sessions = new SessionPeer(relay);
export const useSessions = () => useState(() => sessions.scope())[0];
export const pairingEpoch = () => sessions.epoch;
export const useRelay = () => useSyncExternalStore(relay.subscribe, relay.snapshot);
export const useMessages = () => useSyncExternalStore(inbox.subscribe, inbox.snapshot);
export const ready = relay.restore();
window.addEventListener('pagehide', () => relay.suspend());
window.addEventListener('pageshow', (e) => {
  if (e.persisted) relay.restore();
});
window.addEventListener('online', () => relay.wake());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) relay.wake();
});

function PairArt() {
  return (
    <svg className="pair-art" aria-hidden="true" viewBox="0 0 200 118" fill="none">
      <defs>
        <linearGradient id="desk" x1="0" x2="0.9" y1="0" y2="1">
          <stop stopColor="#2b3a60" />
          <stop offset="1" stopColor="#161e34" />
        </linearGradient>
        <linearGradient id="edge" x1=".1" x2=".8" y1="0" y2="1">
          <stop stopColor="#c6d9ff" />
          <stop offset="1" stopColor="#5d7bc6" />
        </linearGradient>
      </defs>
      <ellipse cx="98" cy="98" rx="88" ry="7" fill="#080d1e" opacity=".55" />
      <g stroke="url(#edge)" strokeWidth="2.4">
        <rect x="19" y="24" rx="8" width="128" height="76" fill="url(#desk)" />
        <path d="M22 91H7c0 4 4 10 11 10h129c6 0 10-5 10-10H22Z" fill="#293958" />
        <rect x="130" y="35" rx="9" width="48" height="75" fill="#151e32" />
      </g>
      <path d="M68 93h27M147 41h14m-13 63h12" stroke="#98b2ee" strokeWidth="2.4" strokeLinecap="round" />
      <g fill="#9fbaff">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <circle key={i} cx={44 + i * 15.2} cy="59" r="3.5" />
        ))}
      </g>
      <path
        d="m144 74 7 7 13-15"
        stroke="#78ebc7"
        strokeWidth="3.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M163 9v11m-5.5-5.5h11M186 22v7m-3.5-3.5h7"
        stroke="#9ebaff"
        strokeLinecap="round"
        strokeWidth="2"
      />
    </svg>
  );
}

export function Pairing() {
  const { phase, message, fingerprint, pairedUntil } = useRelay();
  const active = busy(phase);
  const [confirm, setConfirm] = useState(false);
  const [failure, setFailure] = useState('');
  const [pin, setPin] = useState('');
  const field = useRef(null);
  const cancel = () => {
    relay.disconnect();
    setPin('');
  };
  useBack(2, confirm ? () => setConfirm(false) : active && !pairedUntil ? cancel : null);
  useEffect(() => {
    if (phase === 'error' || phase === 'verify') setPin('');
  }, [phase]);
  function pair(e) {
    e.preventDefault();
    if (active || pin.length !== 6) return;
    field.current?.blur();
    setFailure('');
    relay.start({ mode: 'phone', phoneCode: true, url: __TERRA_PAIRING__, code: pin }).catch((e) => {
      setPin('');
      setFailure(e.message || tr('暂时无法配对，请稍后重试。'));
    });
  }
  return (
    <main className="screen pairing">
      <div className="bar brand">
        <h1>Terra</h1>
        <Language compact />
      </div>
      <div className="pair-body scroll">
        <div className="pair-box">
          <PairArt />
          {pairedUntil ? (
            <section>
              <h2>
                {confirm ? tr('解除配对？') : phase === 'waiting' ? tr('等待电脑上线') : tr('正在连接电脑')}
              </h2>
              <p>
                {confirm
                  ? tr('换电脑前须先解除当前配对。下次连接需要新的配对码。')
                  : tr('打开原电脑上的 Terra 后会自动连接。')}
              </p>
              {confirm ? (
                <div className="buttons">
                  <button className="btn" onClick={() => setConfirm(false)}>
                    {tr('取消')}
                  </button>
                  <button
                    className="btn red"
                    onClick={() => {
                      setConfirm(false);
                      cancel();
                    }}
                  >
                    {tr('解除配对')}
                  </button>
                </div>
              ) : (
                <>
                  <div className="busy-line" aria-label={tr('正在连接')}>
                    <i />
                  </div>
                  <button className="btn wide" onClick={() => setConfirm(true)}>
                    {tr('重新配对')}
                  </button>
                </>
              )}
            </section>
          ) : active ? (
            <section>
              <h2>
                {phase === 'verify'
                  ? tr('在电脑上确认')
                  : phase === 'dialing'
                    ? tr('正在连接电脑')
                    : tr(phases[phase])}
              </h2>
              {fingerprint ? (
                <>
                  <p>{tr('请核对两端的校验串，一致后在电脑上允许配对。')}</p>
                  <output className="relay-fingerprint">{fingerprint}</output>
                </>
              ) : (
                <div className="busy-line" aria-label={tr('正在连接')}>
                  <i />
                </div>
              )}
              <button className="btn wide" onClick={cancel}>
                {tr('取消')}
              </button>
            </section>
          ) : (
            <form onSubmit={pair} autoComplete="off">
              <h2>{tr('输入配对码')}</h2>
              <p>
                {tr('打开电脑端 Terra 的设置，')}
                <br />
                {tr('生成 6 位配对码。')}
              </p>
              <label className="pin-box">
                <input
                  aria-label={tr('6 位配对码')}
                  type="text"
                  inputMode="numeric"
                  enterKeyHint="done"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={18}
                  value={pin}
                  ref={field}
                  onChange={(e) => {
                    if (phase === 'error') relay.disconnect();
                    setPin(e.target.value.replace(/\D/g, '').slice(0, 6));
                  }}
                />
                {Array.from({ length: 6 }, (_, i) => (
                  <span key={i} aria-hidden="true" className={pin.length === i ? 'next' : ''}>
                    {pin[i]}
                  </span>
                ))}
              </label>
              <div className="pin-error" role="status">
                {message?.includes('中继') || message?.includes('密钥')
                  ? tr('连接失败，请检查网络或请电脑重新生成配对码。')
                  : tr(message || failure)}
              </div>
              <button type="submit" className="btn primary wide" disabled={pin.length !== 6}>
                {tr('配对')}
              </button>
              <div className="pair-assurance">
                <Icon name="lock" />
                {tr('电脑确认后，30 天内免输配对码')}
              </div>
            </form>
          )}
        </div>
      </div>
    </main>
  );
}
