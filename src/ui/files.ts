import { autoHeights } from '../core/color.ts';
import { bounds } from '../core/geom.ts';
import { DEFAULTS, type Color, type Doc, type Settings, type Shape } from '../core/types.ts';
import { importSvg, ImportError } from '../svg/import.ts';
import { engine } from './engine.ts';
import { store } from './store.ts';

const MAX_COLORS = 10;

export const openSvg = async (text: string, name: string) => {
  const r = await importSvg(text);
  const ids = new Map<string, number>();
  const [x0, y0, x1, y1] = r.frame;
  const raw: Shape[] = r.shapes.map((s, i) => {
    if (!ids.has(s.hex)) ids.set(s.hex, ids.size + 1);
    return { id: i + 1, rings: s.rings, rule: s.rule, color: ids.get(s.hex)!, ...(s.clips ? { clips: s.clips } : {}) };
  });
  const clean = await engine.normalize(raw, r.frame);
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
  const base = fresh();
  colors = autoHeights(colors, 'dark', base.layer);
  store.open(sized({ name, artW: (x1 - x0) * k, artH: (y1 - y0) * k, shapes, colors, settings: { ...base, seed: 1 + Math.floor(Math.random() * 9999) } }));
  store.setUi({ step: 2, view: wide() ? 'both' : '2d', tool: 'fill', notes });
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

export const wide = () => matchMedia('(min-width: 1180px)').matches;

/** 絵の縦横比に合わせて、長いほうを150mmにする */
const sized = (d: Doc): Doc => {
  const m = d.settings.margin * 2, L = 150 - m, k = L / Math.max(d.artW, d.artH);
  return { ...d, settings: { ...d.settings, width: Math.round(d.artW * k + m), height: Math.round(d.artH * k + m) } };
};

export const openBlank = () => {
  const colors: Color[] = [
    { id: 1, hex: '#2f6fb5', height: 0.6 }, { id: 2, hex: '#f2b632', height: 1.2 }, { id: 3, hex: '#d8453a', height: 1.8 }, { id: 4, hex: '#2a2a30', height: 2.4 },
  ];
  store.open(sized({ name: 'パズル', artW: 1000, artH: 750, shapes: [], colors, settings: fresh() }));
  store.setUi({ step: 2, view: wide() ? 'both' : '2d', tool: 'brush', color: 1 });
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
  const colors = d.colors.map((c) => ({ id: num(c.id, 1, 1e9), hex: hex(c.hex), height: num(c.height, -5, 20) }));
  const ids = new Set(colors.map((c) => c.id));
  const shapes = d.shapes.map((s): Shape => {
    if (!Array.isArray(s.rings) || !s.rings.every((r) => Array.isArray(r) && r.length % 2 === 0 && r.every(Number.isFinite))) throw fail();
    if (s.color !== null && !ids.has(s.color)) throw fail();
    return { id: num(s.id, 1, 1e9), rings: s.rings, rule: s.rule === 'evenodd' ? 'evenodd' : 'nonzero', color: s.color };
  });
  const st = { ...DEFAULTS } as Record<string, unknown>;
  const lists: Partial<Record<keyof Settings, string[]>> = {
    board: ['rect', 'round', 'ellipse', 'hex', 'heart', 'silhouette'], layout: ['grid', 'random'], tab: ['classic', 'angular', 'wave'], fit: ['contain', 'cover'],
  };
  const range: Partial<Record<keyof Settings, [number, number]>> = LIMITS;
  for (const [k, def] of Object.entries(DEFAULTS)) {
    const v = (d.settings as unknown as Record<string, unknown> | undefined)?.[k];
    if (v === undefined || typeof v !== typeof def) continue;
    if (typeof v === 'number') st[k] = num(v, ...(range[k as keyof Settings] ?? [0, 1e6]));
    else if (typeof v === 'string') st[k] = k === 'baseHex' ? hex(v) : lists[k as keyof Settings]?.includes(v) ? v : def;
    else st[k] = v;
  }
  return { name: String(d.name ?? 'パズル').slice(0, 80), artW: num(d.artW, 1, 1e6), artH: num(d.artH, 1, 1e6), shapes, colors, settings: st as unknown as Settings };
};

/** 設定できる範囲 */
export const LIMITS = {
  width: [30, 500], height: [30, 500], margin: [0, 40], base: [1.2, 10], count: [2, 300], tabSize: [0.6, 1.3], jitter: [0, 1],
  gap: [0, 0.8], layer: [0.08, 0.4], nozzle: [0.2, 0.8], foot: [0, 0.4], trayWall: [2, 12], bedW: [80, 600], bedD: [80, 600],
} satisfies Partial<Record<keyof Settings, [number, number]>>;

export const openProject = (text: string) => {
  store.open(parseProject(text));
  store.setUi({ step: 2, view: wide() ? 'both' : '2d' });
};

export const openFile = async (f: File) => {
  if (f.size > 20e6) throw new ImportError('ファイルが大きすぎます（20MBまで）。絵を単純にしてから書き出してください。');
  let text: string;
  if (/\.svgz$/i.test(f.name)) text = await new Response(f.stream().pipeThrough(new DecompressionStream('gzip'))).text().catch(() => { throw new ImportError('このSVGZファイルは壊れているようです。'); });
  else if (/\.(png|jpe?g|gif|webp|bmp|heic)$/i.test(f.name)) throw new ImportError('写真や画像は読み込めません。SVG形式の絵を選んでください。');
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
