import { RelayClient, address, phases, readAddress, storeAddress, busy } from '../relay/shared/client.js';
import { challenge, strict } from '../relay/shared/wire.js';
import { Inbox, stamp } from '../relay/shared/inbox.js';
import { SessionHost } from '../relay/shared/sessions.js';

const {tr, locale} = TerraLocale;
const invoke = window.__TAURI__?.core?.invoke;
const vault =
  invoke && /Mac/.test(navigator.platform)
    ? {
        role: 'host',
        async load() {
          const record = await invoke('relay_pairing', { op: 'load' });
          return record ? JSON.parse(record) : null;
        },
        save: (record) => invoke('relay_pairing', { op: 'save', record: JSON.stringify(record) }),
        clear: (link) => invoke('relay_pairing', { op: 'clear', record: link }),
      }
    : null;
const inbox = new Inbox('host', { vault, onPacket: (channel, bytes) => sessions.receive(channel, bytes) });
const relay = inbox.relay;
const directory = new RelayClient();
const node = (id) => document.getElementById('relay-' + id);
const dialog = node('panel'),
  host = node('url'),
  key = node('key'),
  tip = node('tip'),
  open = node('open');
const sessions = new SessionHost(relay, (fields) =>
  invoke('dispatch', { action: { ...fields, type: 'phone' } }),
);
window.__TAURI__?.event?.listen?.('terra', () => sessions.changed())?.catch(() => {});
const nativeProof = (url) => (nonce, hello) =>
  invoke('relay_proof', { url, payload: strict.decode(challenge(nonce, hello)) });
const input = node('input');
let preferred = '',
  override = false,
  chat = false;
let tick,
  remembered = true;
