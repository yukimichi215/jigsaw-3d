import type { RGB } from '../core/color.ts';

/**
 * 細い線の本当の色を、元の画像の画素から読み取る。
 *
 * 画像を広げてからでは、灰色の細い線と、画素が足りずに薄く写った黒い線の見分けがつかない。
 * 元の画素で見ると、幅が2画素ほどある線には、本来の色のままの画素が芯として続いている。
 * 画素が足りない黒い線では、芯の濃さが場所ごとにばらつくか、幅が1画素ほどしかない。
 */
export interface Stroke {
  /** 線の本当の色 */
  hex: RGB;
  /** 芯の画素（元の画像の番号）と、線の両側の色、幅 */
  core: { i: number; bg: RGB }[];
  width: number;
  /** 細くても、もっと太い濃い線と見くらべて、薄い色の線だと言いきれるか */
  sure: boolean;
}

/** 線とみなす色の差、芯の色のそろい具合（薄いほうから1/4の所と、濃いほうから1/5の所の比）、幅（元の画素の数）、長さ */
const STEP = 26, EVEN = 0.74, SLIM = 1.6, WIDE = 6.5, LONG = 7;
/** 同じ色の線とみなす差と、合わせた長さの下限 */
export const SAME = 30, ENOUGH = 24;

const gap = (a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number) => Math.hypot(a[i] - b[j], a[i + 1] - b[j + 1], a[i + 2] - b[j + 2]);
export const apart = (a: RGB, b: RGB) => gap(a, 0, b, 0);

/** hair は、できあがりで約0.37mmより細い線（長いほうを150mmとして）の長さの合計。色や濃さがあてにならない */
export const strokes = (rgb: Uint8ClampedArray, w: number, h: number): { fine: Stroke[]; hair: number } => {
  let hair = 0;
  const n = w * h, on = new Uint8Array(n), wide = new Float32Array(n), force = new Float32Array(n), side = new Float32Array(n * 3), R = 6;
  for (let y = R + 1; y < h - R - 1; y++) for (let x = R + 1; x < w - R - 1; x++) {
    const i = y * w + x, o = 4 * i;
    let best = Infinity;
    for (const d of [1, w, w + 1, w - 1]) {
      const unit = d === 1 || d === w ? 1 : Math.SQRT2;
      if (gap(rgb, o, rgb, o - 4 * d) < 6 && gap(rgb, o, rgb, o + 4 * d) < 6 && gap(rgb, o, rgb, o - 8 * d) < 6 && gap(rgb, o, rgb, o + 8 * d) < 6) continue;
      for (let s = 2; s * unit <= R; s++) {
        const a = o - 4 * s * d, b = o + 4 * s * d;
        // 両側の色が落ち着いていて、ほぼ同じ所だけを見る
        if (gap(rgb, a, rgb, a - 4 * d) > 14 || gap(rgb, b, rgb, b + 4 * d) > 14 || gap(rgb, a, rgb, b) > 24) continue;
        const bg = [0, 1, 2].map((c) => (rgb[a + c] + rgb[b + c]) / 2), v = [0, 1, 2].map((c) => rgb[o + c] - bg[c]), l = v[0] ** 2 + v[1] ** 2 + v[2] ** 2;
        if (l < STEP * STEP) break;
        let sum = 0, top = true;
        for (let j = 1 - s; j < s; j++) {
          const m = o + 4 * j * d, t = ((rgb[m] - bg[0]) * v[0] + (rgb[m + 1] - bg[1]) * v[1] + (rgb[m + 2] - bg[2]) * v[2]) / l;
          if (t > 1.02) top = false;
          sum += Math.max(0, t);
        }
        if (top && sum * unit < best) { best = sum * unit; on[i] = 1; wide[i] = best; force[i] = Math.sqrt(l); side.set(bg, 3 * i); }
        break;
      }
    }
    if (best > WIDE) on[i] = 0;
  }
  const out: Stroke[] = [], seen: { hex: RGB; width: number; bg: RGB }[] = [], at = (list: number[], q: number) => list[Math.min(list.length - 1, Math.floor(list.length * q))];
  for (let s = 0; s < n; s++) {
    if (!on[s]) continue;
    const list = [s];
    on[s] = 0;
    let x0 = w, x1 = 0, y0 = h, y1 = 0;
    for (let q = 0; q < list.length; q++) {
      const i = list[q], x = i % w, y = (i - x) / w;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (const d of [-1, 1, -w, w, w + 1, w - 1, 1 - w, -1 - w]) if (on[i + d] && gap(rgb, 4 * i, rgb, 4 * (i + d)) < 50) { on[i + d] = 0; list.push(i + d); }
    }
    if (Math.hypot(x1 - x0, y1 - y0) < LONG) continue;
    const byForce = [...list].sort((a, b) => force[a] - force[b]), width = at(list.map((i) => wide[i]).sort((a, b) => a - b), 0.5);
    if ((width * 150) / Math.max(w, h) < 0.37) hair += Math.hypot(x1 - x0, y1 - y0);
    const pick = byForce.slice(Math.floor(list.length * 0.6), Math.max(1, Math.ceil(list.length * 0.92)));
    const hex = [0, 1, 2].map((c) => pick.reduce((t, i) => t + rgb[4 * i + c], 0) / pick.length) as RGB;
    seen.push({ hex, width, bg: [0, 1, 2].map((c) => side[3 * list[0] + c]) as RGB });
    if (width < SLIM || force[at(byForce, 0.25)] < force[at(byForce, 0.8)] * EVEN) continue;
    out.push({
      hex, width, sure: width > 2.2, core: list.map((i) => ({ i, bg: [side[3 * i], side[3 * i + 1], side[3 * i + 2]] as RGB })),
    });
  }
  // 濃い線が画素のすき間にまたがると、薄くて太い線に写る。色と幅の積が、もっと濃いほかの線と同じなら、それと同じ線とみる
  const real = out.filter((q) => {
    const bg = q.core[0].bg, s = q.hex.map((c, j) => c - bg[j]);
    for (const d of seen) {
      const v = d.hex.map((c, j) => c - bg[j]), l = v[0] ** 2 + v[1] ** 2 + v[2] ** 2, t = (s[0] * v[0] + s[1] * v[1] + s[2] * v[2]) / l;
      if (apart(d.bg, bg) > 24 || t > 0.88 || t < 0.3 || Math.hypot(...s.map((c, j) => c - t * v[j])) > 30) continue;
      if (d.width < 2.2 && q.width < 2.4 && Math.abs(q.width * t - d.width) < d.width * 0.35) return false;
      if (d.width > q.width * t * 1.6) q.sure = true;
    }
    return true;
  });
  // 似た色の線をまとめ、同じ色にそろえる。ごく短い1本だけの色は、あてにしない
  const sets: { hex: RGB; size: number; of: Stroke[] }[] = [];
  for (const q of real.sort((a, b) => b.core.length - a.core.length)) {
    const s = sets.find((t) => apart(t.hex, q.hex) < SAME);
    if (!s) { sets.push({ hex: q.hex, size: q.core.length, of: [q] }); continue; }
    s.hex = s.hex.map((v, c) => (v * s.size + q.hex[c] * q.core.length) / (s.size + q.core.length)) as RGB;
    s.size += q.core.length;
    s.of.push(q);
  }
  const fine = sets.filter((s) => s.size >= ENOUGH).flatMap((s) => s.of.map((q) => ({ ...q, hex: s.hex })));
  return { fine, hair: (hair * 150) / Math.max(w, h) };
};

