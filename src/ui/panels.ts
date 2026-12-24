import { autoHeights, BASE, colorDist, respace, type HeightOrder } from '../core/color.ts';
import type { BoardShape, Check, Doc, Doubt, ExportKind, Inspection } from '../core/types.ts';
import { ImportError, FONTS } from '../svg/import.ts';
import { download, h, icon, s, toast } from './dom.ts';
import { recolor, retype, shiftShape } from './edit.ts';
import { Cancelled, engine, Stale } from './engine.ts';
import { goBack, LIMITS, openBlank, openSvg, projectText, wide } from './files.ts';
import { pathOf } from './stage2d.ts';
import { nextId, store, type Step, type Tool } from './store.ts';

type Sync = () => void;
/** el は中身、foot は設定欄の下にいつも見えている部分 */
interface Panel { el: HTMLElement; foot: HTMLElement; sync: Sync }

const S = () => store.doc!.settings;

export const report = (e: unknown) => {
  if (e instanceof Stale) return;
  if (e instanceof Cancelled) { toast('中止しました。'); return; }
  console.error(e);
  toast(e instanceof ImportError ? e.message : 'うまく処理できませんでした。1つ前に戻すか、設定を変えてもう一度試してください。', undefined, 0);
};

const section = (title: string, ...kids: (Node | string | null)[]) => h('section', {}, h('h3', {}, title), ...kids);
const body = (...kids: Node[]) => h('div', { class: 'body' }, ...kids);
const foot = (...kids: Node[]) => h('div', { class: 'foot' }, ...kids);
/** 使う人が限られる設定は、中身を言葉で書いた見出しの下にたたんでおく */
/** 開いたときは、中身が見える所まで送る。欄より長いときは、見出しを上にそろえる */
const reveal = (e: Event) => {
  const el = e.currentTarget as HTMLDetailsElement, room = el.closest('.body')?.clientHeight ?? innerHeight;
  if (el.open) el.scrollIntoView({ block: el.offsetHeight > room ? 'start' : 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
};
const fold = (title: string, sub: string, ...kids: (Node | null)[]) => h('details', { ontoggle: reveal }, h('summary', {}, h('span', {}, h('strong', {}, title), sub ? h('small', {}, sub) : null)), h('div', { class: 'fold' }, ...kids));
const group = (title: string, ...kids: (Node | null)[]) => h('div', { class: 'group' }, h('h4', {}, title), ...kids);
const hint = (t: string) => h('p', { class: 'hint' }, t);

/** つまみと数値入力の組 */
const slider = (syncs: Sync[], o: {
  label: string; name?: string; key: keyof typeof LIMITS; step: number; unit?: string; min?: number; max?: number; help?: string;
  get?: (v: number) => number; put?: (v: number) => number; set?: (v: number) => void; digits?: number;
}) => {
  const [lo, hi] = LIMITS[o.key], get = o.get ?? ((v: number) => v), put = o.put ?? ((v: number) => v);
  const min = o.min ?? get(lo), max = o.max ?? get(hi);
  const id = `f-${o.key}`;
  const range = h('input', { type: 'range', id, min, max, step: o.step });
  const num = h('input', { type: 'number', min: get(lo), max: get(hi), step: o.step, 'aria-label': `${o.name ?? o.label}（数値で入力）` });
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
    h('label', { for: id }, o.name ? `${o.label}（${o.name}）` : o.label), h('div', { class: 'row' }, range, h('span', { class: 'num' }, num, o.unit ?? 'mm')), o.help ? hint(o.help) : null);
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
  store.setUi({ step, drawing: false, view: step === 4 ? '3d' : step !== 1 && w ? 'both' : '2d' });
};
export const go = goto;
const next = (step: Step, label: string) => h('button', { type: 'button', class: 'primary next', onclick: () => goto(step) }, label);

/** 画像から取り込んだ絵で、元の絵と見くらべてほしいこと */
const DOUBTS: Record<Doubt, [string, string]> = {
  differs: ['元の絵と違って見えるところがあります', '線の途切れ、色の変化、余計な色、消えた線がないか、元の絵と見くらべてください。もっと大きい画像かSVGを使うと、直ることがあります。'],
  thin: ['とても細い線があります', '線の途切れや色の変化がないか、元の絵と見くらべてください。もっと大きい画像かSVGを使うと、直ることがあります。'],
  small: ['小さめの画像から作った絵です', '細い線や文字が崩れていないか、元の絵と見くらべてください。1000ドット以上の画像かSVGを使うと、きれいになります。'],
  rough: ['細かい部分を省いて置き換えた絵です', '消えて困る部分がないか、元の絵と見くらべてください。'],
  swap: ['元の絵と違うところがあります', '描画ソフトで文字や線を「アウトライン化」してから書き出すと、直ることがあります。'],
};

/** 元の絵と、取り込んだ絵を並べる。絵の上を指すと、両方の同じ所を大きくする */
export const compare = () => {
  const d = store.doc!;
  const art = s('svg', { viewBox: `0 0 ${d.artW} ${d.artH}`, role: 'img', 'aria-label': '取り込んだ絵' },
    ...d.shapes.map((q) => s('path', { d: pathOf(q.rings), 'fill-rule': q.rule, fill: d.colors.find((c) => c.id === q.color)?.hex ?? '#fff' })));
  const pics = [h('img', { src: d.source, alt: '元の絵', draggable: 'false' }), art], frames = pics.map((p) => h('div', { class: 'pic', style: `aspect-ratio:${d.artW}/${d.artH}` }, p));
  const zoom = (e: PointerEvent) => {
    const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
    for (const p of pics) { p.style.transformOrigin = `${((e.clientX - b.left) / b.width) * 100}% ${((e.clientY - b.top) / b.height) * 100}%`; p.style.transform = 'scale(3)'; }
  };
  const back = () => { for (const p of pics) p.style.transform = ''; };
  for (const f of frames) { f.addEventListener('pointermove', zoom); f.addEventListener('pointerdown', zoom); f.addEventListener('pointerleave', back); }
  const box = h('dialog', { class: 'compare', 'aria-label': '元の絵と見くらべる', onclose: () => box.remove() },
    h('p', {}, matchMedia('(pointer: coarse)').matches ? '絵を押したまま動かすと、両方の同じ所が大きくなります。' : '絵の上を指すと、両方の同じ所が大きくなります。'),
    h('div', { class: 'pair', style: `--r:${d.artW / d.artH}` }, h('figure', {}, h('figcaption', {}, '元の絵'), frames[0]), h('figure', {}, h('figcaption', {}, '取り込んだ絵'), frames[1])),
    h('div', { class: 'btns' }, d.doubt ? h('button', { type: 'button', class: 'primary', onclick: () => { box.close(); settled(); } }, '見くらべて確かめた') : null,
      h('button', { type: 'button', onclick: () => box.close() }, '閉じる')));
  document.body.append(box);
  box.showModal();
};
/** 見くらべが済んだので、「確認と保存」の知らせを消す */
const settled = () => { const { doubt: _, told: _t, ...rest } = store.doc!; store.commit(rest); };

// ---------- 1. 絵を選ぶ ----------
const SAMPLES = [['fuji', '富士山と桜'], ['cat', 'ねこ'], ['rocket', 'ロケット'], ['fish', 'さかな']];

export const pickFile = () => document.getElementById('file')!.click();

const stepArt = (): Panel => {
  const bottom = foot(next(2, '次へ：色と高さ'));
  const el = body(
    section('絵を選ぶ',
      h('button', { type: 'button', class: 'drop', onclick: pickFile }, icon('file', 30), h('strong', {}, '絵のファイルを選ぶ'), h('span', {}, 'ここにドロップしても開けます')),
      hint('SVG、PNG、JPEGが使えます。画像は、12色までのはっきりしたイラストやロゴが向いています。写真や細かい絵は向きません。'),
      hint('ファイルは外へ送りません。'),
      fold('くわしく', '',
        hint('いちばんきれいに仕上がるのはSVGです。Illustrator、Inkscape、Canva、Figmaなどから書き出せます。'),
        hint('PNGとJPEGは、12色までの絵に置き換えて開きます。長いほうが1000ドット以上、線の太さが絵の幅の400分の1以上（15cmのパズルで0.4mm）あると、きれいに仕上がります。'))),
    section('見本で試す', h('div', { class: 'samples' }, ...SAMPLES.map(([id, name]) => h('button', {
      type: 'button', onclick: async () => {
        try { await openSvg(await (await fetch(`samples/${id}.svg`)).text(), name); } catch (e) { report(e); }
      },
    }, h('img', { src: `samples/${id}.svg`, alt: '', width: 120, height: 90 }), h('span', {}, name))))),
    h('div', { class: 'btns wide' },
      h('button', { type: 'button', onclick: openBlank }, icon('brush'), '白い板に描く'),
      h('button', { type: 'button', onclick: pickFile, title: '保存しておいた「〜.jigsaw.json」を選びます' }, icon('folder'), '続きから始める')),
    // 押したときだけ、新しいタブで開く。ロゴは公式の素材のまま使う（決まりは docs/design.md）
    h('a', { class: 'ofuse', href: 'https://ofuse.me/yukimichi', target: '_blank', rel: 'noopener noreferrer' }, h('span', {}, '作者へファンレターを送る'), h('img', { src: 'ofuse-logo.svg', alt: 'OFUSE（新しいタブで開きます）', width: 98, height: 16 })));
  return { el, foot: bottom, sync: () => { bottom.hidden = !store.doc; } };
};

// ---------- 2. 色と高さ ----------
const stepColor = (): Panel => {
  const syncs: Sync[] = [];
  const notes = h('div', { class: 'notes', role: 'status' });
  let shownNotes: string[] | null = null;
  syncs.push(() => {
    const { notes: list, prev } = store.ui;
    notes.hidden = !list.length;
    if (list === shownNotes) return;
    shownNotes = list;
    notes.replaceChildren(...list.map((n) => h('p', {}, n)), h('div', { class: 'btns' },
      store.doc?.source ? h('button', { type: 'button', class: 'plain', onclick: compare }, '元の絵と見くらべる') : null,
      prev ? h('button', { type: 'button', class: 'plain', onclick: () => goBack(prev) }, '前の作業に戻す') : null,
      h('button', { type: 'button', class: 'plain', onclick: () => store.setUi({ notes: [], prev: null }) }, '閉じる')));
  });
  const list = h('div', { class: 'colors' });
  let sig = '', lastOn: number | null = -1;
  const rows: Sync[] = [];
  /** 色ひとつ分の行。選んだ行だけ、数字の入力と、色の変更などを言葉つきのボタンで出す。id が null の行は土台 */
  const makeRow = (id: number | null) => {
    const cur = () => {
      const d = store.doc!;
      return id === null ? { hex: d.settings.baseHex, height: d.settings.base } : d.colors.find((q) => q.id === id);
    };
    const [lo, hi] = id === null ? LIMITS.base : [-5, 20], what = id === null ? '土台の厚み' : '高さ';
    const edit = (p: { hex?: string; height?: number }, tag: string) => {
      const x = store.doc!;
      if (id !== null) store.commit({ ...x, colors: x.colors.map((q) => (q.id === id ? { ...q, ...p } : q)) }, tag);
      else store.settings({ ...(p.hex ? { baseHex: p.hex } : {}), ...(p.height !== undefined ? { base: p.height } : {}) });
    };
    const range = h('input', { type: 'range', min: id === null ? lo : -1, max: id === null ? 6 : 5, 'aria-label': what });
    range.addEventListener('input', () => edit({ height: +range.value }, `h${id}`));
    const num = h('input', { type: 'number', min: lo, max: hi, 'aria-label': `${what}（数値で入力）` });
    num.addEventListener('change', () => {
      if (num.value !== '' && Number.isFinite(+num.value)) edit({ height: Math.min(hi, Math.max(lo, +num.value)) }, '');
      num.value = String(cur()?.height ?? 0);
    });
    const text = h('span', { class: 'mm' }), numBox = h('span', { class: 'num' }, num, 'mm');
    const choose = () => {
      const u = store.ui;
      // 図形を選んでいるときは、その図形の色を変える
      if (store.tool === 'select' && u.selection.length) recolor(u.selection, id);
      store.setUi({ color: id, tool: u.drawing && !u.selection.length && ['select', 'erase'].includes(u.tool) ? 'fill' : u.tool });
    };
    const dot = h('button', { type: 'button', class: 'swatch', onclick: choose });
    text.addEventListener('click', () => { store.setUi({ color: id }); setTimeout(() => num.focus()); });
    const sw = h('input', { type: 'color', 'aria-label': id === null ? '土台の色を変える' : 'この色を別の色に変える' });
    sw.addEventListener('input', () => edit({ hex: sw.value }, `hex${id}`));
    const merge = id === null ? null : h('button', { type: 'button', title: 'この色をなくして、いちばん近い色にまとめます', onclick: () => mergeInto(id) }, icon('merge', 18), '近い色にまとめる');
    const more = h('div', { class: 'more' }, h('label', { class: 'edit' }, icon('pencil', 18), '色を変える', sw), merge);
    const row = h('div', { class: `color-row${id === null ? ' base' : ''}` }, dot, id === null ? h('span', { class: 'name' }, '土台') : null, range, text, numBox, more);
    rows.push(() => {
      const q = cur(), x = store.doc!, on = store.ui.color === id;
      if (!q) return;
      sw.value = q.hex;
      range.step = num.step = String(id === null ? 0.2 : x.settings.layer);
      range.value = String(q.height);
      if (document.activeElement !== num) num.value = String(+q.height.toFixed(2));
      text.textContent = `${+q.height.toFixed(2)} mm`;
      text.hidden = on;
      numBox.hidden = more.hidden = !on;
      row.classList.toggle('on', on);
      dot.setAttribute('aria-pressed', String(on));
      dot.style.background = q.hex;
      const name = id === null ? '土台' : `色${x.colors.findIndex((c) => c.id === id) + 1}（${q.hex}）`;
      const act = store.tool === 'select' && store.ui.selection.length ? '選んだ図形をこの色にする' : store.ui.drawing ? 'この色で塗る' : 'この色を選ぶ';
      dot.title = act;
      dot.setAttribute('aria-label', `${name}：${act}`);
      if (merge) merge.disabled = x.colors.length < 2;
      // 絵を押して選んだ色が、一覧の外にあるときは見える所まで動かす
      if (on && lastOn !== id) { lastOn = id; requestAnimationFrame(() => row.scrollIntoView({ block: 'nearest' })); }
    });
    return row;
  };
  syncs.push(() => {
    const k = store.doc!.colors.map((c) => c.id).join();
    if (k !== sig) { sig = k; lastOn = store.ui.color; rows.length = 0; list.replaceChildren(...store.doc!.colors.map((c) => makeRow(c.id)), makeRow(null)); }
    rows.forEach((f) => f());
  });
  const profile = h('div', { class: 'profile', role: 'img', 'aria-label': '横から見た高さの比較' });
  syncs.push(() => drawProfile(profile, store.doc!));
  const order = h('select', { id: 'order' }, h('option', { value: '' }, '並べ方を選ぶ'),
    ...([['front', '手前の絵ほど高く'], ['dark', '濃い色ほど高く'], ['light', '明るい色ほど高く'], ['flat', '全部同じ高さ']] as const).map(([v, t]) => h('option', { value: v }, t)));
  order.addEventListener('change', () => {
    const d = store.doc!;
    if (order.value) store.commit({ ...d, colors: autoHeights(d, order.value as HeightOrder, d.settings.layer) });
    order.value = '';
  });
  const el = body(notes,
    section('色ごとの高さ', profile, hint('絵か丸を押すと、その色を直せます。'), list),
    fold('まとめて変える', '高さの並べ方、色を足す、似た色をまとめる',
      h('div', { class: 'field' }, h('label', { for: 'order' }, '全部の高さを決め直す'), order),
      h('div', { class: 'btns' },
        h('button', { type: 'button', onclick: addColor }, icon('plus', 18), '色を足す'),
        h('button', { type: 'button', onclick: mergeClosest }, icon('merge', 18), '似た色をまとめる'))));
  return { el, foot: foot(next(3, '次へ：形と分け方')), sync: () => syncs.forEach((f) => f()) };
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
  // 頼んだ数と違うときだけ知らせる
  const count = h('p', { class: 'result', role: 'status' });
  syncs.push(() => {
    const n = store.layout?.pieces.length;
    count.hidden = !n || n === S().count;
    count.textContent = `できあがりは${n}ピースです`;
  });
  const width = slider(syncs, { label: '大きさ', key: 'width', name: '横', step: 1, max: 300, set: (v) => resize('width', v) });
  const height = slider(syncs, { label: '縦', key: 'height', step: 1, max: 300, set: (v) => resize('height', v) });
  syncs.push(() => { height.hidden = S().board === 'silhouette'; });
  const guide = check(syncs, '置く場所がわかるように、底に線を彫る', 'trayGuide');
  const wall = slider(syncs, { label: 'トレイのふちの幅', key: 'trayWall', step: 0.5 });
  const wave = hint('「なみ」は引っかかりがなく、横に引くと外れます。トレイに入れて使う形です。');
  syncs.push(() => { wave.hidden = S().tab !== 'wave'; });
  const tray = group('トレイ', guide, wall);
  syncs.push(() => { tray.hidden = !S().tray; });
  const el = body(
    section('分け方',
      choice(syncs, '分け方', () => S().layout, (v) => store.settings({ layout: v }), [
        { v: 'grid', t: '縦横にそろえる', pic: pic('M4 4h32v24H4zM15 4v24M25 4v24M4 12h32M4 20h32') },
        { v: 'random', t: 'ばらばら', pic: pic('M4 4h32v24H4zM14 4l3 9-13 5M17 13l10-2 3-7M27 11l3 9 6 1M30 20l-9 8M17 13l0 8-4 7') }]),
      slider(syncs, { label: 'ピースの数', key: 'count', step: 1, max: 150, unit: '個' }), count,
      h('button', { type: 'button', class: 'dice', onclick: () => store.commit({ ...store.doc!, settings: { ...S(), dodge: true, seed: 1 + Math.floor(Math.random() * 999999) } }) }, icon('dice'), 'ちがう分け方にする')),
    section('パズルの形と大きさ',
      choice<BoardShape>(syncs, 'パズルの形', () => S().board, (v) => store.settings({ board: v }), [
        { v: 'round', t: '角丸', pic: pic('M9 5h22a4 4 0 014 4v14a4 4 0 01-4 4H9a4 4 0 01-4-4V9a4 4 0 014-4z') },
        { v: 'rect', t: '四角', pic: pic('M5 5h30v22H5z') },
        { v: 'ellipse', t: 'まる', pic: pic('M20 4c9 0 15 5 15 12s-6 12-15 12S5 23 5 16 11 4 20 4z') },
        { v: 'hex', t: '六角', pic: pic('M12 4h16l8 12-8 12H12L4 16z') },
        { v: 'heart', t: 'ハート', pic: pic('M20 9c2-4 5-5 8-5 4 0 7 3 7 8 0 7-8 12-15 17C13 24 5 19 5 12c0-5 3-8 7-8 3 0 6 1 8 5z') },
        { v: 'silhouette', t: '絵の形', pic: pic('M8 26c-4-5-4-10 1-12l-1-9 7 5h8l7-5-1 9c5 3 5 8 1 12z') }], 'three'),
      width, height,
      check(syncs, 'はめて飾れるトレイも作る', 'tray')),
    fold('細かい設定', 'つなぎ目の形、すき間、余白、裏の番号、ノズルの太さ',
      group('ピース',
        choice(syncs, 'つなぎ目の形', () => S().tab, (v) => store.settings({ tab: v }), [
          { v: 'classic', t: 'まる', pic: pic('M2 22h12c3 0 0-3-1-6a7 7 0 1114 0c-1 3-4 6-1 6h12') },
          { v: 'angular', t: 'かくかく', pic: pic('M2 24h13L11 9h18l-4 15h13') },
          { v: 'wave', t: 'なみ', pic: pic('M2 16c6 0 7-9 12-9s7 18 12 18 6-9 12-9') }]), wave,
        slider(syncs, { label: 'ピースのすき間', key: 'gap', step: 0.05, max: 0.6, help: '大きいほどゆるくなります。目安は0.15〜0.3mmです。' }),
        slider(syncs, { label: '不ぞろいさ', key: 'jitter', step: 5, unit: '%', get: (v) => v * 100, put: (v) => v / 100, digits: 0 }),
        slider(syncs, { label: '出っぱりの大きさ', key: 'tabSize', step: 5, unit: '%', get: (v) => v * 100, put: (v) => v / 100, digits: 0 }),
        check(syncs, '組み立ての手がかりに、裏に番号を彫る', 'numbers')),
      group('絵の収め方',
        choice(syncs, '絵の収め方', () => S().fit, (v) => store.settings({ fit: v }), [{ v: 'contain', t: '絵を全部入れる' }, { v: 'cover', t: '板いっぱいに広げる' }]),
        slider(syncs, { label: '絵のまわりの余白', key: 'margin', step: 0.5, max: 25 }),
        check(syncs, '縦横の比を保つ', 'lockRatio')),
      tray,
      group('印刷',
        slider(syncs, { label: '1層の厚み', key: 'layer', step: 0.04, set: setLayer, help: 'スライサー（印刷用の変換ソフト）の「積層ピッチ」と同じ値にします。土台と色の高さも、この倍数にそろえます。' }),
        slider(syncs, { label: 'ノズルの太さ', key: 'nozzle', step: 0.1 }),
        slider(syncs, { label: '底のふちを引っ込める量', key: 'foot', step: 0.05, help: '1層目がつぶれて広がり、はまらなくなるのを防ぎます。' }),
        check(syncs, '細い線を印刷できる太さに太らせる', 'thicken'))));
  return { el, foot: foot(next(4, '次へ：確認と保存')), sync: () => syncs.forEach((f) => f()) };
};

// ---------- 4. 確認と保存 ----------
const BEDS: [string, number, number][] = [
  ['Bambu Lab A1 / P1 / X1', 256, 256], ['Bambu Lab A1 mini', 180, 180], ['Creality Ender-3', 220, 220], ['Prusa MK4', 250, 210], ['Prusa MINI', 180, 180],
];
export interface SaveView { mark: (pieces: number[]) => void }

const stepSave = (v: SaveView): Panel => {
  const syncs: Sync[] = [];
  const result = h('div', { class: 'checks' }), facts = h('dl', { class: 'facts' }), swap = h('div'), passed = fold('調べた内容', '');
  passed.hidden = true;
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
    const bad = i.checks.filter((c) => c.level !== 'ok'), doubt = d.doubt && DOUBTS[d.doubt], ok = i.checks.filter((c) => c.level === 'ok');
    const worst = bad.some((c) => c.level === 'bad') ? 'bad' : bad.length || doubt ? 'warn' : 'ok';
    result.replaceChildren(
      h('p', { class: `verdict ${worst}` }, { ok: 'このまま印刷できます', warn: '印刷できますが、気になる点があります', bad: '直したほうがよい点があります' }[worst]),
      ...bad.map(row),
      ...(doubt ? [h('div', { class: 'check-row warn' }, icon('warn'), h('div', {}, h('strong', {}, doubt[0]), ...(d.doubt === 'swap' && d.told?.length ? d.told : [doubt[1]]).map((t) => h('p', {}, t)),
        h('div', { class: 'btns' }, d.source ? h('button', { type: 'button', onclick: compare }, '元の絵と見くらべる') : h('button', { type: 'button', onclick: settled }, '見くらべて確かめた'))))] : []));
    // 調べた中身は、問題がないときだけ見られるようにする。直す点があるときは、そこに集中してもらう
    passed.hidden = !!bad.length || !!doubt;
    passed.lastElementChild!.replaceChildren(...ok.map(row));
    const total = i.grams + i.trayGrams, hours = (n: number) => (n < 1 ? `${Math.max(1, Math.round(n * 6)) * 10}分` : `${Math.round(n)}時間`);
    // 実際の速さは機種と設定で大きく変わるので、速い機種と標準的な機種の幅で示す
    const lo = hours(total / 22), hi = hours(total / 10);
    const f = (a: string, b: string) => [h('dt', {}, a), h('dd', {}, b)];
    facts.replaceChildren(...f('できあがり', `${i.pieceCount}ピース、${i.size[0].toFixed(0)}×${i.size[1].toFixed(0)}×${i.size[2].toFixed(1)}mm`),
      ...f('材料の目安', `約${Math.round(i.grams)}g${i.trayVolume ? `＋トレイ約${Math.round(i.trayGrams)}g` : ''}（中身15%）`),
      ...f('時間の目安', `${lo === hi ? `約${lo}` : `約${lo}〜${hi}`}（機種による）`), ...f('印刷の回数', `${i.plates + (i.trayVolume ? 1 : 0)}回${i.trayVolume ? '（トレイを含む）' : ''}`));
    swap.replaceChildren(i.swaps
      ? h('div', {}, hint('スライサーで次の層に「フィラメント交換（一時停止）」を入れると、この見た目のまま印刷できます。'),
        h('ol', { class: 'swaps' }, h('li', {}, chip(i.swaps.start), '最初にセットする色'),
          ...i.swaps.steps.map((q) => h('li', {}, chip(q.hex), h('strong', {}, `${q.layer}層目`), `高さ${q.z.toFixed(1)}mmを過ぎたら交換`))),
        thinSwap(i, d) ? h('div', { class: 'notes' }, h('p', {}, '1層だけの色があり、下の色が透けることがあります。'),
          h('button', { type: 'button', onclick: () => store.commit({ ...d, colors: respace(d.colors, d.settings.layer, d.settings.layer, 2) }) }, 'どの色も2層以上にする')) : null,
        hint(`1層の厚みを、1層目も含めて${d.settings.layer}mmにした場合の層の番号です。スライサーで高さも確かめてください。`))
      : hint('同じ高さに2色以上あるか、彫り込みがあるため、フィラメント交換だけでは色分けできません。色ごとに高さを変えると使えます。'));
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
    many.replaceChildren(h('p', {}, `土台を含めて${n}色使います。一度に使える色が足りないときは、減らせます。近い色にまとめるので、絵の色合いは変わります。`),
      h('div', { class: 'btns' }, ...[5, 4].filter((m) => m < n).map((m) => h('button', { type: 'button', onclick: () => { void limitColors(m); } }, `${m}色に減らす`))));
  });
  const main = save('stl-plates', '印刷用のSTL', '', true);
  syncs.push(() => { main.querySelector('small')!.textContent = (info?.plates ?? 1) > 1 || S().tray ? 'ZIPで届きます。開いて使ってください' : 'どのプリンターでも使えます'; });
  const el = body(
    section('印刷前の確認', result, facts, passed),
    section('プリンター', h('div', { class: 'field' }, h('label', { for: 'bed' }, '機種（印刷台の大きさ）'), bed), size),
    fold('多色プリンターで印刷する', '色つきの3MF、色別のSTL', many,
      save('3mf-prusa', '色つきの3MF（PrusaSlicer用）', 'ピースごとに色の割り当てが入っています'),
      save('3mf-bambu', '色つきの3MF（Bambu Studio・OrcaSlicer用）', 'うまく開けないときは「色別のSTL」を使ってください'),
      save('stl-colors', '色別のSTL', '読み込むと同じ位置に重なります')),
    fold('1色のプリンターで色分けする', 'フィラメントを交換する高さ', swap),
    fold('ほかの保存方法', 'ファイルの名前、はめ合いテスト、ピース別', h('div', { class: 'field' }, h('label', { for: 'name' }, 'ファイルの名前'), name),
      save('stl-fit', 'はめ合いテスト', 'すき間のちがう小さな組。先に印刷すると失敗を防げます'),
      save('stl-pieces', 'ピース別のSTL', '印刷に失敗した分の作り直しに'),
      trayBtn,
      save('stl-assembled', '組み立てた形のSTL', '確認用'),
      h('button', { type: 'button', class: 'save', onclick: saveProject }, icon('file'), h('span', {}, h('strong', {}, '作業ファイル'), h('small', {}, 'あとで続きから編集できます')))));
  return { el, foot: foot(main), sync: () => syncs.forEach((f) => f()) };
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