function useProfile() {
  return preferred && !override && preferred === host.value.trim();
}
function updateProfile() {
  const managed = !!useProfile();
  node('key-row').hidden = managed;
  key.required = !managed;
  node('profile').hidden = !managed;
  node('default').hidden = !preferred || managed;
  node('clear').hidden = !host.value;
  node('guidance').textContent = managed
    ? tr("本机只配对一部手机。输入六位配对码后，请核对两端的校验串。")
    : tr("手机只需输入配对码。手动密钥仅本次使用，请开启中继的配对码接入。");
}
function restore() {
  host.value = readAddress();
  try {
    if (!host.value && !localStorage.getItem('terra.relay.manual')) host.value = preferred;
  } catch {}
  override = false;
  updateProfile();
}
function selectTab(value) {
  chat = value;
  node('connection').hidden = value;
  node('conversation').hidden = !value;
  node('config-tab').setAttribute('aria-pressed', String(!value));
  node('chat-tab').setAttribute('aria-pressed', String(value));
  inbox.visible(value && dialog.open && !document.hidden);
  if (value) {
    const feed = node('history');
    feed.scrollTop = feed.scrollHeight;
    if (!input.disabled) input.focus();
  }
}
function updateChat() {
  const state = relay.snapshot();
  const paired = ['online', 'retry', 'waiting'].includes(state.phase);
  const online = state.phase === 'online';
  node('chat-tab').disabled = !paired;
  node('view').hidden = !paired;
  node('caption-status').textContent = online ? tr("已连接 · ") + state.ms + ' ms' : tr(phases[state.phase]);
  if (!busy(state.phase)) {
    input.value = '';
    node('notice').textContent = '';
    if (chat) selectTab(false);
  }
  input.disabled = !online;
  node('send').disabled = !online || !input.value.trim();
}
function renderMessages() {
  const { items, unread } = inbox.snapshot();
  for (const target of ['open', 'chat-tab']) {
    const badge = node(target).querySelector('b');
    badge.hidden = !unread;
    badge.textContent = unread > 99 ? '99+' : String(unread);
  }
  const feed = node('history'),
    stick = feed.scrollHeight - feed.clientHeight - feed.scrollTop < 56;
  const block = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    return el;
  };
  feed.replaceChildren();
  if (!items.length) feed.append(block('p', tr("发一条消息，手机会在「我的电脑」收到。"), 'relay-empty'));
  for (const row of items) {
    const box = block('div', '', row.mine ? 'mine' : 'theirs');
    const time = block('small', stamp(row));
    if (row.status === 'failed') {
      const retry = block('button', tr("重发"));
      retry.onclick = () => inbox.retry(row.id);
      time.append(retry);
    }
    box.append(block('p', row.text), time);
    feed.append(box);
  }
  if (stick || items.at(-1)?.mine) feed.scrollTop = feed.scrollHeight;
}
function sendMessage(e) {
  e.preventDefault();
  if (node('send').disabled) return;
  try {
    inbox.send(input.value);
    input.value = '';
    input.style.height = '';
    node('notice').textContent = '';
    updateChat();
    input.focus();
  } catch (err) {
    node('notice').textContent = err.message;
  }
}
function note(text = '', error = false) {
  tip.textContent = text;
  tip.dataset.error = String(error);
}
function show(state) {
  if (state.phase === 'invite' && preferred && host.value !== preferred) {
    const d = directory.snapshot();
    if (d.phase === 'error') {
      relay.disconnect();
      note(tr("配对入口失败，请检查本机配置。") + tr(d.message), true);
      return;
    }
    if (d.phase !== 'invite') {
      if (d.phase === 'idle' && !d.forwarded) {
        directory.start({
          mode: 'host',
          url: preferred,
          prove: nativeProof(preferred),
          forward: { url: host.value, code: state.code },
        });
      }
      state = { phase: 'confirming' };
    } else state = { ...d, expires: Math.min(d.expires, state.expires) };
  }
  const { phase, code, fingerprint, expires, ms, probing } = state;
  if (state.pairedUntil) {
    node('permission').value = state.manage ? 'manage' : state.writable ? 'send' : 'read';
    if (state.endpoint) host.value = state.endpoint;
  }
  node('expiry').hidden = !state.pairedUntil;
  if (state.pairedUntil)
    node('expiry').textContent =
      tr("授权至 ") +
      new Date(state.pairedUntil).toLocaleString(locale(), {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }) +
      tr(" · 到期需重新配对");
  const active = busy(phase),
    verify = phase === 'verify',
    online = phase === 'online';
  open.dataset.phase = phase;
  open.dataset.active = String(active);
  open.title = tr("设置 ⌘, · ") + tr(phases[phase]);
  updateChat();
  clearInterval(tick);
  node('settings').hidden = active;
  node('live').hidden = !active;
  updateProfile();
  if (!active) {
    if (phase === 'tested') note(tr("中继可用 · ") + ms + ' ms' + (remembered ? '' : tr(" · 此设备无法保存地址")));
    else if (phase === 'error') note(tr(state.message), true);
    else note();
    return;
  }
  node('title').textContent = tr(phases[phase]);
  const digits = node('code');
  digits.hidden = !(code || fingerprint || online);
  digits.dataset.big = String(!!code);
  digits.textContent = code
    ? code.slice(0, 3) + ' ' + code.slice(3)
    : fingerprint || (online ? (probing ? tr("测试中…") : ms + ' ms') : '');
  const help = node('help');
  const update = () => {
    const seconds = Math.max(0, Math.ceil((expires - Date.now()) / 1000));
    help.textContent = code
      ? tr("在手机 Terra 中输入这 6 位数字。\n") + seconds + tr(" 秒后失效")
      : verify
        ? tr("请核对手机上的校验串，一致后再允许。") + (vault ? tr("授权 30 天，可随时解除。") : '')
        : online
          ? (node('permission').value === 'manage'
              ? tr("手机可收发消息和附件、调整参数、管理任务与审批。")
              : node('permission').value === 'send'
                ? tr("已共享会话和任务，手机可向 AI 发消息。")
                : tr("手机仅可查看会话和任务。")) + tr("\n断开后，手机上的会话内容会清空。")
          : phase === 'waiting'
            ? tr("手机暂时离线，打开手机端后会自动连接。")
            : phase === 'retry'
              ? tr("正在重连中继，第 ") + state.attempt + tr(" 次尝试。")
              : tr("请稍候…");
    if (state.pairedUntil && !verify) help.textContent += tr("\n更换手机前，请先解除配对。");
  };
  update();
  node('endpoint').textContent = host.value;
  node('grant').hidden = !verify;
  if (code) tick = setInterval(update, 1000);
  if (verify || online || code) key.value = '';
  node('check').hidden = !verify;
  node('probe').hidden = !online;
  node('probe').disabled = !!probing;
  node('cancel').textContent = state.pairedUntil
    ? tr("解除配对")
    : verify
      ? tr("拒绝")
      : online || phase === 'retry' || phase === 'waiting'
        ? tr("断开中继")
        : tr("取消");
}
async function start(mode) {
  try {
    if (busy(relay.snapshot().phase)) return;
    const url = address(host.value);
    remembered = storeAddress(url);
    host.value = url;
    const prove = useProfile() ? nativeProof(url) : undefined;
    directory.disconnect();
    await relay.start({ mode, key: key.value.trim(), url, prove });
  } catch (e) {
    note(tr(e.message), true);
  }
}
restore();
if (invoke)
  invoke('relay_profile')
    .then((url) => {
      if (!url) return;
      preferred = address(url);
      if (!busy(relay.snapshot().phase) && (!dialog.open || (!host.value && !key.value))) restore();
      else updateProfile();
    })
    .catch(() => {});
