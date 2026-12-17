import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

for (const provider of ['worker', 'node']) {
  test('locally provision ' + provider + ' without printing keys or replacing an existing profile', (t) => {
    const base = mkdtempSync(join(tmpdir(), 'terra-profile-'));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    for (const dir of ['server', 'shared']) mkdirSync(join(base, dir));
    for (const file of ['server/init.js', 'server/profile.js', 'shared/wire.js', 'package.json'])
      copyFileSync(new URL('../' + file, import.meta.url), join(base, file));
    const run = (file, ...args) =>
      spawnSync(process.execPath, ['server/' + file + '.js', ...args], {
        cwd: base,
        encoding: 'utf8',
        env: { HOME: base },
      });
    const init = () => run('init', ...(provider === 'worker' ? ['--worker'] : []));
    const a = init(),
      b = init();
    const source = join(base, provider === 'worker' ? '.env.terra-worker' : '.dev.vars');
    assert.equal(a.status, 0);
    assert.equal(b.status, 0);
    assert.equal(statSync(source).mode & 0o777, 0o600);
    const config = readFileSync(source, 'utf8');
    const secret = config.match(/^TERRA_RELAY_KEY=([a-zA-Z0-9_-]{43})\n/)[1];
    assert.equal(config.includes('TERRA_PHONE_CODE'), provider === 'node');
    const bad = run('profile', provider, 'wss://example.invalid/?bad=1');
    assert.notEqual(bad.status, 0);
    const good = run('profile', provider, 'wss://example.invalid/demo');
    const repeat = run('profile', provider, 'wss://example.invalid/changed');
    assert.equal(good.status, 0);
    assert.notEqual(repeat.status, 0);
    const target = join(base, 'Library/Application Support/studio.terra.client/relay.env');
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.ok(
      readFileSync(target, 'utf8') ===
        'TERRA_RELAY_URL=wss://example.invalid/demo\nTERRA_RELAY_KEY=' + secret + '\n',
    );
    for (const cmd of [a, b, bad, good, repeat]) assert.ok(!(cmd.stdout + cmd.stderr).includes(secret));
  });
}
