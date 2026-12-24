import { toHex, type RGB } from '../core/color.ts';
import { bounds, hitBox, type Box } from '../core/geom.ts';
import type { RawShape } from './import.ts';

type Mix = (b: number, s: number) => number;
const hard: Mix = (b, s) => (s <= 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s));
/** 重ね方（mix-blend-mode）ごとの色の計算。b が下の色、s が上の色 */
const MODES: Record<string, Mix> = {
  normal: (_, s) => s, multiply: (b, s) => b * s, screen: (b, s) => b + s - b * s, overlay: (b, s) => hard(s, b), 'hard-light': hard,
  darken: Math.min, lighten: Math.max, difference: (b, s) => Math.abs(b - s), exclusion: (b, s) => b + s - 2 * b * s,
  'color-dodge': (b, s) => (b === 0 ? 0 : s === 1 ? 1 : Math.min(1, b / (1 - s))), 'color-burn': (b, s) => (b === 1 ? 1 : s === 0 ? 0 : 1 - Math.min(1, (1 - b) / s)),
  'soft-light': (b, s) => (s <= 0.5 ? b - (1 - 2 * s) * b * (1 - b) : b + (2 * s - 1) * ((b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b)) - b)),
};
export const canMix = (mode: string) => mode in MODES;

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const boxes = new WeakMap<RawShape, Box>();
const boxOf = (s: RawShape): Box => {
  let b = boxes.get(s);
  if (!b) {
    b = bounds(s.rings);
    for (const k of s.clips ?? []) { const c = bounds(k.rings); b = [Math.max(b[0], c[0]), Math.max(b[1], c[1]), Math.min(b[2], c[2]), Math.min(b[3], c[3])]; }
    boxes.set(s, b);
  }
  return b;
};

/**
 * 透ける図形 top を、下にある図形 below に重ねた見た目を、透けない図形だけで作る。
 * 下の図形ごとに「重なった部分」を混ぜた色で上に置いていくと、どこでも一番上が正しい色になる。
 * 重なりが多すぎるときは null
 */
export const flatten = (top: RawShape[], below: RawShape[], alpha: number, mode: string): RawShape[] | null => {
  const out: RawShape[] = [], f = MODES[mode] ?? MODES.normal;
  for (const t of top) {
    const s = rgb(t.hex), base = toHex(s.map((v) => (v * alpha + 1 - alpha) * 255) as RGB), tb = boxOf(t);
    out.push({ ...t, hex: base, mixed: true });
    let same = true;
    for (const u of below) {
      if (!hitBox(tb, boxOf(u))) continue;
      const b = rgb(u.hex), hex = toHex(b.map((v, i) => (f(v, s[i]) * alpha + v * (1 - alpha)) * 255) as RGB);
      if (same && hex === base) continue;
      same = false;
      out.push({ ...t, hex, mixed: true, clips: [...(t.clips ?? []), { rings: u.rings, rule: u.rule }, ...(u.clips ?? [])] });
      if (out.length > 1500) return null;
    }
  }
  return out;
};
