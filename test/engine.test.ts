import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import Module from '../vendor/manifold/manifold.js';
import { Engine } from '../src/core/build.ts';
import { autoHeights, BASE, pickColors, respace } from '../src/core/color.ts';
import { auditStl, stl } from '../src/core/formats.ts';
import { DEFAULTS, type Doc, type Settings, type Shape } from '../src/core/types.ts';
import { ellipseRing, strokeRings, dash, area, inRings, ringsDist, bounds } from '../src/core/geom.ts';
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
      // ピースとトレイは別のファイル。どちらも印刷台の内側に置かれる
      assert.match(f.name, /3MF\.zip$/);
      const all = [...unzipRaw(f.data)];
      assert.equal(all.length, 2);
      for (const [n, q] of all) onBed(unzip(q).get('3D/3dmodel.model')!, d, n);
      const files = unzip(all[0][1]);
      const xml = files.get('3D/3dmodel.model')!;
      assert.match(xml, /unit="millimeter"/);
      const ids = new Set([...xml.matchAll(/<object id="(\d+)"/g)].map((m) => m[1]));
      for (const m of xml.matchAll(/objectid="(\d+)"/g)) assert.ok(ids.has(m[1]));
      if (k === '3mf-prusa') {
        // 三角形の範囲が、すき間なく全部の三角形を覆う
        const conf = files.get('Metadata/Slic3r_PE_model.config')!;
        assert.equal(ids.size, d.settings.count);
        assert.match(xml, /xmlns:slic3rpe=.*\n?.*slic3rpe:Version3mf">1</);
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

test('線と線のすき間：残せるすき間は残し、埋まるすき間は知らせる', () => {
  // 1単位が0.7mm。太さ0.28mmの線を2本、間をあけて並べる
  const pair = (gap: number): Doc => {
    const base = doc(), line = (y: number) => [20, y, 180, y, 180, y + 0.4, 20, y + 0.4];
    return { ...base, shapes: engine.normalize([base.shapes[0], { id: 9, color: 3, rule: 'nonzero', rings: [line(60), line(60 + 0.4 + gap / 0.7)] }], [0, 0, 200, 150]) };
  };
  const warned = (d: Doc) => engine.inspect(d).checks.some((c) => /つぶれる/.test(c.title));
  assert.equal(warned(pair(0.65)), false, '0.65mmは残る');
  assert.equal(warned(pair(0.4)), true, '0.4mmは埋まる');
  assert.equal(warned(pair(3)), false, '離れた線');
});

test('元の絵の線や点は、どんなに細くても、残るか、消えたと知らせる', () => {
  const near = (rings: number[][], x: number, y: number) => inRings(rings, x, y) || ringsDist(rings, x, y) < 0.75;
  // 絵の大きさ、線の太さ(mm)、板の幅、ピース数、すき間
  for (const [art, mm, width, count, gap] of [[2000, 0.068, 150, 24, 0.2], [2000, 0.004, 150, 24, 0.2], [24, 0.02, 60, 24, 0.3], [20000, 0.2, 210, 60, 0.3], [300, 0.5, 100, 120, 0.3]]) {
    const u = art / (width - 10), at = (v: number[]) => v.map((q) => q * art);
    const lines = [ellipseRing(0.5, 0.35, 0.25, 0.25), ellipseRing(0.4, 0.3, 0.03, 0.03), [0.1, 0.62, 0.9, 0.62], [0.05, 0.05, 0.2, 0.6]].map(at);
    const d: Doc = {
      name: '細い線', artW: art, artH: art * 0.7, colors: [{ id: 2, hex: '#222222', height: 1 }],
      shapes: engine.normalize(lines.map((l, i) => ({ id: i + 1, color: 2, rule: 'nonzero', rings: strokeRings(l, l.length > 4, mm * u) })), [0, 0, art, art * 0.7]),
      settings: { ...DEFAULTS, width, height: width * 0.7 + 3, count, gap },
    };
    const { scale, ox, oy } = engine.layout(d);
    // 上から見える黒い面。できあがりの立体から、上を向いた三角形を集める
    const caps = engine.build(d).pieces.flatMap((p) => p.parts.filter((q) => q.color === 2).flatMap((q) => {
      const out: number[][] = [];
      for (let i = 0; i < q.pos.length; i += 9) {
        const [ax, ay, az, bx, by, bz, cx, cy, cz] = q.pos.subarray(i, i + 9);
        if (az === bz && bz === cz && (bx - ax) * (cy - ay) - (by - ay) * (cx - ax) > 0) out.push([ax, d.settings.height - ay, bx, d.settings.height - by, cx, d.settings.height - cy]);
      }
      return out;
    }));
    let missing = 0;
    for (const l of lines) for (let i = 0; i + 3 < l.length; i += 2) {
      const n = Math.max(1, Math.ceil(Math.hypot(l[i + 2] - l[i], l[i + 3] - l[i + 1]) * scale / 2));
      for (let k = 0; k < n; k++) {
        const x = (l[i] + (l[i + 2] - l[i]) * k / n) * scale + ox, y = (l[i + 1] + (l[i + 3] - l[i + 1]) * k / n) * scale + oy;
        if (!caps.some((t) => near([t], x, y))) missing++;
      }
    }
    assert.ok(!missing || engine.inspect(d).checks.some((c) => /途切れ|つぶれ/.test(c.title)), `${JSON.stringify([art, mm, width])}：${missing}か所が知らせなしに消えた`);
    if (mm < 0.1) assert.ok(caps.length > 50, '細い線が残っている');
  }
});

test('色を塗った絵の細い線が、となりの色に変わらない', () => {
  // 幅600の絵を150mmにする。1単位が0.233mm
  for (const [mm, count, layout, seed] of [[0.06, 24, 'grid', 2], [0.12, 60, 'random', 3], [0.4, 24, 'grid', 4], [0.42, 24, 'grid', 1], [0.42, 60, 'random', 5]] as const) {
    const lines = [[150, 200, 350, 200, 350, 360, 150, 360, 150, 200], [130, 201, 250, 100, 370, 201, 130, 201], [20, 60, 60, 30, 100, 60, 180, 60], [225, 360, 225, 280, 275, 280, 275, 360]];
    const fills: [number, number[]][] = [[1, [0, 0, 600, 0, 600, 420, 0, 420]], [2, [0, 300, 600, 300, 600, 420, 0, 420]], [3, [150, 200, 350, 200, 350, 360, 150, 360]], [4, [130, 201, 250, 100, 370, 201]], [5, ellipseRing(470, 180, 60, 60)]];
    const shapes: Shape[] = [
      ...fills.map(([color, r], i): Shape => ({ id: i + 1, color, rule: 'nonzero', rings: [r] })),
      ...lines.map((l, i): Shape => ({ id: i + 10, color: 6, rule: 'nonzero', rings: strokeRings(l, false, mm / (140 / 600)) })),
    ];
    const d: Doc = {
      name: '家', artW: 600, artH: 420, shapes: engine.normalize(shapes, [0, 0, 600, 420]), settings: { ...DEFAULTS, width: 150, height: 108, count, layout, seed },
      colors: autoHeights({ shapes, colors: ['#9ad4ee', '#5fae5a', '#f7e3a1', '#b5652f', '#2f7f49', '#111111'].map((hex, i) => ({ id: i + 1, hex, height: 0 })) }, 'dark', 0.2),
    };
    const { scale, ox, oy, pieces } = engine.layout(d), made = engine.build(d).pieces;
    // その場所を上から見たときに、いちばん上にある色
    const seen = (x: number, y: number) => {
      let z = -1, color = 0;
      made.forEach((p, i) => {
        if (!inRings(pieces[i], x, y)) return;
        for (const q of p.parts) for (let k = 0; k < q.pos.length; k += 9) {
          const [ax, ay, az, bx, by, bz, cx, cy, cz] = q.pos.subarray(k, k + 9);
          if (az !== bz || bz !== cz || az <= z || !inRings([[ax, ay, bx, by, cx, cy]], x, d.settings.height - y)) continue;
          z = az;
          color = q.color;
        }
      });
      return color;
    };
    let wrong = 0, all = 0;
    for (const l of lines) for (let i = 0; i + 3 < l.length; i += 2) for (let k = 0.5; k < 12; k++) {
      const x = (l[i] + (l[i + 2] - l[i]) * k / 12) * scale + ox, y = (l[i + 1] + (l[i + 3] - l[i + 1]) * k / 12) * scale + oy;
      all++;
      // 切れ目の近くでは線が少し寄るので、0.4mmまでのずれは認める
      if (![[0, 0], [0.2, 0], [-0.2, 0], [0, 0.2], [0, -0.2], [0.4, 0], [-0.4, 0], [0, 0.4], [0, -0.4]].some(([u, v]) => seen(x + u, y + v) === 6)) wrong++;
    }
    assert.ok(wrong <= all * 0.02, `${JSON.stringify([mm, count, layout, seed])}：${all}か所中${wrong}か所で線の色がない`);
  }
});

test('となり合うピースが重ならない', () => {
  const flat = doc();
  // 1つ目は、以前の版で2つのピースが15mm²ほど重なった分け方
  const cases = [[80, 702776, 105], ...Array.from({ length: 24 }, (_, i) => [[60, 300, 150][i % 3], i * 7717 + 5, 114])];
  for (const [count, seed, height] of cases) {
    const p = engine.layout({ ...flat, settings: { ...flat.settings, layout: 'random', count, seed, height, width: 150, gap: 0.2 } }).pieces;
    const boxes = p.map((r) => bounds(r));
    for (let i = 0; i < p.length; i++) for (let j = 0; j < p.length; j++) {
      if (i === j || boxes[i][0] > boxes[j][2] || boxes[j][0] > boxes[i][2] || boxes[i][1] > boxes[j][3] || boxes[j][1] > boxes[i][3]) continue;
      for (let k = 0; k < p[i][0].length; k += 2) assert.ok(!inRings(p[j], p[i][0][k], p[i][0][k + 1]), `${count}個、番号${seed}：ピース${i + 1}と${j + 1}が重なっている`);
    }
  }
});

test('300個のばらばらでも、となりと引っかかる', () => {
  const e = engine as unknown as { getPlan(d: Doc): { overlap: number }; loosePieces(p: unknown): number[] };
  for (const [seed, tab] of [[1, 'classic'], [2, 'classic'], [3, 'angular']] as const) {
    const plan = e.getPlan(doc({ layout: 'random', tab, count: 300, width: 200, height: 152, seed }));
    assert.deepEqual(e.loosePieces(plan), [], `番号${seed}`);
  }
  // なみは引っかかりがない。調べ方そのものが働いていることも確かめる
  assert.ok(e.loosePieces(e.getPlan(doc({ tab: 'wave' }))).length > 0);
});

test('0.1mmほどの細いすき間が、となりの色で埋まらない', () => {
  // タイルを並べて、すき間から下の色（目地）が見える絵
  const e = engine as unknown as { getPlan(d: Doc): { tiers: { colors: { id: number; section: { area(): number } }[] }[] } };
  for (const mm of [0.08, 0.1, 0.13, 0.3]) {
    const g = mm * 1000 / 140, shapes: Shape[] = [{ id: 1, color: 1, rule: 'nonzero', rings: [[0, 0, 1000, 0, 1000, 750, 0, 750]] }];
    for (let i = 0; i < 8; i++) for (let j = 0; j < 6; j++) {
      const x = i * 125 + g / 2, y = j * 125 + g / 2, k = 125 - g;
      shapes.push({ id: shapes.length + 1, color: 2 + ((i + j) % 2), rule: 'nonzero', rings: [[x, y, x + k, y, x + k, y + k, x, y + k]] });
    }
    const d = { ...doc(), artW: 1000, artH: 750, shapes: engine.normalize(shapes, [0, 0, 1000, 750]) };
    const area1 = e.getPlan({ ...d, settings: { ...d.settings, width: 150, height: 115 } }).tiers.flatMap((t) => t.colors).filter((c) => c.id === 1).reduce((a, c) => a + c.section.area(), 0);
    assert.ok(area1 > 1400 * mm * 0.8, `${mm}mmの目地が残る（${area1.toFixed(0)}mm²）`);
  }
});

test('分割線がまっすぐな線のそばを通っても、線のふちに段ができない', () => {
  // マス目の線。描いた線から、できあがりの線がどれだけはみ出すかを調べる
  const e = engine as unknown as { getPlan(d: Doc): { layout: { scale: number; ox: number; oy: number; height: number } }; getCuts(d: Doc, plan: unknown): { parts: { color: number; slabs: { loops: Ring[] }[] }[] }[] };
  for (const [mm, limit] of [[0.7, 0.1], [0.45, 0.17]]) for (const seed of [1, 2, 3]) {
    const g = (mm * 1000) / 140, shapes: Shape[] = [{ id: 1, color: 1, rule: 'nonzero', rings: [[0, 0, 1000, 0, 1000, 750, 0, 750]] }];
    const at = [...Array(9).keys()].map((i) => 100 * (i + 1)), rows = [...Array(6).keys()].map((i) => 107 * (i + 1));
    for (const x of at) shapes.push({ id: shapes.length + 1, color: 3, rule: 'nonzero', rings: [[x - g / 2, 0, x + g / 2, 0, x + g / 2, 750, x - g / 2, 750]] });
    for (const y of rows) shapes.push({ id: shapes.length + 1, color: 3, rule: 'nonzero', rings: [[0, y - g / 2, 1000, y - g / 2, 1000, y + g / 2, 0, y + g / 2]] });
    const d = { ...doc(), artW: 1000, artH: 750, shapes: engine.normalize(shapes, [0, 0, 1000, 750]) };
    const set: Doc = { ...d, settings: { ...d.settings, width: 150, height: 115, seed, count: 30 } }, plan = e.getPlan(set), { scale, ox, oy, height } = plan.layout;
    let most = 0;
    for (const c of e.getCuts(set, plan)) for (const p of c.parts) if (p.color === 3) for (const r of p.slabs[0].loops) for (let i = 0; i < r.length; i += 2) {
      const x = r[i], y = height - r[i + 1], u = at.map((v) => Math.abs(v * scale + ox - x) - mm / 2), v = rows.map((v) => Math.abs(v * scale + oy - y) - mm / 2);
      // 線の交わる角は、丸みがつくので調べない
      if (Math.min(...u) < 0.6 && Math.min(...v) < 0.6) continue;
      most = Math.max(most, Math.min(...u, ...v));
    }
    assert.ok(most < limit, `${mm}mmの線（分け方${seed}）が${most.toFixed(2)}mmはみ出す`);
  }
});

test('分け方は、絵の線に沿わない。前に保存した作業ファイルの分け方は変わらない', () => {
  // 分割線がちょうど重なりやすい、マス目の線
  const shapes: Shape[] = [{ id: 1, color: 1, rule: 'nonzero', rings: [[0, 0, 1000, 0, 1000, 750, 0, 750]] }];
  for (let i = 1; i < 6; i++) shapes.push({ id: shapes.length + 1, color: 3, rule: 'nonzero', rings: [[(i * 1000) / 6 - 1.7, 0, (i * 1000) / 6 + 1.7, 0, (i * 1000) / 6 + 1.7, 750, (i * 1000) / 6 - 1.7, 750]] });
  for (let i = 1; i < 4; i++) shapes.push({ id: shapes.length + 1, color: 3, rule: 'nonzero', rings: [[0, (i * 750) / 4 - 1.7, 1000, (i * 750) / 4 - 1.7, 1000, (i * 750) / 4 + 1.7, 0, (i * 750) / 4 + 1.7]] });
  const base = { ...doc(), artW: 1000, artH: 750, shapes: engine.normalize(shapes, [0, 0, 1000, 750]) };
  const lost = (dodge: boolean) => [1, 2, 3, 4].reduce((n, seed) => n + (engine.inspect({ ...base, settings: { ...base.settings, width: 150, height: 115, seed, dodge } }).checks.find((c) => c.title.includes('途切れる'))?.pieces?.length ?? 0), 0);
  const now = lost(true), before = lost(false);
  assert.ok(now <= before && now <= 2, `途切れるピース ${before} → ${now}`);
  const e = engine as unknown as { getPlan(d: Doc): { pieces: { area(): number }[] } };
  const areas = e.getPlan(doc({ dodge: false })).pieces.slice(0, 4).map((p) => Math.round(p.area()));
  assert.deepEqual(areas, [775, 810, 654, 633]);
});

test('すき間やノズルの太さを変えても、決めた切れ目は動かない', () => {
  for (const set of [{}, { layout: 'random', tab: 'angular', count: 40 }, { board: 'heart', dodge: false }, { board: 'silhouette', jitter: 0 }] as Partial<Settings>[]) {
    const d = doc(set), first = engine.layout(d);
    // 保存して開き直しても同じ
    d.cut = JSON.parse(JSON.stringify(first.cut));
    assert.deepEqual(engine.layout({ ...d, shapes: [...d.shapes] }).pieces, first.pieces);
    // 同じ分割線から、すき間の分だけ引っ込む。どの点も、もとのピースの線から、すき間の差の半分より離れない（とがった角はのぞく）
    for (const change of [{ gap: 0.3 }, { gap: 0.1 }, { nozzle: 0.6 }, { thicken: false }, { layer: 0.1, base: 2, numbers: true }] as Partial<Settings>[]) {
      const next = engine.layout({ ...d, settings: { ...d.settings, ...change } });
      assert.equal(next.cut!.id, first.cut!.id, JSON.stringify(change));
      assert.equal(next.pieces.length, first.pieces.length);
      const far = next.pieces.flatMap((p, i) => p[0].flatMap((x, k) => (k % 2 ? [] : [ringsDist(first.pieces[i], x, p[0][k + 1])]))).sort((a, b) => a - b);
      assert.ok(far[Math.floor(far.length * 0.99)] < 0.09, `${JSON.stringify(change)} ${far.at(-1)}`);
    }
    // 大きさを少し変えても、決め直さない。元に戻せば、まったく同じ形に戻る
    const bigger = engine.layout({ ...d, settings: { ...d.settings, width: d.settings.width + 3, height: d.settings.height + 2 } });
    assert.equal(bigger.cut!.id, first.cut!.id);
    assert.deepEqual(engine.layout(d).pieces, first.pieces);
    // 個数や番号を変えたら、決め直す
    assert.notEqual(engine.layout({ ...d, settings: { ...d.settings, seed: 9 } }).cut!.id, first.cut!.id);
  }
});

test('不ぞろいさが0のマス目では、角がまっすぐに並ぶ', () => {
  const v = engine.layout(doc({ jitter: 0 })).cut!.verts, xs = new Set(v.filter((_, i) => !(i % 2)).map((x) => x.toFixed(6))), ys = new Set(v.filter((_, i) => i % 2).map((y) => y.toFixed(6)));
  assert.equal(xs.size * ys.size, v.length / 2);
});

test('自動の高さは、どの色も2層以上の差がつく', () => {
  const colors = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, hex: `#${i}${i}4080`, height: 0 }));
  for (const layer of [0.12, 0.2, 0.28]) {
    const h = autoHeights({ shapes: [], colors }, 'dark', layer).map((c) => c.height).sort((a, b) => a - b);
    for (let i = 1; i < h.length; i++) assert.ok(h[i] - h[i - 1] > layer * 1.9);
    const r = respace(autoHeights({ shapes: [], colors }, 'dark', 0.2), 0.2, layer).map((c) => c.height).sort((a, b) => a - b);
    for (let i = 1; i < r.length; i++) assert.ok(r[i] - r[i - 1] > layer * 1.9, '層の厚みを変えても差が残る');
  }
});

