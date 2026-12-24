import { area, thin } from '../core/geom.ts';
import type { Ring } from '../core/types.ts';

/** 透明度の画像から輪郭をなぞる（文字を図形にするときに使う）。座標は画素単位。slack は、点を間引くときに許すずれ */
export const traceAlpha = (img: ImageData, slack = 0.35): Ring[] => {
  const w = img.width + 2, h = img.height + 2;
  const v = new Float32Array(w * h);
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    v[(y + 1) * w + x + 1] = img.data[(y * img.width + x) * 4 + 3] / 255;
  }
  const T = 0.5;
  // 各マスを横切る線分を、辺の番号でつないでいく
  const next = new Map<number, number>();
  const H = (x: number, y: number) => (y * w + x) * 2, V = (x: number, y: number) => (y * w + x) * 2 + 1;
  for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) {
    const a = v[y * w + x], b = v[y * w + x + 1], c = v[(y + 1) * w + x + 1], d = v[(y + 1) * w + x];
    const k = (a > T ? 1 : 0) | (b > T ? 2 : 0) | (c > T ? 4 : 0) | (d > T ? 8 : 0);
    if (k === 0 || k === 15) continue;
    const t = H(x, y), r = V(x + 1, y), m = H(x, y + 1), l = V(x, y);
    const go = (p: number, q: number) => next.set(p, q);
    switch (k) {
      case 1: go(l, t); break;
      case 2: go(t, r); break;
      case 3: go(l, r); break;
      case 4: go(r, m); break;
      case 5: go(l, t); go(r, m); break;
      case 6: go(t, m); break;
      case 7: go(l, m); break;
      case 8: go(m, l); break;
      case 9: go(m, t); break;
      case 10: go(t, r); go(m, l); break;
      case 11: go(m, r); break;
      case 12: go(r, l); break;
      case 13: go(r, t); break;
      case 14: go(t, l); break;
    }
  }
  const point = (e: number): [number, number] => {
    const i = e >> 1, x = i % w, y = (i / w) | 0;
    const j = e & 1 ? i + w : i + 1;
    const t = (T - v[i]) / (v[j] - v[i]);
    return e & 1 ? [x - 0.5, y + t - 0.5] : [x + t - 0.5, y - 0.5];
  };
  const out: Ring[] = [];
  while (next.size) {
    const start = next.keys().next().value!;
    const r: Ring = [];
    let e = start;
    for (;;) {
      const n = next.get(e);
      if (n === undefined) break;
      next.delete(e);
      r.push(...point(e));
      e = n;
    }
    r.push(r[0], r[1]);
    const half = Math.floor(r.length / 4) * 2;
    if (half < 4) continue;
    const s = [...thin(r.slice(0, half + 2), slack), ...thin(r.slice(half), slack).slice(2, -2)];
    if (s.length >= 6 && Math.abs(area(s)) > 1.5) out.push(s);
  }
  return out;
};
