import type { RGB } from '../core/color.ts';
import { Tally, apart, gap, hue, type Stroke } from './lines.ts';
import type { Solid } from './solid.ts';

/**
 * はっきりした色の絵を、元の画像に残っている本当の色だけで塗り分ける。
 *
 * 線が2画素より太ければ、塗りにも線にも、にじんでいない本来の色の画素が必ずある。
 * まずそれを集めて絵の色を決め（証拠の画素）、残りのにじんだ画素は、すぐ近くの証拠の2色の混ざりとして、多いほうの色にする。
 * 近くにない色は使わないので、にじみから余計な色が生まれることも、線が遠くの似た色に変わることもない。
 */
/** odd は、近くの証拠の色では説明できない画素の数。にじんだ画素は、share の分だけ label の色で、残りが side の色 */
export interface Exact { label: Int8Array; colors: RGB[]; odd: number; side: Int8Array; share: Float32Array }

/** 同じ色とみなす差 */
const SAME = 12;
/** 証拠の画素とみなす、色の差 */
const PURE = 9;

/** 証拠の色を探す範囲（元の画素の数） */
const FAR = 18;

/** 色 c を、候補の2色の混ざりとして説明する。to は多いほうの色、share はその割合、side はもう片方の色、off は説明しきれない差 */
const mixed = (c: RGB, near: number[], colors: RGB[]): { to: number; side: number; share: number; off: number } => {
  let to = near[0] ?? -1, side = to, share = 1, best = near.length === 1 ? apart(c, colors[to]) ** 2 : Infinity;
  for (let a = 0; a < near.length; a++) for (let b = a + 1; b < near.length; b++) {
    const p = colors[near[a]], q = colors[near[b]], v0 = q[0] - p[0], v1 = q[1] - p[1], v2 = q[2] - p[2], d0 = c[0] - p[0], d1 = c[1] - p[1], d2 = c[2] - p[2];
    const t = Math.min(1, Math.max(0, (d0 * v0 + d1 * v1 + d2 * v2) / (v0 * v0 + v1 * v1 + v2 * v2)));
    const e = (d0 - t * v0) ** 2 + (d1 - t * v1) ** 2 + (d2 - t * v2) ** 2;
    if (e < best) { best = e; to = near[t < 0.5 ? a : b]; side = near[t < 0.5 ? b : a]; share = Math.max(t, 1 - t); }
  }
  return { to, side, share, off: Math.sqrt(best) };
};

