import { area, bounds, hitBox } from './geom.ts';
import type { Color, Doc } from './types.ts';

export type RGB = [number, number, number];
export const toHex = (c: RGB) =>
  '#' + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
export const fromHex = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;

/** 人の見え方に近い色空間（OKLab） */
export const lab = (hex: string): RGB => {
  const [r, g, b] = fromHex(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};
export const colorDist = (a: string, b: string) => {
  const p = lab(a), q = lab(b);
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
};

/** 似た色どうしをまとめて max 色まで減らす。weight は面積の割合。戻り値は「元の色 → まとめ先」 */
export const mergeColors = (colors: { id: number; hex: string }[], weight: Map<number, number>, max: number): Map<number, number> => {
  const all = colors.map((c) => ({ id: c.id, p: lab(c.hex), w: weight.get(c.id) ?? 0 })).sort((a, b) => b.w - a.w);
  const map = new Map(all.map((c) => [c.id, c.id]));
  const dist = (a: RGB, b: RGB) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  let left = all;
  const limit = Math.max(48, max);
  if (all.length > limit) {
    // 色が多いときは、広い色と、すでに選んだ色から遠い色を代表に選び、残りを近い代表に寄せる
    const near = all.map(() => Infinity), reps: typeof all = [];
    while (reps.length < limit) {
      let k = 0, best = -1;
      all.forEach((c, i) => { const s = Math.min(near[i], 2) * (0.02 + Math.sqrt(c.w)); if (s > best) { best = s; k = i; } });
      const r = { ...all[k] };
      reps.push(r);
      all.forEach((c, i) => { near[i] = Math.min(near[i], dist(c.p, r.p)); });
    }
    const add = new Map<number, number>();
    for (const c of all) {
      const r = reps.reduce((x, y) => (dist(y.p, c.p) < dist(x.p, c.p) ? y : x));
      map.set(c.id, r.id);
      add.set(r.id, (add.get(r.id) ?? 0) + c.w);
    }
    left = reps.filter((r, i) => reps.findIndex((q) => q.id === r.id) === i).map((r) => ({ ...r, w: add.get(r.id) ?? 0 }));
  }
  left = left.slice();
  while (left.length > max && left.length > 1) {
    let bi = 0, bj = 1, bd = Infinity;
    for (let i = 0; i < left.length; i++) for (let j = i + 1; j < left.length; j++) {
      // 面積の小さい色ほど、まとめやすくする
      const d = dist(left[i].p, left[j].p) * (0.3 + Math.min(1, Math.sqrt(Math.min(left[i].w, left[j].w)) * 4));
      if (d < bd) { bd = d; bi = i; bj = j; }
    }
    const [keep, drop] = left[bi].w >= left[bj].w ? [left[bi], left[bj]] : [left[bj], left[bi]];
    keep.w += drop.w;
    for (const [k, v] of map) if (v === drop.id) map.set(k, keep.id);
    left = left.filter((c) => c !== drop);
  }
  return map;
};

export type HeightOrder = 'front' | 'dark' | 'light' | 'flat';

/** 色どうしの前後関係を調べ、奥の色から順に並べる */
const frontOrder = (doc: Pick<Doc, 'shapes' | 'colors'>): number[] => {
  const list = doc.shapes.map((s, i) => ({ i, c: s.color, b: bounds(s.rings), a: s.rings.reduce((q, r) => q + area(r), 0) }))
    .filter((s) => s.c !== null).sort((x, y) => y.a - x.a).slice(0, 700);
  const net = new Map<string, number>();
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = list[i], b = list[j];
    if (a.c === b.c || !hitBox(a.b, b.b)) continue;
    const [lo, hi] = a.i < b.i ? [a, b] : [b, a], w = Math.sqrt(Math.max(0, Math.min(a.a, b.a)));
    net.set(`${hi.c}>${lo.c}`, (net.get(`${hi.c}>${lo.c}`) ?? 0) + w);
  }
  const over = (a: number, b: number) => (net.get(`${a}>${b}`) ?? 0) - (net.get(`${b}>${a}`) ?? 0);
  // ほかの色の上に乗っている度合いがもっとも小さい色から順に取り出す
  const rest = doc.colors.map((c) => c.id), out: number[] = [];
  while (rest.length) {
    const score = (a: number) => rest.reduce((s, b) => s + Math.max(0, over(a, b)), 0);
    const k = rest.reduce((x, y) => (score(y) < score(x) ? y : x));
    out.push(k);
    rest.splice(rest.indexOf(k), 1);
  }
  return out;
};

/** 高さを自動で割り当てる。色が増えても、いちばん高い色が2.6mmほどに収まるようにする */
export const autoHeights = (doc: Pick<Doc, 'shapes' | 'colors'>, order: HeightOrder, layer: number): Color[] => {
  const { colors } = doc;
  const snap = (v: number) => +(Math.max(1, Math.round(v / layer)) * layer).toFixed(3);
  if (order === 'flat') return colors.map((c) => ({ ...c, height: snap(0.8) }));
  const rank = order === 'front' ? frontOrder(doc)
    : [...colors].sort((a, b) => (lab(b.hex)[0] - lab(a.hex)[0]) * (order === 'dark' ? 1 : -1)).map((c) => c.id);
  const step = snap(Math.min(0.4, 2 / Math.max(1, colors.length - 1)));
  return colors.map((c) => ({ ...c, height: +(snap(0.6) + step * rank.indexOf(c.id)).toFixed(3) }));
};
