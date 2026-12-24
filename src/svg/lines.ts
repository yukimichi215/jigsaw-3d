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
  /** 芯の画素（元の画像の番号）と、線の両側の色、線を横切る向き。両側の色が違うときは、向きの先のほうの色を over に入れる */
  core: { i: number; bg: RGB; over?: RGB; way: readonly [number, number] }[];
  /** 両側の色の代表。長くつながった線では、ほかの線のすぐわきの画素だけを見ると取りちがえる */
  bg: RGB;
  width: number;
  /** 同じ色の線を全部合わせた芯の数 */
  size: number;
  /** 細くても、もっと太い濃い線と見くらべて、薄い色の線だと言いきれるか */
  sure: boolean;
  /** 塗りと塗りの境目にもある線か。いろいろな色と接しているので、JPEGの色のにじみは打ち消し合っている */
  rim?: boolean;
}

/** 線とみなす色の差、芯の色のそろい具合（薄いほうから1/4の所と、濃いほうから1/5の所の比）、幅（元の画素の数）、長さ */
const STEP = 26, EVEN = 0.74, SLIM = 1.6, WIDE = 6.5, LONG = 7;
/** 同じ色の線とみなす差と、合わせた長さの下限 */
export const SAME = 30, ENOUGH = 24;

/** 線を横切って調べる4つの向き */
const WAYS = [[1, 0], [0, 1], [1, 1], [-1, 1]] as const;

export const gap = (a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number) => Math.hypot(a[i] - b[j], a[i + 1] - b[j + 1], a[i + 2] - b[j + 2]);
export const apart = (a: RGB, b: RGB) => gap(a, 0, b, 0);

/** 色から明るさを除いた、色みだけの差 */
const hue = (q: RGB) => q.map((v) => v - light(q)) as RGB;
/** JPEGで、にじみではなく別の色とみなす、色みの差 */
const HUE = 24;

