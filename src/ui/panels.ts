import { autoHeights, BASE, colorDist, respace, type HeightOrder } from '../core/color.ts';
import type { BoardShape, Check, Doc, ExportKind, Inspection } from '../core/types.ts';
import { ImportError, FONTS } from '../svg/import.ts';
import { download, h, icon, s, toast } from './dom.ts';
import { recolor, retype, shiftShape } from './edit.ts';
import { Cancelled, engine, Stale } from './engine.ts';
import { LIMITS, openBlank, openSvg, projectText, wide } from './files.ts';
import { nextId, store, type Step, type Tool } from './store.ts';

type Sync = () => void;
interface Panel { el: HTMLElement; sync: Sync }

const S = () => store.doc!.settings;

export const report = (e: unknown) => {
  if (e instanceof Stale) return;
  if (e instanceof Cancelled) { toast('中止しました。'); return; }
  console.error(e);
  toast(e instanceof ImportError ? e.message : 'うまく処理できませんでした。1つ前に戻すか、設定を変えてもう一度試してください。', undefined, 0);
};

const section = (title: string, ...kids: (Node | string | null)[]) => h('section', {}, h('h3', {}, title), ...kids);
const hint = (t: string) => h('p', { class: 'hint' }, t);

/** つまみと数値入力の組 */
const slider = (syncs: Sync[], o: {
  label: string; key: keyof typeof LIMITS; step: number; unit?: string; min?: number; max?: number; help?: string;
  get?: (v: number) => number; put?: (v: number) => number; set?: (v: number) => void; digits?: number;
}) => {
  const [lo, hi] = LIMITS[o.key], get = o.get ?? ((v: number) => v), put = o.put ?? ((v: number) => v);
  const min = o.min ?? get(lo), max = o.max ?? get(hi);
  const id = `f-${o.key}`;
  const range = h('input', { type: 'range', id, min, max, step: o.step });
  const num = h('input', { type: 'number', min: get(lo), max: get(hi), step: o.step, 'aria-label': `${o.label}（数値で入力）` });
  const apply = (v: number) => {
    if (!Number.isFinite(v)) return;
    const c = Math.min(hi, Math.max(lo, put(v)));
    if (o.set) o.set(c); else store.settings({ [o.key]: c });
  };
  range.addEventListener('input', () => apply(+range.value));
  const now = () => String(+get(S()[o.key] as number).toFixed(o.digits ?? 2));
  // 空のまま、または数でないものを入れたときは、元の値に戻す
  num.addEventListener('change', () => { if (num.value.trim() !== '') apply(+num.value); num.value = now(); });
  const sync = () => {
    range.value = now();
    if (document.activeElement !== num) num.value = now();
  };
  syncs.push(sync);
  return h('div', { class: 'field' },
    h('label', { for: id }, o.label), h('div', { class: 'row' }, range, h('span', { class: 'num' }, num, o.unit ?? 'mm')), o.help ? hint(o.help) : null);
};

