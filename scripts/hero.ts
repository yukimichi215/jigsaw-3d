// 最初の画面の絵を、見本とこのツール自身の分割計算から作る。 node scripts/hero.ts
import { readFile, writeFile } from 'node:fs/promises';
import Module from '../vendor/manifold/manifold.js';
import { Engine } from '../src/core/build.ts';
import { bounds } from '../src/core/geom.ts';
import { DEFAULTS } from '../src/core/types.ts';

const wasm = await Module({ wasmBinary: await readFile('vendor/manifold/manifold.wasm') });
wasm.setup();
const l = new Engine(wasm).layout({ name: '', artW: 400, artH: 300, shapes: [], colors: [], settings: { ...DEFAULTS, width: 160, height: 120, margin: 0, count: 12, seed: 11 } });
const art = (await readFile('public/samples/fuji.svg', 'utf8')).replace(/^<svg[^>]*>|<\/svg>\s*$/g, '');
const f = (v: number) => +v.toFixed(2);
const path = (p: number[][]) => p.map((r) => 'M' + r.map(f).join(' ') + 'z').join('');
const out = l.pieces.map((p, i) => {
  const b = bounds(p), dx = (b[0] + b[2] - 160) / 2, dy = (b[1] + b[3] - 120) / 2;
  const far = i === 3 || i === 8 ? 0.3 : 0.1, turn = i === 3 ? 9 : i === 8 ? -7 : 0;
  return `<clipPath id="p${i}"><path d="${path(p)}"/></clipPath><g transform="translate(${f(dx * far)} ${f(dy * far)}) rotate(${turn} ${f(dx + 80)} ${f(dy + 60)})"><path d="${path(p)}" transform="translate(1.2 2.4)" fill="#0b2e29"/><g clip-path="url(#p${i})"><use href="#art" transform="scale(.4)"/></g></g>`;
});
await writeFile('public/hero.svg', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-26 -14 212 152"><defs><g id="art">${art.replace(/id="s"/, 'id="s"')}</g></defs>${out.join('')}</svg>\n`);
