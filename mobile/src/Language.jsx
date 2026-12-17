import { useSyncExternalStore } from 'react';
import { locale, setLanguage, subscribe, tr } from '../../src/locale.mjs';

export const useLanguage = () => useSyncExternalStore(subscribe, locale);

export function Language({ compact = false }) {
  const current = useLanguage();
  return (
    <label className={compact ? 'language language-compact' : 'language settings-card'}>
      {!compact && <span>{tr('语言')}</span>}
      <select aria-label={tr('语言')} value={current} onChange={(e) => setLanguage(e.target.value)}>
        <option value="en" lang="en">
          English
        </option>
        <option value="zh-CN" lang="zh-CN">
          简体中文
        </option>
      </select>
    </label>
  );
}
