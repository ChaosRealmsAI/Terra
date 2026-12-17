import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const worker = process.argv.includes('--worker');
const filename = worker ? '.env.terra-worker' : '.dev.vars';
const config = 'TERRA_RELAY_KEY=' + randomBytes(32).toString('base64url') + '\n';
try {
  // Non-secret Worker variables already live in wrangler.toml.
  writeFileSync(new URL('../' + filename, import.meta.url), config + (worker ? '' : 'TERRA_PHONE_CODE=1\n'), {
    mode: 0o600,
    flag: 'wx',
  });
  console.log('Created ' + filename + '. Keep it private and outside your distribution.');
} catch (err) {
  if (err.code !== 'EEXIST') throw err;
  console.log(filename + ' already exists. No changes made.');
}