test('色数の上限に合わせて減らすとき、小さくても目立つ色を残す', () => {
  // 空、山、雪、太陽、草、枝、花びら、花の芯。土台はクリーム色
  const hex = ['#8fd0e8', '#2f6fb5', '#ffffff', '#e4573d', '#2f8f63', '#5b3a26', '#f29bb8', '#f2b632'];
  const w = [0.5, 0.2, 0.03, 0.03, 0.2, 0.01, 0.025, 0.005];
  const run = (max: number) => pickColors(hex.map((h, id) => ({ id, hex: h })), new Map(w.map((v, id) => [id, v])), max, '#f3efe6');
  for (const max of [4, 5]) {
    const m = run(max);
    assert.ok(new Set([...m.values(), BASE]).size <= max);
    assert.equal(m.get(2), BASE, '雪は土台の色にまとめる');
    assert.notEqual(m.get(3), m.get(0), '太陽は空に溶けない');
    assert.ok(![1, 4].includes(m.get(7)!), '黄色を青や緑にしない');
  }
});

test('色を減らすとき、赤、青、緑をまとめて灰色にしない', () => {
  const list: [string, number][] = [['#9e9e9e', 0.3], ['#cccccc', 0.2], ['#e53935', 0.07], ['#1e88e5', 0.07], ['#43a047', 0.07], ['#fdd835', 0.05], ['#212121', 0.05], ['#795548', 0.04], ['#ff8a80', 0.04], ['#80d8ff', 0.04], ['#a5d6a7', 0.03], ['#ffffff', 0.04]];
  const m = pickColors(list.map(([hex], id) => ({ id, hex })), new Map(list.map(([, v], id) => [id, v])), 5, '#f3efe6');
  assert.equal(new Set([2, 3, 4].map((id) => m.get(id))).size, 3, '赤、青、緑が別の色のまま');
});

