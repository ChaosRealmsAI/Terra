import { build } from 'esbuild';
import { address } from '../relay/shared/wire.js';
import { rmSync, mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const local = existsSync('pairing.local') ? readFileSync('pairing.local', 'utf8').trim() : '';
const pairing = process.env.TERRA_PAIRING_URL || local;
if (!pairing) throw Error('Set TERRA_PAIRING_URL or create mobile/pairing.local for this distribution.');
const endpoint = address(pairing);
const outdir = 'build/web';
const read = (file) => readFileSync(file, 'utf8');
rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });
await build({
  entryPoints: { app: 'src/main.jsx', styles: 'src/styles.css' },
  outdir,
  bundle: true,
  // Keep desktop-only controls and relay setup strings out of the phone.
  plugins: [
    {
      name: 'phone-labels',
      setup(build) {
        build.onLoad({ filter: /[/\\]en\.json$/ }, ({ path }) => {
          const source =
            ['src', '../relay/shared', '../src-tauri/src']
              .flatMap((dir) =>
                readdirSync(dir)
                  .filter((f) => /\.(jsx?|rs)$/.test(f))
                  .map((f) => read(dir + '/' + f)),
              )
              .join('\n') +
            read('../src/locale.mjs') +
            read('../src/markdown-core.js');
          const entries = Object.entries(JSON.parse(read(path))).filter(([key]) => source.includes(key));
          return { contents: JSON.stringify(Object.fromEntries(entries)), loader: 'json' };
        });
      },
    },
  ],
  jsx: 'automatic',
  minify: true,
  target: 'chrome96',
  define: { __TERRA_PAIRING__: JSON.stringify(endpoint), 'process.env.NODE_ENV': '"production"' },
  legalComments: 'none',
  charset: 'utf8',
});
// Keep the existing bundled Markdown parser and its license notices offline.
const markdown = ['markdown-vendor.js', 'markdown-core.js'].map((name) => read('../src/' + name));
writeFileSync(outdir + '/markdown.js', markdown.join('\n'));
const icons = read('src/symbols.svg').replace(/>\s+</g, '><');
const index = read('src/index.html').replace('<!-- symbols -->', () => icons);
writeFileSync(outdir + '/index.html', index);
const notices = ['react', 'react-dom', 'scheduler'].map(
  (name) => name + '\n' + read('node_modules/' + name + '/LICENSE'),
);
writeFileSync(outdir + '/NOTICES.txt', notices.join('\n'));
const total = readdirSync(outdir).reduce((n, f) => n + statSync(outdir + '/' + f).size, 0);
console.log('React production web assets • ' + Math.round(total / 1024) + ' KiB uncompressed');
