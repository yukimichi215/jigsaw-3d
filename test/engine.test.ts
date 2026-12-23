import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import Module from '../vendor/manifold/manifold.js';
import { Engine } from '../src/core/build.ts';
import { auditStl, stl } from '../src/core/formats.ts';
import { DEFAULTS, type Doc, type Settings, type Shape } from '../src/core/types.ts';
import { ellipseRing, strokeRings, dash, area } from '../src/core/geom.ts';
import { flattenPath } from '../src/core/path.ts';

const wasm = await Module({ wasmBinary: await readFile(new URL('../vendor/manifold/manifold.wasm', import.meta.url)) });
wasm.setup();
const engine = new Engine(wasm);

const doc = (set: Partial<Settings> = {}): Doc => {
  const raw: Shape[] = [
    { id: 1, color: 1, rule: 'nonzero', rings: [[0, 0, 200, 0, 200, 150, 0, 150]] },
    { id: 2, color: 2, rule: 'nonzero', rings: [ellipseRing(100, 75, 60, 60)] },
    { id: 3, color: 3, rule: 'evenodd', rings: [ellipseRing(100, 75, 40, 40), ellipseRing(100, 75, 20, 20)] },
    { id: 4, color: 3, rule: 'nonzero', rings: strokeRings([10, 10, 60, 90, 190, 140], false, 0.3) },
    { id: 5, color: null, rule: 'nonzero', rings: [ellipseRing(170, 30, 12, 12)] },
  ];
  return {
    name: 'テスト', artW: 200, artH: 150, shapes: engine.normalize(raw, [0, 0, 200, 150]),
    colors: [{ id: 1, hex: '#88ccff', height: 0.6 }, { id: 2, hex: '#ffcc00', height: 1.2 }, { id: 3, hex: '#222222', height: 1.8 }],
    settings: { ...DEFAULTS, height: 114, ...set },
  };
};

const cases: [string, Partial<Settings>][] = [
  ['格子', {}],
  ['ランダム', { layout: 'random', count: 40, seed: 7 }],
  ['楕円とかくかく', { board: 'ellipse', tab: 'angular', count: 30 }],
  ['ハートと波', { board: 'heart', tab: 'wave', layout: 'random', count: 35 }],
  ['絵の形', { board: 'silhouette', count: 20 }],
  ['六角形、番号、溝', { board: 'hex', numbers: true, trayGuide: true, jitter: 1 }],
  ['たくさん', { count: 120, width: 200, height: 152, layout: 'random', jitter: 1 }],
];
for (const [name, set] of cases) test(`立体が閉じている: ${name}`, async () => {
  const d = doc(set), t0 = performance.now();
  engine.layout(d);
  const t1 = performance.now(), b = engine.build(d), t2 = performance.now(), r = engine.inspect(d), t3 = performance.now();
  console.log(name, 'pieces', b.pieces.length, `layout ${(t1 - t0) | 0}ms build ${(t2 - t1) | 0}ms inspect ${(t3 - t2) | 0}ms`,
    r.checks.filter((c) => c.level !== 'ok').map((c) => c.title), 'vol', r.volume | 0);
  assert.equal(r.checks.filter((c) => c.level === 'bad').length, 0);
  assert.ok(Math.abs(b.pieces.length - d.settings.count) <= d.settings.count * 0.25, `${b.pieces.length}`);
  const a = auditStl((await engine.export(d, 'stl-assembled')).data);
  assert.equal(a.open, 0);
  assert.equal(a.flat, 0);
  assert.equal(a.shells, b.pieces.length);
});

test('同じ設定からは同じ結果になる', async () => {
  const a = await engine.export(doc({ seed: 5 }), 'stl-assembled'), b = await engine.export(doc({ seed: 5 }), 'stl-assembled');
  const c = await engine.export(doc({ seed: 6 }), 'stl-assembled');
  assert.deepEqual(a.data, b.data);
  assert.notDeepEqual(a.data, c.data);
});

test('彫り込みと同じ高さの色', () => {
  const d = doc();
  d.colors[0].height = 0; d.colors[1].height = 0; d.colors[2].height = -1;
  const r = engine.inspect(d);
  assert.equal(r.checks.filter((c) => c.level === 'bad').length, 0);
  assert.equal(r.swaps, null);
  const parts = new Set(engine.build(d).pieces.flatMap((p) => p.parts.map((q) => q.color)));
  assert.deepEqual([...parts].sort(), [-1, 1, 2, 3]);
});

test('色替えの手順', () => {
  const r = engine.inspect(doc());
  assert.deepEqual(r.swaps?.steps.map((s) => [s.z, s.layer]), [[3, 16], [3.6, 19], [4.2, 22]]);
});

test('絵が板を全部覆うときも、いちばん低い色が手順に入る', () => {
  const r = engine.inspect(doc({ board: 'rect', margin: 0, fit: 'cover' }));
  assert.equal(r.swaps?.start, DEFAULTS.baseHex);
  assert.deepEqual(r.swaps?.steps.map((s) => [s.z, s.hex]), [[3, '#88ccff'], [3.6, '#ffcc00'], [4.2, '#222222']]);
});

