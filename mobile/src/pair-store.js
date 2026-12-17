// The native app transfers one private port to its own top-level origin.
// There is deliberately no localStorage, URL or plaintext fallback.
function androidVault() {
  let seq = 0;
  const calls = new Map();
  let port;
  function receive(event) {
    if (event.data !== 'terra:pair-store' || !event.ports?.[0] || event.source) return;
    window.removeEventListener('message', receive);
    port = event.ports[0];
    port.onmessage = ({ data }) => {
      let reply;
      try {
        reply = JSON.parse(data);
      } catch {
        return;
      }
      const call = calls.get(reply.id);
      if (!call) return;
      clearTimeout(call.timer);
      calls.delete(reply.id);
      if (reply.ok) call.resolve(reply.record);
      else call.reject(Error('无法访问本机授权'));
    };
    for (const call of calls.values()) port.postMessage(call.data);
  }
  window.addEventListener('message', receive);
  const request = (op, record) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const data = JSON.stringify({ id, op, record });
      const timer = setTimeout(() => {
        calls.delete(id);
        reject(Error('读取设备授权超时'));
      }, 5000);
      calls.set(id, { resolve, reject, data, timer });
      port?.postMessage(data);
    });
  return {
    role: 'phone',
    async load() {
      const data = await request('load');
      return data ? JSON.parse(data) : null;
    },
    save: (record) => request('save', JSON.stringify(record)),
    clear: (link) => request('clear', link),
  };
}

export const vault = location.origin === 'https://appassets.androidplatform.net' ? androidVault() : null;