export const trueColors = (solid: Solid[], fine: Stroke[], raw: Uint8ClampedArray, W: number, H: number, rgb: Uint8ClampedArray, on: Uint8Array, w: number, h: number, limit: number, jpeg: boolean): Exact | null => {
  const loose = jpeg ? 2.4 : 1, colors: RGB[] = [];
  const find = (c: RGB, most: number) => {
    let to = -1, best = most;
    colors.forEach((q, j) => { const d = apart(q, c); if (d < best) { best = d; to = j; } });
    return to;
  };
  const known = new Int8Array(W * H).fill(-1);
  // 塗りの色。平らな画素の多い所から決める。JPEGの細いかたまりは、色があてになりにくい
  for (const s of [...solid].sort((a, b) => b.flat - a.flat)) {
    let l = find(s.hex, SAME * loose);
    if (l < 0) { l = colors.length; colors.push(s.hex); if (colors.length > limit) return null; }
    for (const i of s.at) if (known[i] < 0 && gap(raw, 4 * i, colors[l], 0) < PURE * loose) known[i] = l;
  }
  // 線の色
  for (const q of [...fine].sort((a, b) => b.size - a.size)) {
    let l = find(q.hex, SAME * loose * 1.4);
    // こげ茶の線と濃い緑の塗りのように、明るさが近くても色みがちがい、混ざりでも説明できない色は、まとめない
    if (l >= 0 && jpeg && q.width >= 3 && q.size >= 300 && apart(hue(q.hex), hue(colors[l])) >= 28 && mixed(q.hex, colors.map((_, j) => j), colors).off >= 20) l = -1;
    // 短い線の色が、ほかの2色を混ぜた色なら、線の交わる所や重なりのにじみ
    if (l < 0 && q.size < (jpeg ? 300 : 60) && mixed(q.hex, colors.map((_, j) => j), colors).off < (jpeg ? 28 : 10)) continue;
    if (l < 0) { l = colors.length; colors.push(q.hex); if (colors.length > limit) return null; }
  }
  // 交点を通じて、色のちがう線どうしが1本に読まれることがある。画素ごとに見て、はっきり近い色がほかにあれば、そちらにする
  for (const q of fine) {
    const l = find(q.hex, SAME * loose * 1.4);
    if (l >= 0) for (const { i } of q.core) {
      if (known[i] >= 0) continue;
      let to = l, best = gap(raw, 4 * i, colors[l], 0) - SAME;
      colors.forEach((c, j) => { const d = gap(raw, 4 * i, c, 0); if (d < best) { best = d; to = j; } });
      if (Math.min(gap(raw, 4 * i, colors[to], 0), gap(raw, 4 * i, q.hex, 0)) < PURE * loose * 2) known[i] = to;
    }
  }
  const fix = new Map<number, RGB>();
  // JPEGの線の芯は、乱れでいくらか濃いめに読める。太さが2画素あまりあれば芯はほとんどにじまないので、まん中の値で決め直す
  if (jpeg) for (const l of new Set(fine.map((q) => find(q.hex, SAME * loose * 1.4)))) {
    if (l < 0 || solid.some((s) => apart(s.hex, colors[l]) < SAME * loose)) continue;
    const tally = new Tally();
    for (const q of fine) if (q.width >= 2.2 && find(q.hex, SAME * loose * 1.4) === l) for (const { i } of q.core) tally.add(raw, 4 * i);
    if (tally.n >= 100 && apart(tally.middle(), colors[l]) < 30) fix.set(l, tally.middle());
  }
  fix.forEach((c, l) => { colors[l] = c; });
  // 線の色とほぼ同じで、近くの2色の混ざりでは説明できない画素も、線の証拠に加える
  const lines = [...new Set(fine.map((q) => find(q.hex, SAME * loose * 1.4)))].filter((l) => l >= 0);
  const more: [number, number][] = [];
  for (let Y = 1; Y < H - 1; Y++) for (let X = 1; X < W - 1; X++) {
    const i = Y * W + X;
    if (known[i] >= 0) continue;
    let to = -1, best = PURE * loose * 2;
    for (const l of lines) { const d = gap(raw, 4 * i, colors[l], 0); if (d < best) { best = d; to = l; } }
    if (to < 0) continue;
    const near = new Set<number>();
    for (let v = -3; v <= 3; v++) for (let u = -3; u <= 3; u++) { const y = Y + v, x = X + u; if (x >= 0 && y >= 0 && x < W && y < H && known[y * W + x] >= 0) near.add(known[y * W + x]); }
    near.delete(to);
    if (mixed([raw[4 * i], raw[4 * i + 1], raw[4 * i + 2]], [...near], colors).off > (jpeg ? 36 : 20)) more.push([i, to]);
  }
  for (const [i, l] of more) known[i] = l;
  let odd = 0;
  const odds = jpeg ? 60 : 30;
  const n = w * h, label = new Int8Array(n).fill(-1), side = new Int8Array(n).fill(-1), share = new Float32Array(n).fill(1), k = w / W, near: number[] = [], seen = new Uint8Array(limit + 1);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!on[i]) continue;
    const X = Math.min(W - 1, Math.floor((x + 0.5) / k)), Y = Math.min(H - 1, Math.floor((y + 0.5) / k)), o = 4 * i;
    const own = known[Y * W + X];
    if (own >= 0 && gap(rgb, o, colors[own], 0) < PURE * loose) { label[i] = own; continue; }
    // 近くの証拠の色を集める。見つかるまで範囲を広げる
    let m = { to: -1, side: -1, share: 1, off: Infinity };
    for (let r = 2; r <= FAR; r += r < 6 ? 1 : 3) {
      const had = near.length;
      near.length = 0;
      seen.fill(0);
      for (let v = Math.max(0, Y - r); v <= Math.min(H - 1, Y + r); v++) for (let u = Math.max(0, X - r); u <= Math.min(W - 1, X + r); u++) {
        const l = known[v * W + u];
        if (l >= 0 && !seen[l]) { seen[l] = 1; near.push(l); }
      }
      if (!near.length && r >= 6) break;
      // 6画素より先は、1色だけでは説明できない画素のときだけ探す。とても細い線では、本来の色の画素がまばらにしかない
      if (near.length && (near.length > 1 || r >= 6) && (r <= 6 || near.length > had)) m = mixed([rgb[o], rgb[o + 1], rgb[o + 2]], near, colors);
      if (near.length > 1 || (r >= 6 && near.length && m.off <= odds)) break;
    }
    if (m.to < 0) { odd++; continue; }
    label[i] = m.to;
    if (m.off > odds) { odd++; continue; }
    side[i] = m.side;
    share[i] = m.share;
  }
  // JPEGの乱れで、線の芯だけが本来より濃く読めることがある。塗り分けた内側の画素の、まん中の値で色を決め直す
  if (jpeg) {
    const own = new Int8Array(W * H), inner = colors.map(() => new Tally());
    for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) own[Y * W + X] = label[Math.min(h - 1, Math.floor((Y + 0.5) * k)) * w + Math.min(w - 1, Math.floor((X + 0.5) * k))];
    for (let Y = 1; Y < H - 1; Y++) for (let X = 1; X < W - 1; X++) {
      const i = Y * W + X, l = own[i];
      if (l >= 0 && own[i - 1] === l && own[i + 1] === l && own[i - W] === l && own[i + W] === l) inner[l].add(raw, 4 * i);
    }
    inner.forEach((t, l) => { if (t.n >= 100 && apart(t.middle(), colors[l]) < 40) colors[l] = t.middle(); });
  }
  return { label, colors, odd, side, share };
};
