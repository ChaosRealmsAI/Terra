import { tr } from '../../src/locale.mjs';
import { useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
const colors = {
  indigo: ['#262b46', '#9fb6ff'],
  blue: ['#1b2a46', '#8db7ff'],
  teal: ['#183332', '#70d9c7'],
};

// Escape and Android's Back button unwind the same stack, one layer at a time.
const backSteps = new Map();
window.terraBack = () => {
  if (!backSteps.size) return false;
  flushSync(backSteps.get(Math.max(...backSteps.keys())));
  return true;
};
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && window.terraBack()) event.preventDefault();
});
export function useBack(priority, handler) {
  useLayoutEffect(() => {
    if (!handler) return;
    backSteps.set(priority, handler);
    return () => backSteps.delete(priority);
  }, [priority, handler]);
}

export function Icon({ name, cls = '' }) {
  return (
    <svg className={'ic ' + cls} aria-hidden="true" viewBox="0 0 24 24">
      <use href={'#i-' + name} />
    </svg>
  );
}
export function Flat({ icon, label, action, cls = '', disabled = false }) {
  return (
    <button type="button" className={'flat ' + cls} aria-label={label} onClick={action} disabled={disabled}>
      <Icon name={icon} />
    </button>
  );
}
export function Tile({ item }) {
  const [background, tone] = colors[item.tone] || colors.indigo;
  return (
    <span className="avatar" style={{ '--tile': background, '--tone': tone }}>
      <Icon name={item.glyph} />
    </span>
  );
}
export function Layer({ title, close, children, cls = '', level = 2 }) {
  useBack(level, close);
  const container = useRef(null);
  useLayoutEffect(() => {
    const last = document.activeElement;
    const el = container.current;
    if (!el.contains(last)) el.focus({ preventScroll: true });
    const siblings = [...el.parentElement.children].filter((n) => n !== el && !n.inert);
    siblings.forEach((n) => (n.inert = true));
    return () => {
      siblings.forEach((n) => (n.inert = false));
      if (last?.isConnected && !last.matches('input,textarea')) last.focus({ preventScroll: true });
    };
  }, []);
  return (
    <div
      className={'shade ' + cls}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      tabIndex={-1}
      ref={container}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      {children}
    </div>
  );
}
export function Sheet({ title, close, children }) {
  return (
    <Layer title={title} close={close}>
      <div className="sheet">
        <div className="sheet-head">
          <h2 className="truncate">{title}</h2>
          <Flat icon="x" label={tr('关闭')} action={close} cls="ghost" />
        </div>
        {children}
      </div>
    </Layer>
  );
}