/** 色 o が、a と b を混ぜた色からどれだけ離れているか */
const aside = (o: RGB, a: RGB, b: RGB) => {
  const v = b.map((e, c) => e - a[c]), d = o.map((e, c) => e - a[c]), t = Math.min(1, Math.max(0, (d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / (v[0] ** 2 + v[1] ** 2 + v[2] ** 2 || 1)));
  return Math.hypot(...d.map((e, c) => e - t * v[c]));
};

/** hair は、できあがりで約0.37mmより細い線（長いほうを150mmとして）の長さの合計。色や濃さがあてにならない */
export const strokes = (rgb: Uint8ClampedArray, w: number, h: number, jpeg: boolean): { fine: Stroke[]; hair: number } => {
  let hair = 0;
  const n = w * h, on = new Uint8Array(n), wide = new Float32Array(n), force = new Float32Array(n), side = new Float32Array(n * 3), turn = new Uint8Array(n), R = 6;
  for (let y = R + 1; y < h - R - 1; y++) for (let x = R + 1; x < w - R - 1; x++) {
    const i = y * w + x, o = 4 * i;
    let best = Infinity;
    for (const [e, d] of [1, w, w + 1, w - 1].entries()) {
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
        if (top && sum * unit < best) { best = sum * unit; on[i] = 1; wide[i] = best; force[i] = Math.sqrt(l); turn[i] = e; side.set(bg, 3 * i); }
        break;
      }
    }
    if (best > WIDE) on[i] = 0;
  }
  const rims = borders(rgb, w, h, on, jpeg);
  const out: Stroke[] = [], seen: { hex: RGB; width: number; bg: RGB }[] = [], at = (list: number[], q: number) => list[Math.min(list.length - 1, Math.floor(list.length * q))];
  const queue: number[] = [];
  for (let next = 0; next < n || queue.length;) {
    const s = queue.pop() ?? next++;
    if (!on[s]) continue;
    const list = [s], sum = [0, 0, 0];
    on[s] = 0;
    // 交点の色のにじみを通じて、赤い線と灰色の線が1本につながらないよう、下地から見た色の向きがそろう画素だけを集める
    const akin = (j: number) => {
      const v = [0, 1, 2].map((c) => rgb[4 * j + c] - side[3 * j + c]), dot = v[0] * sum[0] + v[1] * sum[1] + v[2] * sum[2];
      if (dot < 0.955 * Math.hypot(...v) * Math.hypot(...sum)) return false;
      v.forEach((e, c) => { sum[c] += e; });
      return true;
    };
    akin(s);
    let x0 = w, x1 = 0, y0 = h, y1 = 0;
    for (let q = 0; q < list.length; q++) {
      const i = list[q], x = i % w, y = (i - x) / w;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (const d of [-1, 1, -w, w, w + 1, w - 1, 1 - w, -1 - w]) if (on[i + d] && gap(rgb, 4 * i, rgb, 4 * (i + d)) < 50 && akin(i + d)) { on[i + d] = 0; list.push(i + d); }
    }
    if (Math.hypot(x1 - x0, y1 - y0) < LONG) continue;
    const byForce = [...list].sort((a, b) => force[a] - force[b]), width = at(list.map((i) => wide[i]).sort((a, b) => a - b), 0.5);
    if ((width * 150) / Math.max(w, h) < 0.37) hair += Math.hypot(x1 - x0, y1 - y0);
    const pick = byForce.slice(Math.floor(list.length * 0.6), Math.max(1, Math.ceil(list.length * 0.92)));
    const hex = [0, 1, 2].map((c) => pick.reduce((t, i) => t + rgb[4 * i + c], 0) / pick.length) as RGB;
    // 濃さのちがう2本の線は、交点でつながって見える。色のはっきりちがう画素は、別の線として調べ直す
    const other = list.filter((i) => gap(rgb, 4 * i, hex, 0) > 60 && force[i] > Math.hypot(...hex.map((v, c) => v - side[3 * i + c])));
    if (other.length > LONG && other.length < list.length * 0.5) {
      for (const i of other) { on[i] = 1; queue.push(i); }
      const drop = new Set(other), keep = list.filter((i) => !drop.has(i));
      list.length = 0;
      for (const i of keep) list.push(i);
    }
    const bg = [0, 1, 2].map((c) => at(list.map((i) => side[3 * i + c]).sort((a, b) => a - b), 0.5)) as RGB;
    seen.push({ hex, width, bg });
    if (width < SLIM || force[at(byForce, 0.25)] < force[at(byForce, 0.8)] * EVEN) continue;
    out.push({
      hex, width, bg, size: list.length, sure: width > 2.2, core: list.map((i) => ({ i, bg: [side[3 * i], side[3 * i + 1], side[3 * i + 2]] as RGB, way: WAYS[turn[i]] })),
    });
  }
  // 濃い線が画素のすき間にまたがると、薄くて太い線に写る。色と幅の積が、もっと濃いほかの線と同じなら、それと同じ線とみる
  const real = out.filter((q) => {
    const bg = q.bg, s = q.hex.map((c, j) => c - bg[j]);
    for (const d of seen) {
      const v = d.hex.map((c, j) => c - bg[j]), l = v[0] ** 2 + v[1] ** 2 + v[2] ** 2, t = (s[0] * v[0] + s[1] * v[1] + s[2] * v[2]) / l;
      if (apart(d.bg, bg) > 24 || t > 0.88 || t < 0.3 || Math.hypot(...s.map((c, j) => c - t * v[j])) > Math.min(30, (t > 0.6 ? 0.12 : 0.18) * Math.hypot(...s) + 5)) continue;
      if (d.width < 2.2 && q.width < 2.4 && Math.abs(q.width * t - d.width) < d.width * 0.22) return false;
      if (d.width > q.width * t * 1.28) q.sure = true;
    }
    return true;
  });
  real.push(...rims.filter((q) => !thinned(q, [...seen, ...rims])));
  // 似た色の線をまとめ、同じ色にそろえる。ごく短い1本だけの色は、あてにしない
  const sets: { hex: RGB; size: number; of: Stroke[] }[] = [];
  for (const q of real.sort((a, b) => b.core.length - a.core.length)) {
    const s = sets.find((t) => apart(t.hex, q.hex) < SAME);
    if (!s) { sets.push({ hex: q.hex, size: q.core.length, of: [q] }); continue; }
    s.hex = s.hex.map((v, c) => (v * s.size + q.hex[c] * q.core.length) / (s.size + q.core.length)) as RGB;
    s.size += q.core.length;
    s.of.push(q);
  }
  const fine = sets.filter((s) => s.size >= ENOUGH).flatMap((s) => s.of.map((q) => ({ ...q, hex: s.hex, size: s.size, rim: s.of.some((o) => o.core[0].over) })));
  return { fine, hair: (hair * 150) / Math.max(w, h) };
};