/** 3MFの全部の部品が、印刷台の内側にあること */
const onBed = (xml: string, d: Doc, name: string) => {
  const box = new Map<string, number[]>();
  for (const o of xml.matchAll(/<object id="(\d+)"[^>]*>([\s\S]*?)<\/object>/g)) {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const v of o[2].matchAll(/<vertex x="([^"]+)" y="([^"]+)"/g)) { b[0] = Math.min(b[0], +v[1]); b[1] = Math.min(b[1], +v[2]); b[2] = Math.max(b[2], +v[1]); b[3] = Math.max(b[3], +v[2]); }
    for (const c of o[2].matchAll(/component objectid="(\d+)"/g)) { const q = box.get(c[1])!; b[0] = Math.min(b[0], q[0]); b[1] = Math.min(b[1], q[1]); b[2] = Math.max(b[2], q[2]); b[3] = Math.max(b[3], q[3]); }
    box.set(o[1], b);
  }
  for (const i of xml.matchAll(/<item objectid="(\d+)" transform="([^"]+)"/g)) {
    const b = box.get(i[1])!, m = i[2].split(' ').map(Number);
    for (const [x, y] of [[b[0], b[1]], [b[2], b[3]]]) {
      const X = x * m[0] + y * m[3] + m[9], Y = x * m[1] + y * m[4] + m[10];
      assert.ok(X > -0.01 && X < d.settings.bedW + 0.01 && Y > -0.01 && Y < d.settings.bedD + 0.01, `${name} ${X} ${Y}`);
    }
  }
};