test('検査は、共有する面が4枚の辺と体積0の塊を見つける', () => {
  const cube = (x: number, y: number, h: number) => {
    const v = Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7].flatMap((i) => [x + (i & 1), y + ((i >> 1) & 1), (i >> 2) * h]));
    return { mesh: { verts: v, tris: Uint32Array.from([0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5]) }, dx: 0, dy: 0 };
  };
  const ok = auditStl(stl([cube(0, 0, 1)]));
  assert.deepEqual([ok.open, ok.shells, ok.empty], [0, 1, 0]);
  assert.equal(auditStl(stl([cube(0, 0, 1), cube(1, 1, 1)])).open, 1);
  assert.equal(auditStl(stl([cube(0, 0, 1), cube(5, 5, 0.0001)])).empty, 1);
});

test('色別の部品の体積の合計は、一体の立体と一致する', async () => {
  const d = doc({ numbers: true });
  const vol = (p: Float32Array) => {
    let v = 0;
    for (let i = 0; i < p.length; i += 9) v += (p[i] * (p[i + 4] * p[i + 8] - p[i + 5] * p[i + 7]) - p[i + 1] * (p[i + 3] * p[i + 8] - p[i + 5] * p[i + 6]) + p[i + 2] * (p[i + 3] * p[i + 7] - p[i + 4] * p[i + 6])) / 6;
    return v;
  };
  const sum = engine.build(d).pieces.flatMap((p) => p.parts).reduce((s, p) => s + vol(p.pos), 0);
  const solid = engine.inspect(d).volume;
  assert.ok(Math.abs(sum - solid) / solid < 0.003, `${sum} ${solid}`);
});

test('すべての形式で書き出せる', async () => {
  const d = doc();
  for (const k of ['stl-plates', 'stl-pieces', 'stl-colors', '3mf-prusa', '3mf-bambu', 'stl-tray', 'stl-fit'] as const) {
    const f = await engine.export(d, k);
    assert.ok(f.data.length > 1000, k);
    if (k === 'stl-tray' || k === 'stl-fit') assert.deepEqual([auditStl(f.data).open, auditStl(f.data).flat], [0, 0], k);
    if (k === '3mf-prusa' || k === '3mf-bambu') {
      const files = unzip(f.data);
      const xml = files.get('3D/3dmodel.model')!;
      assert.match(xml, /unit="millimeter"/);
      const ids = new Set([...xml.matchAll(/<object id="(\d+)"/g)].map((m) => m[1]));
      for (const m of xml.matchAll(/objectid="(\d+)"/g)) assert.ok(ids.has(m[1]));
      if (k === '3mf-prusa') {
        // 三角形の範囲が、すき間なく全部の三角形を覆う
        const conf = files.get('Metadata/Slic3r_PE_model.config')!;
        assert.equal(ids.size, d.settings.count + 1);
        for (const o of conf.matchAll(/<object id="(\d+)"[\s\S]*?<\/object>/g)) {
          const n = xml.match(new RegExp(`<object id="${o[1]}"[\\s\\S]*?</object>`))![0].match(/<triangle /g)!.length;
          let next = 0;
          for (const q of o[0].matchAll(/firstid="(\d+)" lastid="(\d+)"/g)) { assert.equal(+q[1], next); next = +q[2] + 1; }
          assert.equal(next, n);
        }
      }
    }
  }
});

const unzip = (d: Uint8Array) => {
  const v = new DataView(d.buffer), out = new Map<string, string>();
  let o = 0;
  while (v.getUint32(o, true) === 0x04034b50) {
    const size = v.getUint32(o + 18, true), n = v.getUint16(o + 26, true);
    const name = new TextDecoder().decode(d.subarray(o + 30, o + 30 + n));
    out.set(name, inflateRawSync(d.subarray(o + 30 + n, o + 30 + n + size)).toString());
    o += 30 + n + size;
  }
  return out;
};

test('パスの読み取り', () => {
  const [p] = flattenPath('M10-5h10v10H10z', 0.1);
  assert.deepEqual(p, { pts: [10, -5, 20, -5, 20, 5, 10, 5], closed: true });
  const arc = flattenPath('M0 0a5 5 0 1110 0 5 5 0 01-10 0', 0.001)[0].pts;
  assert.ok(Math.abs(Math.abs(area(arc)) - Math.PI * 25) < 0.1);
  assert.equal(flattenPath('M0 0L10 10 20 20 oops', 0.1)[0].pts.length, 6);
});
test('破線', () => {
  assert.deepEqual(dash([0, 0, 10, 0], false, [3, 2], 0), [[0, 0, 3, 0], [5, 0, 8, 0]]);
  assert.equal(dash([0, 0, 10, 0], false, [0, 5], 0).length, 2);
});
