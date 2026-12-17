// Check the *index*, not the user's working directory or their home folder.
// Never print a matched value. Inspect previous commits separately before publishing.
import { execFileSync } from 'node:child_process';
import { dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(dirname(fileURLToPath(import.meta.url)) + '/..');
const git = (...args) => execFileSync('git', args, { maxBuffer: 32 * 1024 * 1024 });
const entries = git('ls-files', '-s', '-z')
  .toString()
  .split('\0')
  .filter(Boolean)
  .map((line) => {
    const match = line.match(/^([0-7]+) ([a-f0-9]+) 0\t(.+)$/s);
    if (!match) throw Error('Resolve all Git index conflicts before publishing.');
    return { mode: match[1], hash: match[2], name: match[3] };
  });
const files = new Set(entries.map((s) => s.name));
const required = [
  'LICENSE',
  'README.md',
  'SECURITY.md',
  'src-tauri/tauri.conf.json',
  'src/en.json',
  'docs/images/desktop.png',
];
const skillFiles = [
  'src-tauri/skills/terra-subagent/SKILL.md',
  'src-tauri/skills/terra-subagent/agents/openai.yaml',
];
let problems = 0;
function fail(file, problem) {
  console.error(problem + ' in ' + JSON.stringify(file));
  problems++;
}
for (const f of required.concat(skillFiles)) if (!files.has(f)) fail(f, 'Missing required source');
const blocked =
  /(?:^|\/)(?:\.env[^/]*|\.dev\.vars[^/]*|relay\.env|pairing\.local|\.wrangler|\.codex|\.claude|\.agents|\.skills|\.ssh|\.terra-blocks[^/]*|node_modules|release|dist|target|auth\.json|[^/]+\.app)(?:\/|$)|\.(?:aab|apk|ipa|exe|dmg|zip|tar|gz|p8|jks|keystore|p12|key|pem|mobileprovision|db|sqlite3?|log|jsonl)(?:-.*)?$/i;
const sensitive = [
  ['Key material', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ['Credential pattern', /(?:gh[pousr]_|github_pat_|cfut_|cfat_|sk-)[A-Za-z0-9_-]{28,}/],
  [
    'Fixed secret',
    /(?:TERRA_RELAY_KEY|CLOUDFLARE_API_TOKEN|API_KEY|client_secret|access_token|private_key)['"]?\s*[:=]\s*['"]?[a-z0-9_-]{22,}/i,
  ],
  [
    'Cloud deployment',
    /[a-z0-9-]+\.(?:workers\.dev|pages\.dev|r2\.cloudflarestorage\.com|cfargotunnel\.com)\b/i,
  ],
  ['Provider identity', /\b(?:account_id|zone_id|CLOUDFLARE_ACCOUNT_ID)\s*[:=]\s*['"]?[0-9a-f]{32}\b/i],
];
for (const { name, mode, hash } of entries) {
  if (!/^100(644|755)$/.test(mode)) {
    fail(name, 'Unsupported file or link');
    continue;
  }
  if (blocked.test(name)) {
    fail(name, 'Private file or generated artifact');
    continue;
  }
  if (/(^|\/)(skills|SKILL\.md)(\/|$)/i.test(name) && !skillFiles.includes(name))
    fail(name, 'Additional skill');
  const blob = git('cat-file', 'blob', hash);
  if (blob.includes(0)) {
    if (!/^(?:src-tauri\/icons\/icon\.(?:png|icns)|docs\/images\/[a-z0-9-]+\.png)$/.test(name))
      fail(name, 'Review unknown binary');
    continue;
  }
  const source = blob.toString();
  for (const [reason, re] of sensitive) if (re.test(source)) fail(name, reason);
  for (const [, hostname] of source.matchAll(/\bwss?:\/\/([a-z0-9.-]+\.[a-z0-9.-]+)/gi)) {
    if (
      !/^(?:127\.0\.0\.1|localhost|(?:.*\.)?example(?:\.(?:org|com|net))?|.*\.(?:invalid|test))$/i.test(
        hostname,
      )
    )
      fail(name, 'Check non-example WebSocket host');
  }
  if (name === 'src-tauri/tauri.conf.json') {
    const list = JSON.parse(source).bundle.resources;
    if (JSON.stringify(list.map((f) => 'src-tauri/' + f).sort()) !== JSON.stringify([...skillFiles].sort()))
      fail(name, 'Unexpected bundle resources');
  }
  if (name.endsWith('.md')) {
    for (const match of source.matchAll(/\]\(([^)]+)\)|<img\s+src="([^"]+)"/g)) {
      const local = (match[1] || match[2]).split('#')[0];
      if (local && !/^https:\/\//.test(local) && !files.has(posix.join(posix.dirname(name), local)))
        fail(name, 'Broken local documentation link');
    }
  }
}
if (problems) process.exitCode = 1;
else
  console.log(
    'Checked ' +
      files.size +
      ' indexed files, bundled skills and documentation links. Review screenshots and history manually.',
  );
