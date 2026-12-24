import { autoHeights } from '../core/color.ts';
import { cutKey, digest } from '../core/cut.ts';
import { bounds } from '../core/geom.ts';
import { DEFAULTS, type Color, type Doc, type SavedCut, type Settings, type Shape } from '../core/types.ts';
import { importSvg, ImportError, type Imported } from '../svg/import.ts';
import { importPhoto } from '../svg/photo.ts';
import { hush, toast } from './dom.ts';
import { engine } from './engine.ts';
import { store } from './store.ts';

const MAX_COLORS = 12;

/** 線どうしの交わりが多すぎる絵は、計算の途中で画面ごと落ちるおそれがある。先に見積もって断る */
const tooHeavy = (r: Imported): boolean => {
  const segs: number[][] = [];
  let count = 0;
  for (const s of r.shapes) for (const q of s.rings) count += q.length / 2;
  if (count > 1.5e6) return true;
  // 線に太さを付けた図形は細かい四角の集まりなので、輪郭が長いものだけを調べる
  for (const s of r.shapes) for (const q of s.rings) if (q.length > 40) {
    for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) segs.push([q[j], q[j + 1], q[i], q[i + 1]]);
  }
  const n = segs.length, tries = 200000;
  if (n < 500) return false;
  const side = (a: number[], x: number, y: number) => (a[2] - a[0]) * (y - a[1]) - (a[3] - a[1]) * (x - a[0]);
  let hit = 0;
  for (let k = 0; k < tries; k++) {
    const a = segs[(Math.random() * n) | 0], b = segs[(Math.random() * n) | 0];
    if (side(a, b[0], b[1]) * side(a, b[2], b[3]) < 0 && side(b, a[0], a[1]) * side(b, a[2], a[3]) < 0) hit++;
  }
  return hit > 20 && ((hit / tries) * n * n) / 2 > 250000;
};
const HEAVY = () => new ImportError('この絵は線が細かすぎて、最後まで計算できません。描画ソフトでPNG画像として書き出し、その画像を選んでください。画像からなら開けます。');

/** 元の画像を、見くらべに足りる大きさに縮めて残す。作業ファイルにも入るので、大きくしすぎない */
const keepsake = async (f: File): Promise<string | undefined> => {
  const bmp = await createImageBitmap(f), k = Math.min(1, 1200 / Math.max(bmp.width, bmp.height));
  const c = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(bmp.width * k)), height: Math.max(1, Math.round(bmp.height * k)) }), g = c.getContext('2d');
  if (!g) return undefined;
  g.imageSmoothingQuality = 'high';
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return c.toDataURL('image/jpeg', 0.88);
};
const SOURCE = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/;

export const openSvg = async (text: string, name: string) => { const r = await importSvg(text); await openArt(r, name, r.picture); };

const openArt = async (r: Imported, name: string, source?: string) => {
  if (tooHeavy(r)) throw HEAVY();
  const ids = new Map<string, number>();
  const [x0, y0, x1, y1] = r.frame;
  const raw: Shape[] = r.shapes.map((s, i) => {
    if (!ids.has(s.hex)) ids.set(s.hex, ids.size + 1);
    return { id: i + 1, rings: s.rings, rule: s.rule, color: ids.get(s.hex)!, ...(s.clips ? { clips: s.clips } : {}) };
  });
  const clean = await engine.normalize(raw, r.frame).catch((e: Error) => { throw e.message === 'TOO_HEAVY' ? HEAVY() : e; });
  if (!clean.length) throw new ImportError('取り込める図形がありませんでした。別のSVGを選んでください。');
  // 扱いやすいよう、長いほうの辺を1000にそろえる
  const k = 1000 / Math.max(x1 - x0, y1 - y0);
  let shapes: Shape[] = clean.map((s) => ({ ...s, rings: s.rings.map((q) => q.map((v, i) => +((v - (i % 2 ? y0 : x0)) * k).toFixed(3))) }));
  const used = new Set(shapes.map((s) => s.color));
  let colors: Color[] = [...ids].filter(([, id]) => used.has(id)).map(([hex, id]) => ({ id, hex, height: 0.6 }));
  const notes = [...r.notes];
  if (colors.length > MAX_COLORS) {
    const before = colors.length;
    const map = await engine.reduce({ shapes, colors }, MAX_COLORS);
    shapes = shapes.map((s) => ({ ...s, color: s.color === null ? null : map.get(s.color)! }));
    const left = new Set(map.values());
    colors = colors.filter((c) => left.has(c.id));
    notes.unshift(`${before}色あったので、似た色をまとめて${colors.length}色にしました。`);
  }
  notes.forEach((n, i) => { notes[i] = n.replace('{色数}', String(colors.length)); });
  const base = fresh();
  colors = autoHeights({ shapes, colors }, 'front', base.layer);
  const prev = store.doc;
  hush();
  store.open(sized({ name, artW: (x1 - x0) * k, artH: (y1 - y0) * k, shapes, colors, settings: { ...base, seed: 1 + Math.floor(Math.random() * 9999) }, ...(r.doubt ? { doubt: r.doubt } : {}), ...(r.told?.length ? { told: r.told } : {}), ...(source ? { source } : {}) }));
  store.setUi({ step: 2, view: wide() ? 'both' : '2d', tool: 'fill', notes, prev });
  if (!notes.length) announce(name, prev);
};

