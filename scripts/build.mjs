// 完成品を dist/ に作る。--serve を付けると、手元で開ける状態にする。
import { build } from 'esbuild';
import { cp, mkdir, rm, stat, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';

await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
await cp('public', 'dist', { recursive: true });
await cp('vendor/manifold/manifold.wasm', 'dist/manifold.wasm');
await build({
  entryPoints: { main: 'src/main.ts', worker: 'src/worker.ts', style: 'src/style.css' },
  outdir: 'dist', bundle: true, minify: true, format: 'esm', target: ['chrome111', 'firefox115', 'safari16.4'],
  external: ['node:*', 'module'], legalComments: 'none', logLevel: 'warning',
});
// 使っているライブラリの利用条件を添える
await writeFile('dist/licenses.txt', [
  'three.js (MIT)\n', await readFile('node_modules/three/LICENSE', 'utf8'),
  '\n\n----------\nmanifold-3d 3.5.5 (Apache-2.0) https://github.com/elalish/manifold\n', await readFile('vendor/manifold/LICENSE', 'utf8'),
].join(''));
for (const f of await readdir('dist')) {
  const s = await stat(join('dist', f));
  if (s.isFile()) console.log(`${(s.size / 1024).toFixed(0).padStart(6)} KB  ${f}`);
}

if (process.argv.includes('--serve')) {
  const port = Number(process.env.PORT ?? 5173);
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8' };
  createServer(async (req, res) => {
    try {
      const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^[/\\]+/, '') || 'index.html';
      if (path.split(sep).includes('..')) throw new Error('範囲外');
      const body = await readFile(join('dist', path));
      res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(body);
    } catch { res.writeHead(404).end(); }
  }).listen(port, '127.0.0.1', () => console.log(`\nブラウザーで開く: http://localhost:${port}/`));
}
