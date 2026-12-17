import english from './en.json';

// Only call tr() on Terra's own UI strings. Prompts, file names, clipboard
// data and model responses must never pass through a translation service.
const preference = 'terra.ui.language.v1';
const supported = ['en', 'zh-CN'];
function initialLanguage() {
  try {
    const saved = localStorage.getItem(preference);
    if (supported.includes(saved)) return saved;
  } catch {}
  return /^zh\b/i.test(navigator.language) ? 'zh-CN' : 'en';
}
let language = initialLanguage();
const listeners = new Set();
export const locale = () => language;
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function setLanguage(value) {
  if (!supported.includes(value) || language === value) return;
  language = value;
  document.documentElement.lang = language;
  try {
    localStorage.setItem(preference, value);
  } catch {}
  for (const listener of listeners) listener();
}
export function tr(text) {
  return language === 'en' && Object.hasOwn(english, text) ? english[text] : text;
}
export function dateLabel(at, year = false) {
  return new Intl.DateTimeFormat(language, {
    year: year ? 'numeric' : undefined,
    month: language === 'en' ? 'short' : 'numeric',
    day: 'numeric',
  }).format(at);
}
document.documentElement.lang = language;

// Both views consume the same server-owned activity state. The active
// turn ID is intentionally used only for controls such as Stop and Send.
export function activityText(room, streaming = false) {
  if (room?.activity === 'compacting') return tr('正在压缩上下文');
  if (streaming) return '';
  if (room?.activity === 'processing') return tr('正在处理');
  if (room?.activity === 'connecting') return tr('正在连接');
  return '';
}
export function roomStatus(room, fallback) {
  if (room?.activity === 'waiting' || room?.state === 'waiting') return tr('等待中');
  if (room?.state === 'stopping') return tr('正在停止');
  return activityText(room) || (room?.state === 'running' ? tr('等待更新') : fallback);
}

// These labels are written by Terra around a user-defined title. Translate
// only the known prefix or suffix, even if a title contains the separator.
const eventStarts = {
  dispatch: [
    '已派发 AI',
    '已追加指令',
    '已派发',
    '已注册',
    '追问原生子代理',
    '未确认转交',
    '原生子代理已启动',
    '原生子代理收到追加消息',
  ],
  monitorStart: ['已启动监控'],
  schedule: ['已设置定时任务', '已提醒子会话', '已暂停', '已恢复', '已取消'],
  timer: ['定时提醒'],
};
const eventEnds = [
  '已完成',
  '执行失败',
  '已中断',
  '失败',
  '监控已到期',
  '监控已停止',
  '监控已结束',
  '监控异常',
  '监控事件',
];
export function eventLabel(kind, text) {
  if (!text || locale() !== 'en') return text;
  const sep = ' · ';
  const first = text.indexOf(sep);
  if (first >= 0 && eventStarts[kind]?.includes(text.slice(0, first)))
    return tr(text.slice(0, first)) + text.slice(first);
  if (['done', 'failure', 'failed', 'interrupted', 'monitor', 'monitorEnd'].includes(kind)) {
    const pos = text.lastIndexOf(sep);
    if (pos >= 0) {
      const title = text.slice(0, pos + sep.length),
        status = text.slice(pos + sep.length);
      if (eventEnds.includes(status)) return title + tr(status);
      const changes = status.match(/^(\d+) 条变化$/);
      if (kind === 'monitor' && changes) return title + changes[1] + ' changes';
    }
  }
  return ['info', 'error', 'tool', 'files', 'plan', 'failed', 'interrupted'].includes(kind) ? tr(text) : text;
}