/** 線の色が同じとみなす差。暗い色どうしの差は目に見えにくい */
const alike = (c: RGB) => (c[0] + c[1] + c[2] < 200 ? 42 : 22);

const light = (q: RGB) => 0.299 * q[0] + 0.587 * q[1] + 0.114 * q[2];
/** a が、c の色みだけを薄くした色か */
const washed = (a: RGB, c: RGB) => {
  const u = a.map((v) => v - light(a)), v = c.map((e) => e - light(c)), p = Math.hypot(...u), q = Math.hypot(...v);
  return Math.abs(light(a) - light(c)) < 18 && p > 10 && p < q + 8 && u[0] * v[0] + u[1] * v[1] + u[2] * v[2] > 0.85 * p * q;
};

/** 取り込んだ色分けの中で、消えたり別の色になったりした線だけを、本当の色で引き直す。色が足りなければ colors に足す。引き直した線があれば true */
export const redraw = (list: Stroke[], label: Int8Array, colors: RGB[], rgb: Uint8ClampedArray, w: number, h: number, k: number, from: number, jpeg: boolean): boolean => {
  let changed = false;
  const mark = new Map<number, RGB>();
  const used = colors.map(() => 0);
  for (const l of label) if (l >= 0) used[l]++;
  const near = (c: RGB, limit: number) => {
    let to = -1, best = limit;
    colors.forEach((q, j) => { const d = apart(q, c); if (used[j] && d < best) { best = d; to = j; } });
    return to;
  };
  for (const q of list) {
    const spot = (i: number): [number, number] => [((i % from) + 0.5) * k - 0.5, (Math.floor(i / from) + 0.5) * k - 0.5];
    // JPEGでは、線のわきに、下地と明るさが同じで色みだけちがう帯が写る。これは線ではない
    const under = q.core[q.core.length >> 1].bg;
    if (jpeg && apart(q.hex, under) < 50 && Math.abs(light(q.hex) - light(under)) < 14) continue;
    let ok = 0;
    for (const { i } of q.core) { const [x, y] = spot(i), l = label[Math.round(y) * w + Math.round(x)]; if (l >= 0 && apart(colors[l], q.hex) < alike(q.hex)) ok++; }
    let mine = near(q.hex, alike(q.hex));
    // JPEGでは、細い線の色みが薄くなる。明るさと色あいが同じで、もっとあざやかな色があれば、それが本当の色
    if (mine < 0 && jpeg) {
      let best = 70;
      colors.forEach((c, j) => { const d = apart(c, q.hex); if (used[j] && d < best && washed(q.hex, c)) { best = d; mine = j; } });
      if (mine >= 0) { q.hex = colors[mine]; ok = 0; for (const { i } of q.core) { const [x, y] = spot(i); if (label[Math.round(y) * w + Math.round(x)] === mine) ok++; } }
    }
    if (mine >= 0) mark.set(mine, q.hex);
    if (ok > q.core.length * 0.94) continue;
    changed = true;
    if (mine < 0) { mine = colors.length; colors.push(q.hex); used.push(1); mark.set(mine, q.hex); }
    const r = (q.width / 2 + 1.2) * k;
    for (const { i, bg } of q.core) {
      const [cx, cy] = spot(i), back = near(bg, 60), v = q.hex.map((c, j) => c - bg[j]), l = v[0] ** 2 + v[1] ** 2 + v[2] ** 2;
      for (let y = Math.max(0, Math.ceil(cy - r)); y <= Math.min(h - 1, cy + r); y++) for (let x = Math.max(0, Math.ceil(cx - r)); x <= Math.min(w - 1, cx + r); x++) {
        const j = y * w + x, d = [0, 1, 2].map((c) => rgb[4 * j + c] - bg[c]), t = (d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / l;
        // 線と下地の混ざりで説明できる画素だけを塗り直す。交わっている別の線には触らない
        if (t > 1.3 || Math.hypot(...d.map((e, c) => e - t * v[c])) > 45) continue;
        if (t >= 0.5) label[j] = mine;
        else if (back >= 0 && t < 0.45 && label[j] !== mine) label[j] = back;
      }
    }
  }  if (!changed) return false;
  // 別の色の線が混ざっていた色は、にごっている。線を分けたあとの、太い所の画素だけで色を決め直す
  const thick = colors.map(() => [[], [], []] as number[][]);
  for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
    const i = y * w + x, l = label[i];
    if (l < 0 || [-2 * w - 2, -2 * w, -2 * w + 2, -2, 2, 2 * w - 2, 2 * w, 2 * w + 2, -1, 1, -w, w].some((d) => label[i + d] !== l)) continue;
    for (let c = 0; c < 3; c++) if (thick[l][c].length < 4000) thick[l][c].push(rgb[4 * i + c]);
  }
  const into = colors.map((_, j) => j);
  colors.forEach((c, j) => {
    const t = thick[j], m = t[0].length > 40 ? t.map((v) => v.sort((a, b) => a - b)[v.length >> 1]) as RGB : mark.get(j);
    if (m && apart(m, c) < 90) { colors[j] = m; return; }
    // 線の色とほぼ同じで、細い所しか残っていない色は、引き直した線の残り
    if (t[0].length > 40) return;
    let best = 65;
    for (const [q, hex] of mark) if (q !== j && apart(hex, c) < best) { best = apart(hex, c); into[j] = q; }
    // 線と、広い色の混ざりで説明できるものも、線のにじみの残り
    if (into[j] === j) for (const [q, hex] of mark) thick.forEach((g, b) => {
      if (q === j || b === j || g[0].length < 4000) return;
      const o = colors[b], v = hex.map((e, i) => e - o[i]), d = c.map((e, i) => e - o[i]), l = v[0] ** 2 + v[1] ** 2 + v[2] ** 2, u = (d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / l;
      const off = Math.hypot(...d.map((e, i) => e - u * v[i]));
      if (u > 0.3 && u < 1.1 && off < Math.min(26, best)) { best = off; into[j] = q; }
    });
  });
  // 決め直したら同じ色になったものを、1つにまとめる
  colors.forEach((c, j) => {
    if (into[j] !== j) return;
    const q = colors.findIndex((e, i) => i < j && into[i] === i && used[i] && apart(e, c) < 14);
    if (q >= 0) into[j] = q;
  });
  for (let r = 0; r < 3; r++) into.forEach((q, j) => { into[j] = into[q]; });
  for (let i = 0; i < label.length; i++) if (label[i] >= 0) label[i] = into[label[i]];
  return true;
};
