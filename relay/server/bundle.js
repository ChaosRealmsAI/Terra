// Explicit allowlist keeps deployment credentials, dependencies and QA artifacts out of the zip.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync, readFileSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = join(root, '..', 'release');
const name = 'Terra-Relay.zip';
mkdirSync(out, { recursive: true });
const file = join(out, name);
const staged = join(out, '.relay-' + process.pid + '.zip');
const files = [
  'README.md',
  'package.json',
  'package-lock.json',
  'wrangler.toml',
  '.gitignore',
  'shared/wire.js',
  'shared/secure.js',
  'shared/client.js',
  'shared/inbox.js',
  'shared/sessions.js',
  'shared/uploads.js',
  'server/hub.js',
  'server/blocks.js',
  'server/worker.js',
  'server/node.js',
  'server/start.js',
  'server/init.js',
  'server/profile.js',
  'tests/profile.test.js',
  'server/bundle.js',
  'tests/relay-v1.json',
  'tests/wire.test.js',
  'tests/pair.js',
  'tests/client.test.js',
  'tests/sessions.test.js',
  'tests/worker.mjs',
  'tests/deployed.mjs',
  'tests/ui.mjs',
  'tests/markdown-ui.mjs',
  'tests/product-phone.mjs',
];
execFileSync('zip', ['-Xq9', staged, ...files], { cwd: root });
execFileSync('unzip', ['-tq', staged]);
renameSync(staged, file);
writeFileSync(
  file + '.sha256',
  createHash('sha256').update(readFileSync(file)).digest('hex') + '  ' + name + '\n',
);
console.log(file);