/** プリンターに関する設定は、次に新しい絵を開いたときも引き継ぐ */
const KEEP = ['bedW', 'bedD', 'layer', 'nozzle', 'gap', 'foot'] as const;
export const rememberPrinter = (st: Settings) => {
  try { localStorage.setItem('jigsaw-3d-printer', JSON.stringify(Object.fromEntries(KEEP.map((k) => [k, st[k]])))); } catch { /* 保存できない設定のとき */ }
};
const fresh = (): Settings => {
  const st = { ...DEFAULTS };
  try {
    const p = JSON.parse(localStorage.getItem('jigsaw-3d-printer') ?? '{}') as Record<string, unknown>;
    for (const k of KEEP) {
      const v = p[k], [lo, hi] = LIMITS[k];
      if (typeof v === 'number' && v >= lo && v <= hi) st[k] = v;
    }
  } catch { /* 壊れていれば初期値を使う */ }
  return st;
};

/** 別の絵を開いたとき、前の作業に戻れることを知らせる */
const announce = (name: string, prev: Doc | null) => {
  if (prev) toast(`「${name}」を開きました。前の作業には戻せます。`, { label: '前の作業に戻す', run: () => goBack(prev) }, 12000);
};
export const goBack = (prev: Doc) => {
  while (store.canUndo && store.doc !== prev) store.undo();
  store.setUi({ notes: [], prev: null });
};

export const wide = () => matchMedia('(min-width: 1180px)').matches;

/** 絵の縦横比に合わせて、長いほうを150mmにする */
const sized = (d: Doc): Doc => {
  const m = d.settings.margin * 2, L = 150 - m, k = L / Math.max(d.artW, d.artH);
  return { ...d, settings: { ...d.settings, ...((w, h) => ({ width: w, height: h, ratio: w / h }))(Math.round(d.artW * k + m), Math.round(d.artH * k + m)) } };
};

export const openBlank = () => {
  const colors: Color[] = [
    { id: 1, hex: '#2f6fb5', height: 0.6 }, { id: 2, hex: '#f2b632', height: 1.2 }, { id: 3, hex: '#d8453a', height: 1.8 }, { id: 4, hex: '#2a2a30', height: 2.4 },
  ];
  const prev = store.doc;
  hush();
  store.open(sized({ name: 'パズル', artW: 1000, artH: 750, shapes: [], colors, settings: fresh() }));
  store.setUi({ step: 2, view: wide() ? 'both' : '2d', tool: 'brush', drawing: true, color: 1 });
  announce('白い板', prev);
};

const KIND = 'jigsaw-3d';
export const projectText = (d: Doc) => JSON.stringify({ kind: KIND, version: 1, doc: d });