const unzip = (d: Uint8Array) => new Map([...unzipRaw(d)].map(([n, q]) => [n, new TextDecoder().decode(q)]));
const unzipRaw = (d: Uint8Array) => {
  const v = new DataView(d.buffer, d.byteOffset), out = new Map<string, Uint8Array>();
  let o = 0;
  while (v.getUint32(o, true) === 0x04034b50) {
    const size = v.getUint32(o + 18, true), n = v.getUint16(o + 26, true);
    const name = new TextDecoder().decode(d.subarray(o + 30, o + 30 + n));
    out.set(name, inflateRawSync(d.subarray(o + 30 + n, o + 30 + n + size)));
    o += 30 + n + size;
  }
  return out;
};

test('パスの読み取り', () => {
  const [p] = flattenPath('M10-5h10v10H10z', 0.1);
  assert.deepEqual(p, { pts: [10, -5, 20, -5, 20, 5, 10, 5], closed: true, at: [0, 1, 2, 3] });
  // 曲線は折れ線に分かれるが、もとの頂点の番号は残る（矢印を付ける所を探すのに使う）
  const [c] = flattenPath('M0 0C0 10 10 10 10 0L20 0', 0.01);
  assert.equal(c.at!.length, 3);
  assert.deepEqual(c.at!.map((i) => c.pts[2 * i]), [0, 10, 20]);
  const arc = flattenPath('M0 0a5 5 0 1110 0 5 5 0 01-10 0', 0.001)[0].pts;
  assert.ok(Math.abs(Math.abs(area(arc)) - Math.PI * 25) < 0.1);
  assert.equal(flattenPath('M0 0L10 10 20 20 oops', 0.1)[0].pts.length, 6);
});
test('破線', () => {
  assert.deepEqual(dash([0, 0, 10, 0], false, [3, 2], 0), [[0, 0, 3, 0], [5, 0, 8, 0]]);
  assert.equal(dash([0, 0, 10, 0], false, [0, 5], 0).length, 2);
});