/** 絵の道具を出す。立体だけを見ているときは、平面も出す */
export const startDrawing = () => store.setUi({ drawing: true, view: store.ui.view === '3d' ? (wide() ? 'both' : '2d') : store.ui.view });

export const toolbar = (): Omit<Panel, 'foot'> => {
  const btns = TOOLS.map(([t, name, key]) => h('button', { type: 'button', title: `${name}（${key}）`, onclick: () => store.setUi({ tool: t }) }, icon(t, 22), h('span', {}, name)));
  const el = h('div', { class: 'tools', role: 'toolbar', 'aria-label': '絵の道具' }, ...btns,
    h('button', { type: 'button', class: 'done', title: '絵の道具をしまう（Esc）', onclick: () => store.setUi({ drawing: false, selection: [] }) }, icon('ok', 22), h('span', {}, '終わる')));
  return { el, sync: () => { el.hidden = store.ui.step !== 2 || !store.ui.drawing || store.ui.view === '3d'; btns.forEach((b, i) => b.setAttribute('aria-pressed', String(TOOLS[i][0] === store.ui.tool))); } };
};

export const toolOptions = (): Omit<Panel, 'foot'> => {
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
    syncs.push(() => { i.style.background = store.doc?.colors.find((c) => c.id === store.ui.color)?.hex ?? store.doc?.settings.baseHex ?? ''; });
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
      el.hidden = store.ui.step !== 2 || !store.ui.drawing || store.ui.view === '3d';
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