directory.subscribe(() => {
  if (relay.snapshot().phase === 'invite') show(relay.snapshot());
});
relay.subscribe((s) => {
  if (s.phase !== 'invite' && directory.snapshot().phase !== 'idle') directory.disconnect();
  show(s);
});
inbox.subscribe(renderMessages);
renderMessages();
show(relay.snapshot());
function settings() {
  show(relay.snapshot());
  if (!dialog.open) dialog.showModal();
  selectTab(false);
}
open.onclick = () => settings();
node('config-tab').onclick = () => selectTab(false);
node('chat-tab').onclick = () => selectTab(true);
node('view').onclick = () => selectTab(true);
node('custom').onclick = () => {
  override = true;
  updateProfile();
  key.focus();
};
node('default').onclick = () => {
  override = false;
  host.value = preferred;
  key.value = '';
  try {
    localStorage.removeItem('terra.relay.manual');
  } catch {}
  node('save').click();
  updateProfile();
};
node('compose').onsubmit = sendMessage;
input.oninput = () => {
  input.style.height = 'auto';
  input.style.height = Math.min(100, input.scrollHeight + 2) + 'px';
  updateChat();
};
input.onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) sendMessage(e);
};
node('permission').onchange = () => {
  node('risk').textContent =
    node('permission').value === 'read'
      ? tr("手机不能向 AI 发送指令。")
      : node('permission').value === 'manage'
        ? tr("手机可以更改会话参数、收发附件、停止任务并批准电脑上的执行请求。仅授权自己的设备。")
        : tr("手机发给 AI 的消息使用电脑上对应会话的权限。");
};
document.addEventListener('keydown', (e) => {
  if (
    e.metaKey &&
    e.code === 'Comma' &&
    !e.isComposing &&
    !document.querySelector('dialog[open]:not(#relay-panel)')
  ) {
    e.preventDefault();
    settings();
  }
});
document.addEventListener('visibilitychange', () => inbox.visible(chat && dialog.open && !document.hidden));
node('close').onclick = () => dialog.close();
dialog.addEventListener('close', () => {
  inbox.visible(false);
  key.value = '';
  if (relay.snapshot().phase === 'dialing') relay.disconnect();
  if (!busy(relay.snapshot().phase)) restore();
});
node('settings').onsubmit = (e) => {
  e.preventDefault();
  start('host');
};
node('test').onclick = () => start('test');
host.oninput = () => {
  key.value = '';
  override = false;
  note();
  updateProfile();
};
key.oninput = () => note();
node('save').onclick = () => {
  try {
    const url = address(host.value);
    if (!storeAddress(url)) return note(tr("此设备无法保存地址"), true);
    host.value = url;
    updateProfile();
    note(tr("地址已保存，未发起连接"));
  } catch (e) {
    note(tr(e.message), true);
  }
};
node('clear').onclick = () => {
  relay.disconnect();
  key.value = '';
  host.value = '';
  try {
    localStorage.setItem('terra.relay.manual', '1');
  } catch {}
  updateProfile();
  if (!storeAddress('')) note(tr("无法清除保存的地址"), true);
  else note(tr("已清除保存的地址"));
  host.focus();
};
node('check').onclick = () => {
  const mode = node('permission').value;
  sessions.approve(mode === 'send' || mode === 'manage', mode === 'manage');
};
node('cancel').onclick = () => relay.reject();
node('probe').onclick = () => relay.probe();
window.addEventListener('pagehide', () => relay.suspend());
window.addEventListener('online', () => relay.wake());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) relay.wake();
});
TerraLocale.subscribe(() => {
  show(relay.snapshot());
  node('permission').onchange();
  renderMessages();
});
if (vault) relay.restore();
