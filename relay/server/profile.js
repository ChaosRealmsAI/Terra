// Install an opt-in, local-only desktop profile. Never emit the key.
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { KEY, address } from '../shared/wire.js';

const [provider, input, ...rest] = process.argv.slice(2);
const valid = ['worker', 'node'].includes(provider) && input && !rest.length;
if (!valid) {
  console.error('Usage: npm run profile -- worker|node wss://your-host/path');
  process.exit(1);
}
const source = new URL(provider === 'worker' ? '../.env.terra-worker' : '../.dev.vars', import.meta.url);
const base = join(homedir(), 'Library', 'Application Support', 'studio.terra.client');
try {
  const url = address(input);
  const stat = lstatSync(source);
  if (!stat.isFile() || stat.size > 16384 || stat.mode & 0o077 || stat.uid !== process.getuid())
    throw Error('Unsafe source');
  const matches = readFileSync(source, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('TERRA_RELAY_KEY='));
  if (matches.length !== 1) throw Error('Missing or duplicate host key');
  const key = matches[0].slice('TERRA_RELAY_KEY='.length);
  if (!KEY.test(key)) throw Error('Invalid key format');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = lstatSync(base);
  if (!dir.isDirectory() || dir.uid !== process.getuid()) throw Error('Invalid profile directory');
  writeFileSync(join(base, 'relay.env'), 'TERRA_RELAY_URL=' + url + '\nTERRA_RELAY_KEY=' + key + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  console.log('Installed relay.env for the current macOS user. Restart Terra when idle.');
} catch (e) {
  console.error(
    e.code === 'EEXIST'
      ? 'Existing relay.env preserved. Review it locally before changing hosts.'
      : 'Could not install the profile. Check the WSS address, local key file and owner-only permissions.',
  );
  process.exitCode = 1;
}
