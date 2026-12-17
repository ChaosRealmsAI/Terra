import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { devices, phase, waitFor } from './pair.js';

const bundle = await build({
  entryPoints: ['server/worker.js'],
  platform: 'browser',
  format: 'esm',
  bundle: true,
  external: ['cloudflare:workers'],
  write: false,
});
const key = crypto.randomUUID();
const runtimeServer = new Miniflare({
  modules: true,
  script: bundle.outputFiles[0].text,
  compatibilityDate: '2025-09-01',
  host: '127.0.0.1',
  port: 0,
  bindings: { TERRA_RELAY_KEY: key, TERRA_RELAY_PATH: '/worker-route', TERRA_PHONE_CODE: '1' },
  durableObjects: { TERRA_HUB: { className: 'TerraHub', useSQLite: true } },
});
let group;
try {
  const url = await runtimeServer.ready;
  const store = (role) => ({
    role,
    save(data) {
      this.data = structuredClone(data);
    },
    load() {
      return structuredClone(this.data);
    },
    clear() {
      this.data = null;
    },
  });
  const stores = { host: store('host'), phone: store('phone') };
  group = devices({ url: 'wss://127.0.0.1:' + url.port + '/worker-route', key, local: true, stores });
  const { host, phone, connect, online, config, message, recover } = group;
  await host.start({ ...config, mode: 'test' });
  await phase(host, 'tested');
  await connect();
  host.approve();
  await online();
  await message(phone, host, 'worker phone');
  await message(host, phone, 'worker desktop');
  await recover();
  host.disconnect();
  await phase(phone, 'error');
  await host.start({ ...config, mode: 'host' });
  await phase(host, 'invite');
  const invite = { url: config.url, mode: 'phone', code: host.snapshot().code, phoneCode: true };
  await phone.start(invite);
  await Promise.all([phase(host, 'verify'), phase(phone, 'verify')]);
  if (phone.snapshot().fingerprint !== host.snapshot().fingerprint) throw Error('invite mismatch');
  host.approve();
  await online();
  await message(phone, host, 'phone code only');
  await message(host, phone, 'host confirmation');
  if (!phone.snapshot().pairedUntil) throw Error('No device pairing issued');
  const extra = group.make('phone');
  await extra.restore();
  await waitFor(() => extra.sockets[0]?.readyState === 3, 'duplicate socket closed');
  if (extra.snapshot().phase !== 'retry' || phone.snapshot().phase !== 'online') {
    throw Error('The Worker replaced an active device');
  }
  extra.suspend();
  await message(host, phone, 'only the active phone');
  if (extra.received.length) throw Error('An unapproved device received a message');
  await recover();
  phone.suspend();
  await phase(host, 'waiting');
  await phone.restore();
  await online();
  await message(phone, host, 'after restarting phone');
  phone.suspend();
  await phase(host, 'waiting');
  host.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 150));
  await phone.restore();
  await phase(phone, 'error');
  console.log(
    'Cloudflare local Worker + Durable Object passed pairing, exclusivity, bidirectional data, recovery and revocation',
  );
} finally {
  group?.close();
  await runtimeServer.dispose();
}