/** 作業ファイルを読む。壊れた値や想定外の値は受け付けない */
export const parseProject = (text: string): Doc => {
  const fail = () => new ImportError('このツールの作業ファイルとして読めませんでした。保存したファイルを選んでください。');
  let j: { kind?: string; doc?: Doc };
  try { j = JSON.parse(text); } catch { throw fail(); }
  const d = j?.doc;
  if (j?.kind !== KIND || !d || !Array.isArray(d.shapes) || !Array.isArray(d.colors) || d.shapes.length > 20000 || d.colors.length > 200) throw fail();
  const num = (v: unknown, a: number, b: number) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw fail();
    return Math.min(b, Math.max(a, v));
  };
  const hex = (v: unknown) => { if (typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v)) throw fail(); return v; };
  if (d.colors.some((c) => !c || typeof c !== 'object')) throw fail();
  const colors = d.colors.map((c) => ({ id: num(c.id, 1, 1e9), hex: hex(c.hex), height: num(c.height, -5, 20) }));
  const ids = new Set(colors.map((c) => c.id));
  const shapes = d.shapes.map((s): Shape => {
    if (!s || typeof s !== 'object' || !Array.isArray(s.rings) || !s.rings.every((r) => Array.isArray(r) && r.length % 2 === 0 && r.every((v) => Number.isFinite(v) && Math.abs(v) < 1e7))) throw fail();
    if (s.color !== null && !ids.has(s.color)) throw fail();
    const t = s.text;
    const text = t && typeof t.value === 'string' && typeof t.font === 'string' && Array.isArray(t.mat) && t.mat.length === 6 && t.mat.every(Number.isFinite)
      ? { value: t.value.slice(0, 200), font: t.font.slice(0, 20), bold: !!t.bold, mat: t.mat } : null;
    return { id: num(s.id, 1, 1e9), rings: s.rings, rule: s.rule === 'evenodd' ? 'evenodd' : 'nonzero', color: s.color, ...(text ? { text } : {}) };
  });
  // 分割線が絵の線をよける前に保存したファイルは、前と同じ分け方で開く
  const st = { ...DEFAULTS, dodge: false } as Record<string, unknown>;
  const lists: Partial<Record<keyof Settings, string[]>> = {
    board: ['rect', 'round', 'ellipse', 'hex', 'heart', 'silhouette'], layout: ['grid', 'random'], tab: ['classic', 'angular', 'wave'], fit: ['contain', 'cover'],
  };
  const range: Partial<Record<keyof Settings, [number, number]>> = LIMITS;
  for (const [k, def] of Object.entries(DEFAULTS)) {
    const v = (d.settings as unknown as Record<string, unknown> | undefined)?.[k];
    if (v === undefined || typeof v !== typeof def) continue;
    if (typeof v === 'number') st[k] = num(v, ...(range[k as keyof Settings] ?? [0, 1e9]));
    else if (typeof v === 'string') st[k] = k === 'baseHex' ? hex(v) : lists[k as keyof Settings]?.includes(v) ? v : def;
    else st[k] = v;
  }
  if (!(d.settings as Partial<Settings> | undefined)?.ratio) st.ratio = (st.width as number) / (st.height as number);
  const cut = parseCut(d.cut, st as unknown as Settings);
  const doubt = (['differs', 'thin', 'small', 'rough', 'swap'] as const).find((q) => q === d.doubt), source = typeof d.source === 'string' && d.source.length < 3e6 && SOURCE.test(d.source) ? d.source : null;
  const told = (Array.isArray(d.told) ? d.told : []).filter((t): t is string => typeof t === 'string').slice(0, 12).map((t) => t.slice(0, 200));
  return { name: String(d.name ?? 'パズル').slice(0, 80), artW: num(d.artW, 1, 1e6), artH: num(d.artH, 1, 1e6), shapes, colors, settings: st as unknown as Settings, ...(cut ? { cut } : {}), ...(doubt ? { doubt } : {}), ...(told.length ? { told } : {}), ...(source ? { source } : {}) };
};