/**
 * 塗りと塗りの境目に引かれた細い線を探す。両側の色が違うので、どちらの色とも、2つの色の混ざりともちがう画素が線の芯になる。
 * taken は、両側が同じ色の線として、もう見つかっている画素
 */
const borders = (rgb: Uint8ClampedArray, w: number, h: number, taken: Uint8Array, jpeg: boolean): Stroke[] => {
  const n = w * h, R = 6, on = new Uint8Array(n), wide = new Float32Array(n), turn = new Uint8Array(n), one = new Uint8ClampedArray(n * 3), two = new Uint8ClampedArray(n * 3);
  const dirs = [1, w, w + 1, w - 1];
  // 色が落ち着く所までの距離。両側で別々に探す
  const calm = (i: number, g: number, unit: number) => {
    for (let s = 1; s * unit <= R; s++) if (gap(rgb, 4 * i, rgb, 4 * (i + s * g)) > STEP && gap(rgb, 4 * (i + s * g), rgb, 4 * (i + (s + 1) * g)) < (jpeg ? 14 : 6)) return s;
    return 0;
  };
  // JPEGの色みは境目でにじみ、線がなくても、2つの色の間にない色が生まれる。次のどれかの所だけを線とみる。
  // 明るさが両側の間にないか、色みが両側の混ざりで説明できない所
  const clear = (o: RGB, a: RGB, b: RGB) => (light(o) - light(a)) * (light(o) - light(b)) >= 12 * 12 || aside(hue(o), hue(a), hue(b)) >= HUE;
  // 両側の間の明るさが、線を横切って2画素続く所。線がなければ、間の明るさは境目の1画素にしか出ない
  const shelf = (i: number, d: number, a: RGB, b: RGB) => {
    const o = light(at(i)), far = (v: number) => Math.min(Math.abs(v - light(a)), Math.abs(v - light(b))) > 22;
    return far(o) && [d, -d].some((g) => { const v = light(at(i + g)); return far(v) && Math.abs(v - o) < 12; });
  };
  // 両側の混ざりに見える色でも、線を横切って同じ色が2画素続けば線。境目のにじみなら、となりの画素とは色が変わる
  const level = (i: number, d: number, a: RGB, b: RGB) => {
    const o = at(i), far = (c: RGB) => Math.min(apart(c, a), apart(c, b)) > (jpeg ? 60 : 40);
    return far(o) && [d, -d].some((g) => { const c = at(i + g); return apart(c, o) < (jpeg ? 14 : 8) && far(c); });
  };
  // 明るさは b に変わったのに、色みがまだ a に近い所。線がなければ、2つは同じ所で変わる
  const lags = (i: number, d: number, a: RGB, b: RGB) => {
    const o = at(i), c = at(i + d), p = hue(a), q = hue(b), v = p.map((e, m) => e - q[m]), l = v[0] ** 2 + v[1] ** 2 + v[2] ** 2;
    if (l < 60 * 60 || Math.abs(light(a) - light(b)) < 40 || Math.abs(light(o) - light(b)) > 14 || Math.abs(light(c) - light(b)) > 14) return false;
    return hue(c).reduce((t, e, m) => t + (e - q[m]) * v[m], 0) > 0.5 * l;
  };
  const at = (i: number): RGB => [rgb[4 * i], rgb[4 * i + 1], rgb[4 * i + 2]];
  for (let y = R + 1; y < h - R - 1; y++) for (let x = R + 1; x < w - R - 1; x++) {
    const i = y * w + x;
    if (taken[i]) continue;
    let best = WIDE;
    for (let e = 0; e < 4; e++) {
      const d = dirs[e], unit = e < 2 ? 1 : Math.SQRT2;
      if (gap(rgb, 4 * i, rgb, 4 * (i - R * d)) < STEP && gap(rgb, 4 * i, rgb, 4 * (i + R * d)) < STEP) continue;
      const p = calm(i, -d, unit), q = p && calm(i, d, unit);
      if (!q || (p + q) * unit > WIDE + 2) continue;
      const o = at(i), a = at(i - p * d), b = at(i + q * d);
      const far = aside(o, a, b);
      if (apart(a, b) <= 24 || (far < STEP && !level(i, d, a, b))) continue;
      if (jpeg && far >= STEP && !(clear(o, a, b) || shelf(i, d, a, b) || lags(i, d, a, b) || lags(i, -d, b, a))) continue;
      let sum = 1, top = true;
      for (const [bg, len, g] of [[a, p, -d], [b, q, d]] as const) {
        const v = o.map((c, j) => c - bg[j]), l = v[0] ** 2 + v[1] ** 2 + v[2] ** 2;
        for (let s = 1; s < len; s++) {
          const c = at(i + s * g), t = ((c[0] - bg[0]) * v[0] + (c[1] - bg[1]) * v[1] + (c[2] - bg[2]) * v[2]) / l;
          // 線のふちの、下地と混ざった画素は芯にしない
          if (t > 1.02 || aside(c, a, b) > far * 1.02 + 1) top = false;
          sum += Math.min(1, Math.max(0, t));
        }
      }
      if (top && sum * unit < best) { best = sum * unit; on[i] = 1; wide[i] = best; turn[i] = e; one.set(a, 3 * i); two.set(b, 3 * i); }
    }
  }
  const out: Stroke[] = [], NEAR = jpeg ? 30 : 16;
  for (let s = 0; s < n; s++) {
    if (!on[s]) continue;
    const list = [s];
    on[s] = 0;
    let x0 = w, x1 = 0, y0 = h, y1 = 0;
    for (let q = 0; q < list.length; q++) {
      const i = list[q], x = i % w, y = (i - x) / w;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (const d of [-1, 1, -w, w, w + 1, w - 1, 1 - w, -1 - w]) if (on[i + d] && gap(rgb, 4 * i, rgb, 4 * (i + d)) < 60) { on[i + d] = 0; list.push(i + d); }
    }
    if (Math.hypot(x1 - x0, y1 - y0) < LONG) continue;
    // 線の幅が2画素ほどあれば、本来の色のままの画素がいくつもある。いちばん多く集まっている色を、線の色とみる
    const step = Math.ceil(list.length / 160), pick = list.filter((_, q) => q % step === 0);
    let most = 0, hex = at(s);
    for (const i of pick) {
      const near = pick.filter((j) => gap(rgb, 4 * i, rgb, 4 * j) < NEAR);
      if (near.length <= most) continue;
      most = near.length;
      hex = [0, 1, 2].map((c) => near.reduce((t, j) => t + rgb[4 * j + c], 0) / near.length) as RGB;
    }
    const width = list.map((i) => wide[i]).sort((a, b) => a - b)[list.length >> 1];
    if (width < SLIM || most < pick.length * 0.35) continue;
    const core = list.map((i) => ({ i, bg: [one[3 * i], one[3 * i + 1], one[3 * i + 2]] as RGB, over: [two[3 * i], two[3 * i + 1], two[3 * i + 2]] as RGB, way: WAYS[turn[i]] }));
    if (jpeg && bled(hex, core[list.length >> 1])) continue;
    out.push({ hex, width, bg: core[list.length >> 1].bg, size: list.length, sure: false, core });
  }
  return out;
};

