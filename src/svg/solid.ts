import type { RGB } from '../core/color.ts';
import { alike, apart, gap, Tally } from './lines.ts';

/** 元の画像で、同じ色の画素がひとかたまりに続いている所。色を読みちがえることがない。flat は、まわりまで平らな画素の数 */
export interface Solid { hex: RGB; at: number[]; flat: number }

/** ひとかたまりとみなす広さ（元の画素の数） */
const LEAST = 20;

/** まわり1画素（JPEGは2画素）まで同じ色の所を集める */
export const solids = (rgb: Uint8ClampedArray, w: number, h: number, jpeg: boolean): Solid[] => {
  const r = jpeg ? 2 : 1, near = jpeg ? 20 : 8, wide = jpeg ? 26 : 12, loose = jpeg ? 36 : 12, flat = new Uint8Array(w * h);
  for (let y = r; y < h - r; y++) for (let x = r; x < w - r; x++) {
    const i = y * w + x;
    if (rgb[4 * i + 3] < 128) continue;
    let ok = 1;
    for (let v = -r; v <= r && ok; v++) for (let u = -r; u <= r; u++) if (gap(rgb, 4 * i, rgb, 4 * (i + v * w + u)) > near) { ok = 0; break; }
    flat[i] = ok;
  }
  const out: Solid[] = [], cores: { hex: RGB; at: number[] }[] = [], mine = new Int32Array(w * h).fill(-1);
  for (let s = 0; s < flat.length; s++) {
    if (!flat[s]) continue;
    const list = [s], tally = new Tally();
    flat[s] = 0;
    for (let q = 0; q < list.length; q++) {
      const i = list[q];
      tally.add(rgb, 4 * i);
      for (const d of [-1, 1, -w, w]) if (flat[i + d] && gap(rgb, 4 * s, rgb, 4 * (i + d)) < wide) { flat[i + d] = 0; list.push(i + d); }
    }
    if (list.length < (jpeg ? 3 : 6)) continue;
    const id = cores.length;
    for (const i of list) mine[i] = id;
    cores.push({ hex: tally.middle(), at: list });
  }
  // 芯からつながっている、ほぼ同じ色の画素も入れる。JPEGの小さなかたまりは、乱れのせいで芯がいくつかに分かれる。
  // 茶色の線と茶色の塗りのような、似ているがちがう色どうしが混ざらないよう、広い芯の平らな画素は取り込まない
  const seen = new Int32Array(w * h).fill(-1), wideness = cores.map((c) => c.at.length);
  cores.forEach(({ hex, at }, id) => {
    let core = at.length;
    for (let q = 0; q < at.length; q++) {
      const i = at[q], x = i % w;
      for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= flat.length || mine[j] === id || seen[j] === id) continue;
        const other = mine[j];
        if (gap(rgb, 4 * j, hex, 0) >= (other >= 0 ? near : loose) || (other >= 0 && wideness[other] > core)) continue;
        seen[j] = id; at.push(j);
        if (other >= 0) core++;
      }
    }
    // 細い線は、線として調べて引き直す（strokes）
    if (at.length < LEAST || (!jpeg && core < at.length * 0.35)) return;
    out.push({ hex, at, flat: core });
  });
  return out;
};

/** 取り込んだ色分けの中で、消えたり別の色になったりしたかたまりを、本当の色で塗り直す。色が足りなければ colors に足す。塗り直した数を返す */
export const refill = (list: Solid[], label: Int8Array, colors: RGB[], rgb: Uint8ClampedArray, w: number, h: number, k: number, raw: Uint8ClampedArray, from: number, limit: number): number => {
  const used = new Set(label), rows = raw.length / 4 / from;
  used.delete(-1);
  let done = 0;
  for (const { hex, at } of [...list].sort((a, b) => b.at.length - a.at.length)) {
    const wrong = (l: number) => l >= 0 && apart(colors[l], hex) >= alike(hex);
    const spot = (i: number) => Math.min(h - 1, Math.round((Math.floor(i / from) + 0.5) * k - 0.5)) * w + Math.min(w - 1, Math.round(((i % from) + 0.5) * k - 0.5));
    const bad = at.filter((i) => wrong(label[spot(i)]));
    if (bad.length < Math.max(LEAST / 2, Math.min(at.length * 0.12, 60))) continue;
    let to = -1, best = alike(hex);
    for (const j of used) { const d = apart(colors[j], hex); if (d < best) { best = d; to = j; } }
    const inside = new Set(at), ring = new Set<number>();
    for (const i of at) for (let v = -3; v <= 3; v++) for (let u = -3; u <= 3; u++) {
      const x = (i % from) + u, y = Math.floor(i / from) + v;
      if (Math.max(Math.abs(u), Math.abs(v)) === 3 && x >= 0 && y >= 0 && x < from && y < rows && !inside.has(y * from + x)) ring.add(y * from + x);
    }
    if (to < 0) {
      // なめらかに変わる塗りの途中を、別の色として足さない。まわりとの境目がはっきりしているかたまりだけを足す
      let clear = 0;
      for (const j of ring) if (gap(raw, 4 * j, hex, 0) > 26) clear++;
      if (used.size >= limit || clear < ring.size * 0.7) continue;
      to = colors.length;
      colors.push(hex);
    }
    used.add(to);
    done++;
    // まわりでいちばん広い色を下地とみて、ふちのにじみは、どちらに近いかで分ける
    const count = new Map<number, number>();
    for (const j of ring) { const l = label[spot(j)]; if (l >= 0 && l !== to) count.set(l, (count.get(l) ?? 0) + 1); }
    const back = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? -1, reach = Math.ceil(2 * k), core = new Set(at.map(spot)), seen = new Set<number>();
    for (const i of bad) {
      const o = spot(i), cx = o % w, cy = (o - cx) / w;
      for (let y = Math.max(0, cy - reach); y <= Math.min(h - 1, cy + reach); y++) for (let x = Math.max(0, cx - reach); x <= Math.min(w - 1, cx + reach); x++) {
        const j = y * w + x, l = label[j];
        if (seen.has(j) || l < 0) continue;
        seen.add(j);
        const off = gap(rgb, 4 * j, hex, 0);
        if (core.has(j) || off < 14) { label[j] = to; continue; }
        if (l === to || back < 0) continue;
        const cur = gap(rgb, 4 * j, colors[l], 0);
        if (l !== back && cur < 25) continue;
        const b = colors[back], v = hex.map((c, m) => c - b[m]), d = b.map((c, m) => rgb[4 * j + m] - c), t = (d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / (v[0] ** 2 + v[1] ** 2 + v[2] ** 2);
        if (Math.hypot(...d.map((e, m) => e - t * v[m])) < 40) label[j] = t > 0.5 ? to : back;
        else if (off < cur) label[j] = to;
      }
    }
  }
  return done;
};
