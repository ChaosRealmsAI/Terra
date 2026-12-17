import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startRelay } from './node.js';
const file = new URL('../.dev.vars', import.meta.url);
if (existsSync(file)) process.loadEnvFile(file);
const env = process.env;
const tls =
  env.TERRA_TLS_CERT || env.TERRA_TLS_KEY
    ? {
        cert: readFileSync(env.TERRA_TLS_CERT),
        key: readFileSync(env.TERRA_TLS_KEY),
      }
    : null;
const server = await startRelay({
  key: env.TERRA_RELAY_KEY,
  blocksFile: env.TERRA_BLOCKS_FILE || fileURLToPath(new URL('../.terra-blocks.json', import.meta.url)),
  tls,
  host: env.TERRA_RELAY_HOST || '127.0.0.1',
  port: Number(env.TERRA_RELAY_PORT || 8787),
  path: env.TERRA_RELAY_PATH || '/',
  origins: env.TERRA_ALLOWED_ORIGINS,
  phoneCode: env.TERRA_PHONE_CODE === '1',
});
console.log(
  'Terra relay listening on port ' + server.port + (tls ? ' (TLS)' : ' (loopback, TLS proxy required)'),
);
for (const name of ['SIGTERM', 'SIGINT']) process.once(name, () => server.close());