/** JPEGで、となりの塗りの色みだけがにじんだ帯か。明るさは片側の塗りのままで、色みが両側の間になる */
const bled = (c: RGB, { bg, over }: Stroke['core'][number]) => !!over && [bg, over].some((s) => Math.abs(light(c) - light(s)) < 14) && aside(hue(c), hue(bg), hue(over)) < 14;

/** 塗りの境目の線 q が、もっと濃い線 all のどれかが画素のすき間にまたがって、薄く太く写ったものか */
const thinned = (q: Stroke, all: { hex: RGB; width: number }[]): boolean => all.some((d) => {
  if (d.width > 2.2 || q.width > 2.6 || apart(d.hex, q.hex) < 14) return false;
  const step = Math.ceil(q.core.length / 60);
  let yes = 0, sum = 0;
  q.core.forEach(({ bg }, i) => {
    if (i % step) return;
    sum++;
    const v = d.hex.map((c, j) => c - bg[j]), s = q.hex.map((c, j) => c - bg[j]), t = (s[0] * v[0] + s[1] * v[1] + s[2] * v[2]) / (v[0] ** 2 + v[1] ** 2 + v[2] ** 2 || 1);
    if (t > 0.3 && t < 0.92 && Math.hypot(...s.map((c, j) => c - t * v[j])) < 0.15 * Math.hypot(...s) + 5 && Math.abs(q.width * t - d.width) < d.width * 0.22) yes++;
  });
  return yes > sum * 0.6;
});