const choice = <T extends string>(syncs: Sync[], label: string, get: () => T, set: (v: T) => void, list: { v: T; t: string; pic?: Node }[], cls = '') => {
  const btns = list.map((o) => h('button', { type: 'button', role: 'radio', onclick: () => set(o.v) }, o.pic ?? null, h('span', {}, o.t)));
  const box = h('div', { class: `choice ${cls}`, role: 'radiogroup', 'aria-label': label }, ...btns);
  box.addEventListener('keydown', (e) => {
    const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const i = (list.findIndex((o) => o.v === get()) + d + list.length) % list.length;
    set(list[i].v);
    btns[i].focus();
  });
  syncs.push(() => btns.forEach((b, i) => {
    const on = list[i].v === get();
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  }));
  return box;
};
const check = (syncs: Sync[], label: string, key: 'numbers' | 'tray' | 'trayGuide' | 'thicken' | 'lockRatio', help?: string) => {
  const c = h('input', { type: 'checkbox' });
  c.addEventListener('change', () => store.settings({ [key]: c.checked, ...(key === 'lockRatio' ? { ratio: S().width / S().height } : {}) }));
  syncs.push(() => { c.checked = S()[key]; });
  return h('div', { class: 'field' }, h('label', { class: 'check' }, c, label), help ? hint(help) : null);
};
const pic = (d: string) => s('svg', { viewBox: '0 0 40 32', width: 40, height: 32, 'aria-hidden': 'true' }, s('path', { d, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' }));

const goto = (step: Step) => {
  const w = wide();
  store.setUi({ step, view: step === 4 ? '3d' : step !== 1 && w ? 'both' : '2d' });
};
export const go = goto;
const next = (step: Step, label: string) => h('button', { type: 'button', class: 'primary next', onclick: () => goto(step) }, label);

// ---------- 1. 絵を選ぶ ----------
const SAMPLES = [['fuji', '富士山と桜'], ['cat', 'ねこ'], ['rocket', 'ロケット'], ['fish', 'さかな']];

export const pickFile = () => document.getElementById('file')!.click();

const stepArt = (): Panel => {
  const syncs: Sync[] = [];
  const nextBox = h('div');
  syncs.push(() => { nextBox.hidden = !store.doc; });
  nextBox.append(next(2, '次へ：色と高さ'));
  const el = h('div', {},
    section('絵を選ぶ',
      h('button', { type: 'button', class: 'drop', onclick: pickFile }, icon('file', 30), h('strong', {}, '絵のファイルを選ぶ'), h('span', {}, 'ここにドロップしても開けます')),
      hint('SVG（線や面でできた絵）がいちばんきれいに仕上がります。Illustrator、Inkscape、Canva、Figmaなどから書き出せます。'),
      hint('写真は6色、イラストなどの画像（PNG、JPEG）は8色までの絵に置き換えて開きます。色の境目がはっきりしたイラストやロゴ向きです。'),
      hint('ファイルはこのブラウザーの中だけで処理し、外へは送りません。')),
    section('続きから始める', h('button', { type: 'button', onclick: pickFile }, icon('folder'), '作業ファイルを開く'),
      hint('保存しておいた「〜.jigsaw.json」を選びます。')),
    section('見本で試す', h('div', { class: 'samples' }, ...SAMPLES.map(([id, name]) => h('button', {
      type: 'button', onclick: async () => {
        try { await openSvg(await (await fetch(`samples/${id}.svg`)).text(), name); } catch (e) { report(e); }
      },
    }, h('img', { src: `samples/${id}.svg`, alt: '', width: 120, height: 90 }), h('span', {}, name))))),
    section('自分で描く', h('button', { type: 'button', onclick: openBlank }, icon('brush'), '白い板に描く')),
    nextBox);
  return { el, sync: () => syncs.forEach((f) => f()) };
};

// ---------- 2. 色と高さ ----------
const stepColor = (): Panel => {
  const syncs: Sync[] = [];
  const notes = h('div', { class: 'notes', role: 'status' });
  syncs.push(() => {
    notes.hidden = !store.ui.notes.length;
    notes.replaceChildren(...store.ui.notes.map((n) => h('p', {}, n)), h('button', { type: 'button', class: 'plain', onclick: () => store.setUi({ notes: [] }) }, '閉じる'));
  });
  const list = h('div', { class: 'colors' });
  let sig = '';
  const rows: Sync[] = [];
  const build = () => {
    rows.length = 0;
    const d = store.doc!;
    list.replaceChildren(...[...d.colors].map((c) => {
      const cur = () => store.doc!.colors.find((q) => q.id === c.id);
      const edit = (p: { hex?: string; height?: number }, tag: string) => {
        const x = store.doc!;
        store.commit({ ...x, colors: x.colors.map((q) => (q.id === c.id ? { ...q, ...p } : q)) }, tag);
      };
      const sw = h('input', { type: 'color', 'aria-label': 'この色を別の色に変える' });
      sw.addEventListener('input', () => edit({ hex: sw.value }, `hex${c.id}`));
      const range = h('input', { type: 'range', min: -1, max: 5, 'aria-label': '高さ' });
      range.addEventListener('input', () => edit({ height: +range.value }, `h${c.id}`));
      const num = h('input', { type: 'number', min: -5, max: 20, 'aria-label': '高さ（数値で入力）' });
      num.addEventListener('change', () => {
        if (num.value !== '' && Number.isFinite(+num.value)) edit({ height: Math.min(20, Math.max(-5, +num.value)) }, '');
        num.value = String(cur()?.height ?? 0);
      });
      const pickBtn = h('button', { type: 'button', class: 'swatch', onclick: () => {
        // 図形を選んでいるときは、その図形の色を変える
        if (store.ui.tool === 'select' && store.ui.selection.length) { recolor(store.ui.selection, c.id); store.setUi({ color: c.id }); return; }
        store.setUi({ color: c.id, tool: ['select', 'erase'].includes(store.ui.tool) ? 'fill' : store.ui.tool });
      } });
      const del = h('button', { type: 'button', class: 'plain icon-btn', title: 'この色をなくして、近い色にまとめる', 'aria-label': 'この色をなくして、近い色にまとめる', onclick: () => mergeInto(c.id) }, icon('merge', 18));
      const row = h('div', { class: 'color-row' }, pickBtn, range, h('span', { class: 'num' }, num, 'mm'),
        h('label', { class: 'edit', title: 'この色を別の色に変える' }, icon('pencil', 18), sw), del);
      rows.push(() => {
        const q = cur(), x = store.doc!;
        if (!q) return;
        sw.value = q.hex;
        range.step = num.step = String(x.settings.layer);
        range.value = String(q.height);
        if (document.activeElement !== num) num.value = String(q.height);
        const on = store.ui.color === c.id;
        row.classList.toggle('on', on);
        pickBtn.setAttribute('aria-pressed', String(on));
        pickBtn.style.background = q.hex;
        pickBtn.title = store.ui.tool === 'select' && store.ui.selection.length ? '選んだ図形をこの色にする' : 'この色で塗る';
        pickBtn.setAttribute('aria-label', `色${x.colors.indexOf(q) + 1}（${q.hex}）で塗る`);
        del.disabled = x.colors.length < 2;
      });
      return row;
    }));
  };
  syncs.push(() => {
    const k = store.doc!.colors.map((c) => c.id).join();
    if (k !== sig) { sig = k; build(); }
    rows.forEach((f) => f());
  });
  const baseHex = h('input', { type: 'color', 'aria-label': '土台の色' });
  baseHex.addEventListener('input', () => store.settings({ baseHex: baseHex.value }));
  const baseChip = h('i', { class: 'swatch' });
  syncs.push(() => { baseHex.value = S().baseHex; baseChip.style.background = S().baseHex; });
  const profile = h('div', { class: 'profile', role: 'img', 'aria-label': '横から見た高さの比較' });
  syncs.push(() => drawProfile(profile, store.doc!));
  const setAll = (o: HeightOrder) => { const d = store.doc!; store.commit({ ...d, colors: autoHeights(d, o, d.settings.layer) }); };
  const el = h('div', {}, notes,
    section('色ごとの高さ', profile, hint('丸を押すと、その色で塗れます。つまみで高さを変えます。'), list,
      h('div', { class: 'color-row base' }, baseChip, h('span', {}, '土台（塗っていないところ）'), h('label', { class: 'edit', title: '土台の色を変える' }, icon('pencil', 18), baseHex)),
      h('div', { class: 'btns' },
        h('button', { type: 'button', onclick: addColor }, icon('plus', 18), '色を足す'),
        h('button', { type: 'button', onclick: mergeClosest }, icon('merge', 18), '似た色をまとめる'))),
    section('高さをまとめて決める', h('div', { class: 'btns' },
      h('button', { type: 'button', onclick: () => setAll('front') }, '手前の絵ほど高く'),
      h('button', { type: 'button', onclick: () => setAll('dark') }, '濃い色ほど高く'),
      h('button', { type: 'button', onclick: () => setAll('light') }, '明るい色ほど高く'),
      h('button', { type: 'button', onclick: () => setAll('flat') }, '全部同じ')),
    hint('色ごとに高さがちがうと、1色ずつしか使えないプリンターでも、途中でフィラメントを交換するだけで色分けできます。')),
    slider(syncs, { label: '土台の厚み', key: 'base', step: 0.2, max: 6 }),
    next(3, '次へ：形と分け方'));
  return { el, sync: () => syncs.forEach((f) => f()) };
};

/** 色の高さを横から見た図 */
const drawProfile = (el: HTMLElement, d: Doc) => {
  const W = 300, H = 84, base = d.settings.base, n = d.colors.length + 1;
  const max = Math.max(base + 1, ...d.colors.map((c) => base + c.height)), k = (H - 8) / max;
  const w = W / n, y = (v: number) => H - Math.max(v, 0) * k;
  const g = s('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none' });
  const rect = (x: number, a: number, b: number, fill: string, ww = w) => g.append(s('rect', { x, y: y(b), width: ww + 0.3, height: Math.max(0, y(a) - y(b)), fill }));
  rect(0, 0, base, d.settings.baseHex, w);
  [...d.colors].sort((a, b) => a.height - b.height).forEach((c, i) => {
    const top = Math.max(0.8, base + c.height), floor = Math.min(base, top - 0.6);
    rect((i + 1) * w, 0, floor, d.settings.baseHex);
    rect((i + 1) * w, floor, top, c.hex);
  });
  g.append(s('path', { d: `M0 ${y(base)}H${W}`, stroke: '#1c2b30', 'stroke-width': 1, 'stroke-dasharray': '3 3', 'vector-effect': 'non-scaling-stroke' }));
  el.replaceChildren(g, h('span', {}, '横から見た図'));
};

const addColor = () => {
  const d = store.doc!, id = nextId(d.colors);
  const pool = ['#d8453a', '#2f6fb5', '#f2b632', '#3b9a5f', '#8a55b0', '#e77fa8', '#2a2a30', '#ffffff', '#8a5a3c'];
  const hex = pool.find((p) => d.colors.every((c) => colorDist(c.hex, p) > 0.08)) ?? '#808080';
  const height = +Math.min(5, Math.max(0, ...d.colors.map((c) => c.height)) + d.settings.layer * 2).toFixed(2);
  store.commit({ ...d, colors: [...d.colors, { id, hex, height }] });
  store.setUi({ color: id });
};
const remap = (map: Map<number, number>) => {
  const d = store.doc!, left = new Set(map.values());
  store.commit({ ...d, colors: d.colors.filter((c) => left.has(c.id)), shapes: d.shapes.map((q) => (q.color === null ? q : { ...q, color: map.get(q.color) ?? q.color })) });
};
const mergeInto = (id: number) => {
  const d = store.doc!, me = d.colors.find((c) => c.id === id)!;
  const to = d.colors.filter((c) => c.id !== id).sort((a, b) => colorDist(a.hex, me.hex) - colorDist(b.hex, me.hex))[0];
  if (!to) return;
  remap(new Map(d.colors.map((c) => [c.id, c.id === id ? to.id : c.id])));
  toast('近い色にまとめました。', { label: '元に戻す', run: () => store.undo() });
};
const mergeClosest = async () => {
  const d = store.doc!;
  if (d.colors.length < 2) { toast('まとめられる色がありません。'); return; }
  try { const m = await engine.reduce(d, d.colors.length - 1); if (store.doc === d) remap(m); } catch (e) { report(e); }
};

// ---------- 3. 形と分け方 ----------
const resize = (key: 'width' | 'height', v: number) => {
  const st = S(), other = key === 'width' ? 'height' : 'width';
  if (!st.lockRatio) { store.settings({ [key]: v }); return; }
  // 毎回、覚えておいた比から求める。もう一方が範囲を出るときは、両方を範囲の内側で止める
  const k = key === 'width' ? 1 / st.ratio : st.ratio, r1 = (n: number) => +n.toFixed(1);
  const o = Math.min(500, Math.max(30, v * k));
  store.settings({ [key]: r1(Math.min(500, Math.max(30, o / k))), [other]: r1(o) });
};
const snap = (v: number, layer: number) => +(Math.round(v / layer) * layer).toFixed(3);
/** 土台と色の高さを、1層の厚みの倍数にそろえる */
const snapped = (d: Doc, layer: number, from: Pick<Doc, 'colors' | 'settings'> = d): Doc => ({
  ...d, colors: respace(from.colors, from.settings.layer, layer),
  settings: { ...d.settings, layer, base: Math.max(Math.ceil(LIMITS.base[0] / layer - 1e-6) * layer, snap(from.settings.base, layer)) },
});
/** 土台を含めて max 色になるまで、似た色をまとめる */
const limitColors = async (max: number) => {
  const d = store.doc!, base = d.settings.baseHex;
  try {
    const m = await engine.reduce(d, max, base);
    if (store.doc !== d) return;
    // 土台の色にまとめる色は、高さを残したまま、色だけ土台と同じにする
    const toBase = d.colors.find((c) => m.get(c.id) === BASE);
    const map = new Map([...m].map(([k, v]) => [k, v === BASE ? toBase!.id : v])), left = new Set(map.values());
    store.commit({
      ...d, colors: d.colors.filter((c) => left.has(c.id)).map((c) => (c === toBase ? { ...c, hex: base } : c)),
      shapes: d.shapes.map((q) => (q.color === null ? q : { ...q, color: map.get(q.color) ?? q.color })),
    });
    toast(`似た色をまとめて、土台を含めて${max}色にしました。`, { label: '元に戻す', run: () => store.undo() }, 9000);
  } catch (e) { report(e); }
};
let origin: Doc | null = null, originTime = 0;
/** 1層の厚みを変えたら、高さも合わせる。つまみを動かすあいだは最初の高さから計算し、ずれをためない */
const setLayer = (layer: number) => {
  const d = store.doc!, now = performance.now();
  if (!origin || now - originTime > 1200) origin = d;
  originTime = now;
  store.commit(snapped(d, layer, origin), 'layer');
};
const applyFix = (f: NonNullable<Check['fixes']>[number]) => {
  const d = store.doc!, s = d.settings;
  if (f.kind === 'snap') store.commit(snapped(d, s.layer));
  if (f.kind === 'no-tray') store.settings({ tray: false });
  if (f.kind === 'shrink') {
    const k = f.scale ?? 1, cut = (v: number) => Math.max(30, Math.floor(v * k * 10) / 10);
    store.settings({ width: cut(s.width), height: cut(s.height) });
  }
};
const stepCut = (): Panel => {
  const syncs: Sync[] = [];
  const count = h('p', { class: 'result', role: 'status' });
  syncs.push(() => {
    const n = store.layout?.pieces.length;
    count.textContent = n ? `できあがりは${n}ピース` : '分け方を計算しています';
  });
  const height = slider(syncs, { label: '縦', key: 'height', step: 1, max: 300, set: (v) => resize('height', v) });
  syncs.push(() => { height.hidden = S().board === 'silhouette'; });
  const guide = check(syncs, 'トレイの底にピースの線を彫る', 'trayGuide', '小さな子ども向けの型はめのように、置く場所がわかります。');
  const wall = slider(syncs, { label: 'トレイのふちの幅', key: 'trayWall', step: 0.5 });
  syncs.push(() => { guide.hidden = wall.hidden = !S().tray; });
  const wave = hint('「なみ」は引っかかりがなく、横に引くと外れます。トレイに入れて使う形です。');
  syncs.push(() => { wave.hidden = S().tab !== 'wave'; });
  const el = h('div', {},
    section('分け方',
      choice(syncs, '分け方', () => S().layout, (v) => store.settings({ layout: v }), [
        { v: 'grid', t: '縦横にそろえる', pic: pic('M4 4h32v24H4zM15 4v24M25 4v24M4 12h32M4 20h32') },
        { v: 'random', t: 'ばらばら', pic: pic('M4 4h32v24H4zM14 4l3 9-13 5M17 13l10-2 3-7M27 11l3 9 6 1M30 20l-9 8M17 13l0 8-4 7') }]),
      choice(syncs, 'つなぎ目の形', () => S().tab, (v) => store.settings({ tab: v }), [
        { v: 'classic', t: 'まる', pic: pic('M2 22h12c3 0 0-3-1-6a7 7 0 1114 0c-1 3-4 6-1 6h12') },
        { v: 'angular', t: 'かくかく', pic: pic('M2 24h13L11 9h18l-4 15h13') },
        { v: 'wave', t: 'なみ', pic: pic('M2 16c6 0 7-9 12-9s7 18 12 18 6-9 12-9') }]), wave,
      slider(syncs, { label: 'ピースの数', key: 'count', step: 1, max: 150, unit: '個' }), count,
      h('button', { type: 'button', class: 'dice', onclick: () => store.commit({ ...store.doc!, settings: { ...S(), seed: 1 + Math.floor(Math.random() * 999999) } }) }, icon('dice'), 'ちがう分け方にする'),
      slider(syncs, { label: '不ぞろいさ', key: 'jitter', step: 5, unit: '%', get: (v) => v * 100, put: (v) => v / 100, digits: 0 }),
      slider(syncs, { label: '出っぱりの大きさ', key: 'tabSize', step: 5, unit: '%', get: (v) => v * 100, put: (v) => v / 100, digits: 0 })),
    section('パズルの形と大きさ',
      choice<BoardShape>(syncs, 'パズルの形', () => S().board, (v) => store.settings({ board: v }), [
        { v: 'round', t: '角丸', pic: pic('M9 5h22a4 4 0 014 4v14a4 4 0 01-4 4H9a4 4 0 01-4-4V9a4 4 0 014-4z') },
        { v: 'rect', t: '四角', pic: pic('M5 5h30v22H5z') },
        { v: 'ellipse', t: 'まる', pic: pic('M20 4c9 0 15 5 15 12s-6 12-15 12S5 23 5 16 11 4 20 4z') },
        { v: 'hex', t: '六角', pic: pic('M12 4h16l8 12-8 12H12L4 16z') },
        { v: 'heart', t: 'ハート', pic: pic('M20 9c2-4 5-5 8-5 4 0 7 3 7 8 0 7-8 12-15 17C13 24 5 19 5 12c0-5 3-8 7-8 3 0 6 1 8 5z') },
        { v: 'silhouette', t: '絵の形', pic: pic('M8 26c-4-5-4-10 1-12l-1-9 7 5h8l7-5-1 9c5 3 5 8 1 12z') }], 'three'),
      slider(syncs, { label: '横', key: 'width', step: 1, max: 300, set: (v) => resize('width', v) }), height,
      check(syncs, '縦横の比を保つ', 'lockRatio'),
      slider(syncs, { label: '絵のまわりの余白', key: 'margin', step: 0.5, max: 25 }),
      choice(syncs, '絵の収め方', () => S().fit, (v) => store.settings({ fit: v }), [{ v: 'contain', t: '絵を全部入れる' }, { v: 'cover', t: '板いっぱいに広げる' }])),
    section('はめ合いとトレイ',
      slider(syncs, { label: 'ピースのすき間', key: 'gap', step: 0.05, max: 0.6, help: '大きいほどゆるくなります。多くのプリンターでは0.15〜0.3mmが目安です。' }),
      check(syncs, 'はめて飾れるトレイも作る', 'tray'), guide, wall,
      check(syncs, 'ピースの裏に番号を彫る', 'numbers', '組み立てに困ったときの手がかりになります。')),
    h('details', {}, h('summary', {}, '細かい印刷設定'),
      slider(syncs, { label: '1層の厚み', key: 'layer', step: 0.04, set: setLayer, help: 'スライサー（印刷用の変換ソフト）の「積層ピッチ」と同じ値にします。変えると、土台と色の高さもこの倍数にそろえます。' }),
      slider(syncs, { label: 'ノズルの太さ', key: 'nozzle', step: 0.1 }),
      slider(syncs, { label: '底のふちを引っ込める量', key: 'foot', step: 0.05, help: '1層目がつぶれて広がり、ピースがはまらなくなるのを防ぎます。' }),
      check(syncs, '細い線を印刷できる太さに太らせる', 'thicken')),
    next(4, '次へ：確認と保存'));
  return { el, sync: () => syncs.forEach((f) => f()) };
};

// ---------- 4. 確認と保存 ----------
const BEDS: [string, number, number][] = [
  ['Bambu Lab A1 / P1 / X1', 256, 256], ['Bambu Lab A1 mini', 180, 180], ['Creality Ender-3', 220, 220], ['Prusa MK4', 250, 210], ['Prusa MINI', 180, 180],
];
export interface SaveView { mark: (pieces: number[]) => void; mode: (m: 'puzzle' | 'plates') => void; getMode: () => 'puzzle' | 'plates' }

const stepSave = (v: SaveView): Panel => {
  const syncs: Sync[] = [];
  const result = h('div', { class: 'checks' }), facts = h('dl', { class: 'facts' }), swap = h('div');
  let last: Doc | null = null, info: Inspection | null = null;
  const save = (kind: ExportKind, label: string, sub: string, primary = false) => {
    const b = h('button', { type: 'button', class: primary ? 'primary save' : 'save' }, icon('save'), h('span', {}, h('strong', {}, label), h('small', {}, sub)));
    b.addEventListener('click', async () => {
      b.disabled = true;
      b.classList.add('busy');
      try {
        const f = await engine.export(store.doc!, kind);
        download(f.name, f.data, f.mime);
        toast(`「${f.name}」を保存しました。`);
      } catch (e) { report(e); }
      b.disabled = false;
      b.classList.remove('busy');
    });
    return b;
  };
  const run = async () => {
    const d = store.doc!;
    if (store.halted === d) {
      last = null;
      result.removeAttribute('aria-busy');
      result.replaceChildren(h('p', { class: 'wait' }, '計算を中止したので、まだ調べていません。'), h('button', { type: 'button', onclick: () => { store.halted = null; store.emit(); } }, 'もう一度計算'));
      return;
    }
    if (d === last) return;
    last = d;
    result.setAttribute('aria-busy', 'true');
    if (!info) result.replaceChildren(h('p', { class: 'wait' }, '印刷できるデータか調べています'));
    try {
      info = await engine.inspect(d);
      if (store.doc !== d) return;
      render(info, d);
      store.emit();
      result.removeAttribute('aria-busy');
    } catch (e) {
      if (e instanceof Stale || e instanceof Cancelled) return;
      result.removeAttribute('aria-busy');
      result.replaceChildren(h('p', {}, 'データを調べられませんでした。前の手順に戻り、ピースの数や大きさを変えてください。'));
      report(e);
    }
  };
  const row = (c: Check) => h('div', { class: `check-row ${c.level}` }, icon(c.level),
    h('div', {}, h('strong', {}, c.title), h('p', {}, c.detail),
      c.pieces?.length ? h('button', { type: 'button', class: 'plain', onclick: () => v.mark(c.pieces!) }, '場所を見る') : null,
      c.fixes?.length ? h('div', { class: 'btns' }, ...c.fixes.map((f) => h('button', { type: 'button', onclick: () => applyFix(f) }, f.label))) : null));
  const render = (i: Inspection, d: Doc) => {
    const bad = i.checks.filter((c) => c.level !== 'ok'), ok = i.checks.filter((c) => c.level === 'ok');
    const worst = bad.some((c) => c.level === 'bad') ? 'bad' : bad.length ? 'warn' : 'ok';
    result.replaceChildren(
      h('p', { class: `verdict ${worst}` }, { ok: 'このまま印刷できます', warn: '印刷できますが、気になる点があります', bad: '直したほうがよい点があります' }[worst]),
      ...bad.map(row), h('details', {}, h('summary', {}, `問題のなかった項目（${ok.length}）`), ...ok.map(row)));
    const total = i.grams + i.trayGrams, hours = (n: number) => (n < 1 ? `${Math.max(1, Math.round(n * 6)) * 10}分` : `${Math.round(n)}時間`);
    // 実際の速さは機種と設定で大きく変わるので、速い機種と標準的な機種の幅で示す
    const lo = hours(total / 22), hi = hours(total / 10);
    const f = (a: string, b: string) => [h('dt', {}, a), h('dd', {}, b)];
    facts.replaceChildren(...f('ピース', `${i.pieceCount}個`), ...f('大きさ', `${i.size[0].toFixed(0)}×${i.size[1].toFixed(0)}×${i.size[2].toFixed(1)}mm`),
      ...f('材料の目安', `約${Math.round(i.grams)}g${i.trayVolume ? `＋トレイ約${Math.round(i.trayGrams)}g` : ''}（中身15%のとき）`),
      ...f('時間の目安', `${lo === hi ? `約${lo}` : `約${lo}〜${hi}`}（機種で大きく変わります）`), ...f('印刷台', `${i.plates}枚分${i.trayVolume ? '＋トレイ' : ''}`));
    swap.replaceChildren(section('1色のプリンターで色分けする', i.swaps
      ? h('div', {}, hint('スライサーで次の層に「フィラメント交換（一時停止）」を入れると、この見た目のまま印刷できます。'),
        h('ol', { class: 'swaps' }, h('li', {}, chip(i.swaps.start), '最初にセットする色'),
          ...i.swaps.steps.map((q) => h('li', {}, chip(q.hex), h('strong', {}, `${q.layer}層目`), `高さ${q.z.toFixed(1)}mmを過ぎたら交換`))),
        thinSwap(i, d) ? h('div', { class: 'notes' }, h('p', {}, '1層だけの色があり、下の色が透けることがあります。'),
          h('button', { type: 'button', onclick: () => store.commit({ ...d, colors: respace(d.colors, d.settings.layer, d.settings.layer, 2) }) }, 'どの色も2層以上にする')) : null,
        hint(`1層の厚みを、1層目も含めて${d.settings.layer}mmにした場合の層の番号です。スライサーで高さも確かめてください。`))
      : hint('同じ高さに2色以上あるか、彫り込みがあるため、フィラメント交換だけでは色分けできません。色ごとに高さを変えると使えます。多色のプリンターなら、3MFか色別STLでこのまま印刷できます。')));
  };
  const thinSwap = (i: Inspection, d: Doc) => {
    const z = [...i.swaps!.steps.map((q) => q.z), i.size[2]];
    return z.some((v, k) => k > 0 && v - z[k - 1] < d.settings.layer * 1.5);
  };
  const chip = (hex: string) => { const e = h('i', { class: 'chip' }); e.style.background = hex; return e; };
  syncs.push(() => { void run(); });

  const bed = h('select', { id: 'bed' }, ...BEDS.map(([n, w, d], i) => h('option', { value: i }, `${n}（${w}×${d}）`)), h('option', { value: 'custom' }, '大きさを自分で決める'));
  let custom = false;
  bed.addEventListener('change', () => {
    custom = bed.value === 'custom';
    if (!custom) store.settings({ bedW: BEDS[+bed.value][1], bedD: BEDS[+bed.value][2] }); else store.emit();
  });
  const size = h('div', {}, slider(syncs, { label: '印刷台の横', key: 'bedW', step: 1, max: 400 }), slider(syncs, { label: '印刷台の奥行き', key: 'bedD', step: 1, max: 400 }));
  syncs.push(() => {
    const i = BEDS.findIndex(([, w, d], k) => w === S().bedW && d === S().bedD && (bed.value === 'custom' || +bed.value === k || BEDS.findIndex((b) => b[1] === w && b[2] === d) === k));
    if (i < 0) custom = true;
    if (custom) bed.value = 'custom'; else if (BEDS[+bed.value]?.[1] !== S().bedW || BEDS[+bed.value]?.[2] !== S().bedD) bed.value = String(i);
    size.hidden = !custom;
  });
  const name = h('input', { type: 'text', id: 'name', maxlength: 60 });
  name.addEventListener('change', () => store.commit({ ...store.doc!, name: name.value.trim() || 'パズル' }));
  syncs.push(() => { if (document.activeElement !== name) name.value = store.doc!.name; });
  const trayBtn = save('stl-tray', 'トレイだけ', 'STL');
  syncs.push(() => { trayBtn.hidden = !S().tray; });

  const many = h('div', { class: 'notes' });
  syncs.push(() => {
    const n = info?.colors ?? 0;
    many.hidden = n < 5;
    if (many.hidden) return;
    many.replaceChildren(h('p', {}, `この絵は、土台を含めて${n}色使います。多色プリンターは、一度に4色か5色までの機種が多くあります。お使いの機種で足りないときは、色を減らしてください。`),
      h('div', { class: 'btns' }, ...[5, 4].filter((m) => m < n).map((m) => h('button', { type: 'button', onclick: () => { void limitColors(m); } }, `${m}色に減らす`))));
  });
  const zipNote = hint('');
  syncs.push(() => {
    const n = info?.plates ?? 1, tray = S().tray;
    zipNote.textContent = n > 1 || tray
      ? `ZIPという1つにまとめたファイルで届きます。開くと、${n > 1 ? `ピースのSTLが印刷台ごとに${n}個` : 'ピースのSTL'}${tray ? '、トレイのSTLが1個' : ''}入っています。色つきの3MFも、同じ分け方で届きます。`
      : 'STLファイルが1つ届きます。';
  });
  const el = h('div', {},
    section('プリンター', h('div', { class: 'field' }, h('label', { for: 'bed' }, '機種（印刷台の大きさ）'), bed), size,
      choice(syncs, '立体の見せ方', v.getMode, (m) => { v.mode(m); store.emit(); }, [{ v: 'puzzle', t: '組み立てた形' }, { v: 'plates', t: '印刷台に並べた形' }])),
    section('印刷前の確認', result, facts),
    section('保存する', h('div', { class: 'field' }, h('label', { for: 'name' }, 'ファイルの名前'), name),
      save('stl-plates', '印刷用のSTL', '印刷台に並べた形。どのプリンターでも使えます', true), zipNote, many,
      save('3mf-prusa', '色つきの3MF（PrusaSlicer用）', '多色プリンター向け。ピースごとに色の割り当てが入っています'),
      save('3mf-bambu', '色つきの3MF（Bambu Studio・OrcaSlicer用）', '多色プリンター向け。うまく開けないときは「色別のSTL」を使ってください'),
      save('stl-fit', 'はめ合いテスト', 'すき間のちがう小さな組。先に印刷すると失敗を防げます'),
      h('details', {}, h('summary', {}, 'ほかの保存方法'),
        save('stl-colors', '色別のSTL', '色ごとに分けたSTL。読み込むと同じ位置に重なります'),
        save('stl-pieces', 'ピース別のSTL', '1ピースずつ。印刷に失敗した分の作り直しに'),
        save('stl-assembled', '組み立てた形のSTL', '確認用'), trayBtn,
        h('button', { type: 'button', class: 'save', onclick: saveProject }, icon('file'), h('span', {}, h('strong', {}, '作業ファイル'), h('small', {}, 'あとで続きから編集できます'))))),
    swap);
  return { el, sync: () => syncs.forEach((f) => f()) };
};

export const saveProject = () => {
  if (!store.doc) return;
  const n = `${store.doc.name.replace(/[\\/:*?"<>|]/g, '_')}.jigsaw.json`;
  download(n, projectText(store.doc), 'application/json');
  toast(`「${n}」を保存しました。`);
};

// ---------- 絵の道具 ----------
const TOOLS: [Tool, string, string][] = [
  ['select', '選ぶ', 'V'], ['fill', '塗る', 'F'], ['brush', '筆', 'B'], ['erase', '消す', 'E'], ['rect', '四角', 'R'], ['ellipse', 'まる', 'O'], ['text', '文字', 'T'],
];
export const toolKeys = new Map(TOOLS.map(([t, , k]) => [k.toLowerCase(), t]));

export const toolbar = (): Panel => {
  const btns = TOOLS.map(([t, name, key]) => h('button', { type: 'button', title: `${name}（${key}）`, onclick: () => store.setUi({ tool: t }) }, icon(t, 22), h('span', {}, name)));
  const el = h('div', { class: 'tools', role: 'toolbar', 'aria-label': '絵の道具' }, ...btns);
  return { el, sync: () => { el.hidden = store.ui.step !== 2 || store.ui.view === '3d'; btns.forEach((b, i) => b.setAttribute('aria-pressed', String(TOOLS[i][0] === store.ui.tool))); } };
};

export const toolOptions = (): Panel => {
  const el = h('div', { class: 'options' });
  let sig = '';
  let syncs: Sync[] = [];
  const range = (label: string, key: 'brush' | 'textSize', min: number, max: number) => {
    const out = h('output'), r = h('input', { type: 'range', min, max, step: 0.5 });
    r.addEventListener('input', () => store.setUi({ [key]: +r.value }));
    syncs.push(() => { r.value = String(store.ui[key]); out.textContent = `${store.ui[key]}mm`; });
    return h('label', {}, label, r, out);
  };
  const chip = () => {
    const i = h('i', { class: 'chip' });
    syncs.push(() => { i.style.background = store.doc?.colors.find((c) => c.id === store.ui.color)?.hex ?? '#888'; });
    return h('span', { class: 'with-chip' }, i);
  };
  const build = () => {
    syncs = [];
    const t = store.ui.tool, kids: (Node | string)[] = [];
    if (t === 'fill') {
      kids.push(chip(), h('span', { class: 'tip' }, '塗りたいところを押す'), choice(syncs, '塗る範囲', () => store.ui.fillScope, (v) => store.setUi({ fillScope: v }), [
        { v: 'part', t: 'ひと続き' }, { v: 'shape', t: '図形全体' }, { v: 'color', t: '同じ色全部' }], 'inline'));
    }
    if (t === 'brush') kids.push(chip(), range('太さ', 'brush', 0.5, 40));
    if (t === 'erase') kids.push(range('太さ', 'brush', 0.5, 40), '消したところは土台になります');
    if (t === 'rect' || t === 'ellipse') kids.push(chip(), 'ドラッグして描く');
    if (t === 'text') {
      const tx = h('input', { type: 'text', maxlength: 40, 'aria-label': '入れる文字', value: store.ui.text });
      tx.addEventListener('input', () => { store.ui.text = tx.value; });
      const f = h('select', { 'aria-label': '書体' }, ...FONTS.map((q) => h('option', { value: q.id }, q.name)));
      f.value = store.ui.font;
      f.addEventListener('change', () => { store.ui.font = f.value; });
      const b = h('input', { type: 'checkbox' });
      b.checked = store.ui.bold;
      b.addEventListener('change', () => { store.ui.bold = b.checked; });
      kids.push(chip(), tx, f, h('label', {}, b, '太字'), range('大きさ', 'textSize', 4, 80), '置きたいところを押す');
    }
    if (t === 'select') {
      if (!store.ui.selection.length) kids.push('動かしたい図形を押す');
      else {
        const act = (n: string, label: string, run: () => void) => h('button', { type: 'button', title: label, onclick: run }, icon(n, 18), label);
        kids.push(act('trash', '削除', removeSelected), act('up', '手前へ', () => order(1)), act('down', '奥へ', () => order(-1)), act('copy', '複製', duplicate));
        const one = selectedText();
        if (one) {
          const tx = h('input', { type: 'text', maxlength: 40, 'aria-label': '文字を打ち直す', value: one.value });
          const f = h('select', { 'aria-label': '書体' }, ...FONTS.map((q) => h('option', { value: q.id }, q.name)));
          f.value = one.font;
          const b = h('input', { type: 'checkbox' });
          b.checked = one.bold;
          const id = store.ui.selection[0], put = () => { retype(id, { value: tx.value, font: f.value, bold: b.checked }).catch(report); };
          tx.addEventListener('input', put);
          f.addEventListener('change', put);
          b.addEventListener('change', put);
          syncs.push(() => {
            const t = selectedText();
            if (!t) return;
            if (document.activeElement !== tx) tx.value = t.value;
            f.value = t.font;
            b.checked = t.bold;
          });
          kids.push(tx, f, h('label', {}, b, '太字'));
        }
      }
    }
    el.classList.toggle('rows', t === 'select' && !!store.ui.selection.length);
    el.replaceChildren(...kids);
  };
  return {
    el, sync: () => {
      el.hidden = store.ui.step !== 2 || store.ui.view === '3d';
      const k = store.ui.tool + (store.ui.tool === 'select' ? (selectedText() ? store.ui.selection[0] : !!store.ui.selection.length) : '');
      if (k !== sig) { sig = k; build(); }
      syncs.forEach((f) => f());
    },
  };
};

const selectedText = () => (store.ui.selection.length === 1 ? store.doc?.shapes.find((q) => q.id === store.ui.selection[0])?.text : undefined);

const order = (dir: 1 | -1) => {
  const d = store.doc!, sel = new Set(store.ui.selection);
  const a = d.shapes.filter((q) => sel.has(q.id)), b = d.shapes.filter((q) => !sel.has(q.id));
  store.commit({ ...d, shapes: dir > 0 ? [...b, ...a] : [...a, ...b] });
};
export const duplicate = () => {
  const d = store.doc!, sel = new Set(store.ui.selection);
  let id = nextId(d.shapes);
  const add = d.shapes.filter((q) => sel.has(q.id)).map((q) => ({ ...shiftShape(q, [1, 0, 0, 1, 25, 25]), id: id++ }));
  if (!add.length) return;
  store.commit({ ...d, shapes: [...d.shapes, ...add] });
  store.setUi({ selection: add.map((q) => q.id) });
};
export const removeSelected = () => {
  const d = store.doc, sel = new Set(store.ui.selection);
  if (d && sel.size) store.commit({ ...d, shapes: d.shapes.filter((q) => !sel.has(q.id)) });
};

export const panels = (v: SaveView): Record<Step, Panel> => ({ 1: stepArt(), 2: stepColor(), 3: stepCut(), 4: stepSave(v) });