/** 覚えてあった分け方を読む。少しでもおかしければ使わず、分け方を決め直す */
const parseCut = (c: Partial<SavedCut> | undefined, s: Settings): SavedCut | null => {
  if (!c || typeof c !== 'object' || c.key !== cutKey(s) || typeof c.art !== 'string') return null;
  const nums = (v: unknown, max: number): v is number[] => Array.isArray(v) && v.length <= max && v.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 1e6);
  const { scale, ox, oy, w, h, gap, weak, verts, cells, edges, near, cost } = c;
  if (!nums([scale, ox, oy, w, h, gap, weak], 7) || !(scale! > 0 && w! > 0 && h! > 0) || !nums(verts, 8000) || verts.length % 2) return null;
  const at = (v: number) => Number.isInteger(v) && v >= 0 && v < verts.length / 2;
  if (!Array.isArray(cells) || !cells.length || cells.length > 2000 || !cells.every((q) => nums(q, 200) && q.length > 2 && q.every(at))) return null;
  if (!Array.isArray(edges) || edges.length > 8000 || !edges.every((q) => nums(q, 6) && q.length === 6 && at(q[0]) && at(q[1]) && q[2] >= 0 && q[2] < 1 && Math.abs(q[3]) < 0.5 && Math.abs(q[4]) < 0.5 && Math.abs(q[5]) === 1)) return null;
  if (!nums(near, 4000) || !nums(cost, 8000)) return null;
  return { id: digest([verts, edges.flat()]), key: c.key, art: c.art.slice(0, 40), scale: scale!, ox: ox!, oy: oy!, w: w!, h: h!, gap: gap!, weak: weak!, verts, cells, edges, near, cost };
};

/** 設定できる範囲 */
export const LIMITS = {
  ratio: [0.01, 100], width: [30, 500], height: [30, 500], margin: [0, 40], base: [1.2, 10], count: [2, 300], tabSize: [0.6, 1.3], jitter: [0, 1],
  gap: [0, 0.8], layer: [0.08, 0.4], nozzle: [0.2, 0.8], foot: [0, 0.4], trayWall: [2, 12], bedW: [80, 600], bedD: [80, 600],
} satisfies Partial<Record<keyof Settings, [number, number]>>;

export const openProject = (text: string) => {
  const d = parseProject(text), prev = store.doc;
  hush();
  store.open(d);
  store.setUi({ step: 2, view: wide() ? 'both' : '2d' });
  announce(d.name, prev);
};

/** 縮めてあるSVGを広げる。小さなファイルがとても大きく広がるときは、途中でやめる */
const unzip = async (f: File): Promise<string> => {
  const r = f.stream().pipeThrough(new DecompressionStream('gzip')).getReader(), d = new TextDecoder();
  let out = '', size = 0;
  for (;;) {
    const { done, value } = await r.read();
    if (done) return out + d.decode();
    if ((size += value.length) > 50e6) { void r.cancel(); throw new ImportError('ファイルが大きすぎます（広げたときに50MBまで）。絵を単純にしてから書き出してください。'); }
    out += d.decode(value, { stream: true });
  }
};

export const openFile = async (f: File) => {
  if (f.size > 20e6) throw new ImportError('ファイルが大きすぎます（20MBまで）。絵を単純にしてから書き出してください。');
  let text: string;
  if (/\.svgz$/i.test(f.name)) text = await unzip(f).catch((e) => { if (e instanceof ImportError) throw e; throw new ImportError('このSVGZファイルは壊れているようです。'); });
  else if (/\.(png|jpe?g|gif|webp|bmp|avif|heic)$/i.test(f.name) || f.type.startsWith('image/') && f.type !== 'image/svg+xml') {
    const art = await importPhoto(f);
    await openArt(art, f.name.replace(/\.[^.]+$/, ''), await keepsake(f));
    return;
  }
  else text = await f.text();
  if (/\.json$/i.test(f.name) || /^\s*\{/.test(text)) openProject(text);
  else await openSvg(text, f.name.replace(/\.[^.]+$/, ''));
};

// ---- 自動保存（このブラウザーの中だけ） ----
const db = () => new Promise<IDBDatabase>((ok, ng) => {
  const r = indexedDB.open('jigsaw-3d', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('work');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => ng(r.error);
});
export const autosave = async (d: Doc | null) => {
  const x = await db();
  await new Promise<void>((ok, ng) => {
    const t = x.transaction('work', 'readwrite');
    if (d) t.objectStore('work').put(projectText(d), 'last'); else t.objectStore('work').delete('last');
    t.oncomplete = () => ok();
    t.onerror = () => ng(t.error);
  }).finally(() => x.close());
};
export const restore = async (): Promise<Doc | null> => {
  const x = await db();
  const text = await new Promise<string | undefined>((ok, ng) => {
    const r = x.transaction('work').objectStore('work').get('last');
    r.onsuccess = () => ok(r.result as string | undefined);
    r.onerror = () => ng(r.error);
  }).finally(() => x.close());
  return text ? parseProject(text) : null;
};
export const artBounds = (d: Doc) => bounds(d.shapes.flatMap((s) => s.rings));