/** 集めた画素の、色ごとの中央の値を求める */
export class Tally {
  n = 0;
  private count = new Uint32Array(768);
  add(from: ArrayLike<number>, i: number) {
    for (let c = 0; c < 3; c++) this.count[256 * c + from[i + c]]++;
    this.n++;
  }
  middle(): RGB {
    return [0, 1, 2].map((c) => {
      let v = 0;
      for (let sum = this.count[256 * c]; sum <= this.n >> 1 && v < 255;) sum += this.count[256 * c + ++v];
      return v;
    }) as RGB;
  }
}

/** 線の芯から、ちらばった点の残りを探す範囲（元の画素の数） */
const HUB = 9;
/** これより短い線は、色があてにならない（芯の数） */
const SCRAP = 90;

/** 線の色が同じとみなす差。暗い色どうしの差は目に見えにくい */
export const alike = (c: RGB) => (c[0] + c[1] + c[2] < 200 ? 42 : 22);

export const light = (q: RGB) => 0.299 * q[0] + 0.587 * q[1] + 0.114 * q[2];
/** a が、c の色みだけを薄くした色か。2画素ほどの線なら、色みは1/3より多く残る */
const washed = (a: RGB, c: RGB) => {
  const u = a.map((v) => v - light(a)), v = c.map((e) => e - light(c)), p = Math.hypot(...u), q = Math.hypot(...v);
  return Math.abs(light(a) - light(c)) < 18 && p > Math.max(10, 0.35 * q) && p < q + 8 && u[0] * v[0] + u[1] * v[1] + u[2] * v[2] > 0.85 * p * q;
};

