import type { Color } from './types.ts';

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

/** もっとも似た2色を選ぶ。戻り値は [残す色, なくす色]（面積の大きいほうを残す） */
export const closestPair = (colors: { id: number; hex: string }[], weight: Map<number, number>): [number, number] | null => {
  let best: [number, number] | null = null, bd = Infinity;
  for (let i = 0; i < colors.length; i++) for (let j = i + 1; j < colors.length; j++) {
    const a = colors[i], b = colors[j];
    const wa = weight.get(a.id) ?? 0, wb = weight.get(b.id) ?? 0;
    // 面積の小さい色ほど、まとめやすくする
    const d = colorDist(a.hex, b.hex) * (0.3 + Math.min(1, Math.sqrt(Math.min(wa, wb)) * 4));
    if (d < bd) { bd = d; best = wa >= wb ? [a.id, b.id] : [b.id, a.id]; }
  }
  return best;
};

export type HeightOrder = 'dark' | 'light' | 'flat';
/** 明るさの順に高さを割り当てる。濃い色は輪郭線に使われることが多いので、初期値は濃い色ほど高くする */
export const autoHeights = (colors: Color[], order: HeightOrder, layer: number): Color[] => {
  const snap = (v: number) => +(Math.max(1, Math.round(v / layer)) * layer).toFixed(3);
  if (order === 'flat') return colors.map((c) => ({ ...c, height: snap(0.8) }));
  const rank = [...colors].sort((a, b) => (lab(b.hex)[0] - lab(a.hex)[0]) * (order === 'dark' ? 1 : -1));
  const step = Math.max(layer, snap(Math.min(0.6, 3 / colors.length)));
  return colors.map((c) => ({ ...c, height: snap(0.6 + step * rank.indexOf(rank.find((r) => r.id === c.id)!)) }));
};