/** 取り込んだ色分けの中で、消えたり別の色になったりした線だけを、本当の色で引き直す。色が足りなければ colors に足す。引き直した線があれば、その範囲に1を入れて返す */
export const redraw = (list: Stroke[], label: Int8Array, colors: RGB[], rgb: Uint8ClampedArray, w: number, h: number, k: number, from: number, jpeg: boolean): Uint8Array | null => {
  let changed = false;
  const sound = new Uint8Array(w * h);
  const spots: [number, number, number, number][] = [];
  const mark = new Map<number, RGB>(), tint = new Map<number, { of: Tally; bg: RGB }>();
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
    if (jpeg && apart(q.hex, q.bg) < 50 && Math.abs(light(q.hex) - light(q.bg)) < 14) continue;
    const at = (i: number) => { const [x, y] = spot(i); return label[Math.round(y) * w + Math.round(x)]; };
    let bad = q.core.filter(({ i }) => { const l = at(i); return l < 0 || apart(colors[l], q.hex) >= alike(q.hex); });
    let mine = near(q.hex, alike(q.hex));
    // JPEGでは、細い線の色みが薄くなる。明るさと色あいが同じで、もっとあざやかな色があれば、それが本当の色
    if (mine < 0 && jpeg) {
      let best = 70;
      colors.forEach((c, j) => { const d = apart(c, q.hex); if (used[j] && d < best && washed(q.hex, c)) { best = d; mine = j; } });
      if (mine >= 0) { q.hex = colors[mine]; bad = q.core.filter(({ i }) => at(i) !== mine); }
    }
    // JPEGの短い切れはしは、となりの色がにじんで色みがずれる。明るさが同じで近い色があれば、それとみる
    if (mine < 0 && jpeg && q.size < SCRAP) {
      const to = near(q.hex, 42);
      if (to >= 0 && Math.abs(light(colors[to]) - light(q.hex)) < 14) { mine = to; bad = q.core.filter(({ i }) => at(i) !== mine); }
    } else if (mine >= 0 && !(jpeg && mark.has(mine))) mark.set(mine, jpeg ? colors[mine] : q.hex);
    const r = (q.width / 2 + 1.2) * k;
    // 無事な線でも、わきに別の色がほんの細く残っていることがある
    if (mine >= 0) for (const { i, bg, over } of q.core) for (const c of over ? [bg, over] : [bg]) {
      const [x, y] = spot(i), back = near(c, 18);
      if (back >= 0) spots.push([mine, back, Math.round(y) * w + Math.round(x), Math.round(r + k)]);
    }
    let todo = q.core;
    if (bad.length < q.core.length * 0.06) {
      // 傷んだ所が少しだけなら、続けて傷んでいる所のまわりだけを直す。網のように長くつながった線では、少しでも目につく
      const hurt = new Set(bad.map(({ i }) => i)), around = (i: number, set: Set<number>, r: number) => {
        let c = 0;
        for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) if (set.has(i + y * from + x)) c++;
        return c;
      };
      const runs = new Set(bad.filter(({ i }) => around(i, hurt, 3) >= 4).map(({ i }) => i));
      if (!runs.size) continue;
      todo = q.core.filter(({ i }) => around(i, runs, 2));
    }
    changed = true;
    if (mine < 0 && jpeg && !q.rim) tint.set(colors.length, { of: new Tally(), bg: q.bg });
    if (mine < 0) { mine = colors.length; colors.push(q.hex); used.push(1); mark.set(mine, q.hex); }
    const toward = (bg: RGB): [RGB, number] => { const v = q.hex.map((c, j) => c - bg[j]) as RGB; return [v, v[0] ** 2 + v[1] ** 2 + v[2] ** 2]; };
    const plan: { at: [number, number]; i: number; bg: RGB; back: number; over?: RGB; rear: number }[] = [], edges = new Map<number, number>();
    for (const { i, bg, over, way } of todo) {
      const [cx, cy] = spot(i), back = near(bg, 60), rear = over ? near(over, 60) : back;
      if (over && (back < 0 || rear < 0)) continue;
      // 両側の色が、下地に別の線がかすったような半端な色なら、交点のすぐわき。線そのものの色なら、線に沿って見た所。どちらも芯にすると、線がこぶのように太る
      if (!over && apart(bg, q.bg) > 18 && (back < 0 || apart(bg, colors[back]) > 18 || apart(bg, q.hex) < STEP)) continue;
      // 濃さの合計と同じ太さになる所を、線と下地の境目にする。半分の濃さで切ると、画素の並びしだいで太さが変わる
      if (back >= 0) spots.push([mine, back, Math.round(cy) * w + Math.round(cx), Math.round(over ? r + k : HUB * k)]);
      if (over) spots.push([mine, rear, Math.round(cy) * w + Math.round(cx), Math.round(r + k)]);
      const sides = [bg, over ?? bg].map((c) => [c, ...toward(c)] as const);
      const across: number[] = [], reach = Math.round(r / Math.hypot(...way));
      for (let s = -reach; s <= reach; s++) {
        const x = Math.round(cx) + s * way[0], y = Math.round(cy) + s * way[1];
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const j = 4 * (y * w + x), [bg, v, l] = sides[over && s > 0 ? 1 : 0];
        across.push(Math.min(1, Math.max(0, ((rgb[j] - bg[0]) * v[0] + (rgb[j + 1] - bg[1]) * v[1] + (rgb[j + 2] - bg[2]) * v[2]) / l)));
      }
      const was = tint.get(mine)?.of, full = light(q.hex) - light(bg);
      if (was && !over && Math.abs(full) > 30) {
        // JPEGは色みを粗くしか記録しないので、細い線の色みは両わきへ広がって薄まる。明るさは確かなので、線を横切った色みの合計を、明るさで測った太さで割って戻す
        const c = [0, 0, 0], wide = Math.round((r + 4 * k) / Math.hypot(...way));
        let ink = 0;
        for (let s = -wide; s <= wide; s++) {
          const x = Math.round(cx) + s * way[0], y = Math.round(cy) + s * way[1];
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const j = 4 * (y * w + x), e = [rgb[j] - bg[0], rgb[j + 1] - bg[1], rgb[j + 2] - bg[2]] as RGB, l = light(e);
          ink += l / full;
          for (let m = 0; m < 3; m++) c[m] += e[m] - l;
        }
        if (ink > 1) was.add(c.map((v, m) => Math.max(0, Math.min(255, Math.round(bg[m] + full + v / ink)))), 0);
      }
      const size = Math.round(across.reduce((a, b) => a + b, 0));
      across.sort((a, b) => b - a);
      const edge = Math.min(0.7, Math.max(0.35, ((across[size - 1] ?? 1) + (across[size] ?? 0)) / 2));
      plan.push({ at: [cx, cy], i, bg, back, over, rear });
      edges.set(i, edge);
    }
    for (const { at: [cx, cy], i, bg, back, over, rear } of plan) {
      const sides = (over ? [[bg, back], [over, rear]] as const : [[bg, back]] as const).map(([c, to]) => [c, to, ...toward(c)] as const);
      // 境目の濃さは、となりの芯とならす。1つずつ決めると、線のふちがでこぼこになる
      let edge = 0, c = 0;
      for (let y = -4; y <= 4; y++) for (let x = -4; x <= 4; x++) { const e = edges.get(i + y * from + x); if (e !== undefined) { edge += e; c++; } }
      edge /= c;
      for (let y = Math.max(0, Math.ceil(cy - r)); y <= Math.min(h - 1, cy + r); y++) for (let x = Math.max(0, Math.ceil(cx - r)); x <= Math.min(w - 1, cx + r); x++) {
        const j = y * w + x;
        // 両側の色が違うときは、画素の色をうまく説明できるほうの側で考える
        let t = 0, off = Infinity, to = -1;
        for (const [c, back, v, l] of sides) {
          const d = [0, 1, 2].map((m) => rgb[4 * j + m] - c[m]), u = (d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / l, e = Math.hypot(...d.map((e, m) => e - Math.max(over ? 0 : -Infinity, u) * v[m]));
          if (e < off) { off = e; t = u; to = back; }
        }
        sound[j] = 1;
        // 線と下地の混ざりで説明できる画素だけを塗り直す。交わっている別の線には触らない
        if (t > 1.3 || off > 45) continue;
        if (t >= edge) label[j] = mine;
        else if (to >= 0 && label[j] !== mine) label[j] = to;
      }
    }
  }
  const moved = new Uint8Array(w * h);
  const tidy = (into: number[]) => {
    // 線が何本も集まる所は芯が読めず、前の色分けのちらばった点が残る。まわりに本物の画素が1つもない色は、線か下地に直す
    const wrong: [number, number][] = [], seen = new Uint8Array(w * h), side = Math.ceil(1.25 * k), hub = Math.round(HUB * k);
    for (const [m, b, i, far] of spots) {
      const mine = into[m], back = into[b];
      const cx = i % w, cy = (i - cx) / w;
      for (let y = Math.max(side, cy - far); y <= Math.min(h - 1 - side, cy + far); y++) for (let x = Math.max(side, cx - far); x <= Math.min(w - 1 - side, cx + far); x++) {
        const j = y * w + x, l = label[j];
        if (seen[j] || l < 0 || (l === mine && !moved[j]) || (l === back && far < hub)) continue;
        seen[j] = 1;
        const off = (i: number, c: number) => gap(rgb, 4 * i, colors[c], 0);
        if (l === mine) {
          // にじみの色ごと線にまとめた画素のうち、下地に近いものは下地に戻す。そのままだと線のふちがでこぼこになる
          if (off(j, mine) > off(j, back) * 0.7) wrong.push([j, back]);
          continue;
        }
        if (l === back) {
          // 引き直した線のまわりでは、下地にされていても、線の色にずっと近ければ線
          if (off(j, mine) < off(j, back) * 0.5) wrong.push([j, mine]);
          continue;
        }
        let real = false;
        for (let v = -side; v <= side && !real; v++) for (let u = -side; u <= side; u++) {
          const e = j + v * w + u;
          if (label[e] === l && off(e, l) < Math.min(off(e, mine), off(e, back))) { real = true; break; }
        }
        if (!real) wrong.push([j, off(j, mine) < off(j, back) ? mine : back]);
      }
    }
    // にじみの残りとして線の色にまとめたのに、その線から離れている画素は、となりの色のうち近いほうにする
    for (let j = 2 * w; j < w * (h - 2); j++) {
      if (!moved[j] || seen[j]) continue;
      let to = -1, best = gap(rgb, 4 * j, colors[label[j]], 0);
      for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) {
        const e = j + y * w + x, d = moved[e] || label[e] < 0 ? Infinity : gap(rgb, 4 * j, colors[label[e]], 0);
        if (d < best) { best = d; to = label[e]; }
      }
      if (to >= 0) wrong.push([j, to]);
    }
    // つながったかたまりごとに元の画像と比べ、近くなる所だけを直す
    const to = new Map(wrong);
    let some = false;
    for (const s of to.keys()) {
      const list = [s], next = [to.get(s)!];
      to.delete(s);
      let gain = 0;
      for (let q = 0; q < list.length; q++) {
        const i = list[q];
        gain += gap(rgb, 4 * i, colors[label[i]], 0) - gap(rgb, 4 * i, colors[next[q]], 0);
        for (const d of [-1, 1, -w, w]) { const l = to.get(i + d); if (l !== undefined) { to.delete(i + d); list.push(i + d); next.push(l); } }
      }
      if (gain <= 0) continue;
      some = true;
      list.forEach((i, q) => { label[i] = next[q]; });
    }
    return some;
  };
  if (!changed) return tidy(colors.map((_, j) => j)) ? sound : null;
  // 別の色の線が混ざっていた色は、にごっている。線を分けたあとの、太い所の画素だけで色を決め直す
  const thick = colors.map(() => new Tally());
  for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
    const i = y * w + x, l = label[i];
    if (l < 0 || [-2 * w - 2, -2 * w, -2 * w + 2, -2, 2, 2 * w - 2, 2 * w, 2 * w + 2, -1, 1, -w, w].some((d) => label[i + d] !== l)) continue;
    thick[l].add(rgb, 4 * i);
  }
  // 太い所のない細い線は、まん中の画素で決める。JPEGの色のにじみは、元の画素の1列だけを見るより、広げた画像のまん中のほうが受けにくい
  const slim = colors.map(() => new Tally());
  if (jpeg) for (let i = w; i < w * (h - 1); i++) {
    const l = label[i];
    if (l < 0 || !mark.has(l) || thick[l].n > 40 || label[i - 1] !== l || label[i + 1] !== l || label[i - w] !== l || label[i + w] !== l) continue;
    slim[l].add(rgb, 4 * i);
  }
  const into = colors.map((_, j) => j);
  colors.forEach((c, j) => {
    // 戻した色みは、下地の色みから離れる向きのときだけ使う。近づくなら、わきの別の色を拾っている
    const own = tint.get(j), seen = mark.get(j);
    if (own && seen && own.of.n >= ENOUGH) {
      const to = own.of.middle(), hue = (a: RGB, b: RGB) => a.map((v, c) => v - light(a) - b[c] + light(b)), move = hue(to, seen), back = hue(own.bg, seen);
      if (Math.hypot(...move) < 60 && move[0] * back[0] + move[1] * back[1] + move[2] * back[2] <= 0) { colors[j] = to; return; }
    }
    const t = thick[j], line = mark.get(j);
    let m = t.n > 40 ? t.middle() : slim[j].n > 40 ? slim[j].middle() : line;
    // 広げた画像では、細い線のまん中が本来より少し濃く写る。元の画素から読んだ色があれば、そちらを使う
    if (!jpeg && m && line && apart(m, line) < 14) m = line;
    if (m && apart(m, c) < 90) { colors[j] = m; return; }
    // 線の色とほぼ同じで、細い所しか残っていない色は、引き直した線の残り
    if (t.n > 40) return;
    let best = 65;
    for (const [q, hex] of mark) if (q !== j && apart(hex, c) < best) { best = apart(hex, c); into[j] = q; }
    // 線と、広い色の混ざりで説明できるものも、線のにじみの残り
    if (into[j] === j) for (const [q, hex] of mark) thick.forEach((g, b) => {
      if (q === j || b === j || g.n < 4000) return;
      const o = colors[b], v = hex.map((e, i) => e - o[i]), d = c.map((e, i) => e - o[i]), l = v[0] ** 2 + v[1] ** 2 + v[2] ** 2, u = (d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / l;
      const off = Math.hypot(...d.map((e, i) => e - u * v[i]));
      if (u > 0.3 && u < 1.1 && off < Math.min(26, best)) { best = off; into[j] = q; }
    });
  });
  // 線のにじみの残りとしてまとめた色
  const rest = into.map((q, j) => (q === j ? 0 : 1));
  // 決め直したら同じ色になったものを、1つにまとめる
  colors.forEach((c, j) => {
    if (into[j] !== j) return;
    const q = colors.findIndex((e, i) => i < j && into[i] === i && used[i] && apart(e, c) < 14);
    if (q >= 0) into[j] = q;
  });
  for (let r = 0; r < 3; r++) into.forEach((q, j) => { into[j] = into[q]; });
  for (let i = 0; i < label.length; i++) if (label[i] >= 0 && into[label[i]] !== label[i]) { moved[i] = rest[label[i]]; label[i] = into[label[i]]; }
  tidy(into);
  return sound;
};
