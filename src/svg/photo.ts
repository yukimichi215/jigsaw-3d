import { lab as toLab, toHex, type RGB } from '../core/color.ts';
import { area, thin } from '../core/geom.ts';
import type { Ring } from '../core/types.ts';
import { differs, faded, hairlines, misfit, settle, tinted } from './settle.ts';
import { apart, redraw, strokes } from './lines.ts';
import { trueColors } from './exact.ts';
import { refill, solids } from './solid.ts';
import { traceAlpha } from './trace.ts';
import { ImportError, type Imported, type RawShape } from './import.ts';

/** 色の数の上限と、処理する大きさ（長いほうの画素数）。150mmの板で1画素が約0.1mmになる */
const COLORS = 12, PHOTO_COLORS = 6, TONED_COLORS = 8, SIZE = 1400;

const LINEAR = Float32Array.from({ length: 256 }, (_, i) => (i / 255 <= 0.04045 ? i / 255 / 12.92 : ((i / 255 + 0.055) / 1.055) ** 2.4));

/** 画素を、人の見え方に近い色（OKLab）に直したもの */
interface Pixels { w: number; h: number; rgb: Uint8ClampedArray; lab: Float32Array; solid: Uint8Array }

const read = (bmp: ImageBitmap, blur: number): Pixels => {
  // 小さい画像は広げてから調べる。1画素の線も、輪郭をなぞれる太さになる
  const k = Math.min(4, SIZE / Math.max(bmp.width, bmp.height));
  const w = Math.max(2, Math.round(bmp.width * k)), h = Math.max(2, Math.round(bmp.height * k));
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h }).getContext('2d', { willReadFrequently: true })!;
  c.imageSmoothingQuality = 'high';
  if (blur) c.filter = `blur(${blur}px)`;
  c.drawImage(bmp, 0, 0, w, h);
  const rgb = c.getImageData(0, 0, w, h).data, n = w * h, lab = new Float32Array(n * 3), solid = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const r = LINEAR[rgb[4 * i]], g = LINEAR[rgb[4 * i + 1]], b = LINEAR[rgb[4 * i + 2]];
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    lab[3 * i] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    lab[3 * i + 1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    lab[3 * i + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    solid[i] = rgb[4 * i + 3] > 127 ? 1 : 0;
  }
  return { w, h, rgb, lab, solid };
};

/** 画像を、元の大きさのまま読む */
const exactly = (bmp: ImageBitmap) => {
  const { width: w, height: h } = bmp, c = Object.assign(document.createElement('canvas'), { width: w, height: h }).getContext('2d', { willReadFrequently: true })!;
  c.drawImage(bmp, 0, 0);
  return { w, h, rgb: c.getImageData(0, 0, w, h).data };
};
const toRgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as RGB;

/** 境目の位置が細かくわかっているときの、点を間引いてよいずれ（画素） */
const FINE = 0.17;
/** 濃さ（0〜1）の境目0.5をなぞり、見た目に影響しない範囲で点を間引く。小さなごみも除く */
const outline = (alpha: Float32Array, w: number, h: number, fine = false): Ring[] => {
  const img = new ImageData(w, h);
  for (let i = 0; i < alpha.length; i++) img.data[4 * i + 3] = Math.round(Math.min(1, Math.max(0, alpha[i])) * 255);
  return traceAlpha(img, fine ? FINE : undefined).map((r) => thin([...r, r[0], r[1]], fine ? FINE : 0.25).slice(0, -2)).filter((r) => r.length >= 6 && Math.abs(area(r)) > 8);
};

/** まわりとほとんど同じ色の画素。輪郭のぼけた画素は含まない */
const flatPixels = ({ w, h, lab, solid }: Pixels): Uint8Array => {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!solid[i]) continue;
    let ok = 1;
    for (let v = -1; v <= 1 && ok; v++) for (let u = -1; u <= 1; u++) {
      const X = x + u, Y = y + v;
      if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
      const j = Y * w + X;
      if (Math.abs(lab[3 * i] - lab[3 * j]) + Math.abs(lab[3 * i + 1] - lab[3 * j + 1]) + Math.abs(lab[3 * i + 2] - lab[3 * j + 2]) > 0.035) { ok = 0; break; }
    }
    out[i] = ok;
  }
  return out;
};

const quantile = (list: number[], q: number) => (list.length ? list.sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))] : 0);

/** 値がいくつかの決まった段に分かれていて、途中の値がほとんどないか。影のように少しずつ変わるものは含まない */
const stepped = (grid: Float32Array): boolean => {
  const v = [...grid].sort((a, b) => a - b), sets: number[][] = [];
  v.forEach((x, i) => { if (i && x - v[i - 1] < 0.012) sets.at(-1)!.push(x); else sets.push([x]); });
  const real = sets.filter((s) => s.length > v.length * 0.02 && s[Math.floor(s.length * 0.95)] - s[Math.floor(s.length * 0.05)] < 0.015);
  return real.length > 1 && real.reduce((s, r) => s + r.length, 0) > v.length * 0.85;
};

/** 線画の中の、紙でも線でもない色を「塗ってある」とみなす広さ（画素の数）。できあがりで約0.5平方mm */
const TINT = 45;

/**
 * 白い紙に黒っぽい線の絵なら、紙と線の2色として読み取る。線画でなければ null。
 * 紙の明るさは場所ごとに求めるので、写真に撮った手描きの絵の影にも強い。
 */
const lineArt = (p: Pixels, flat: Uint8Array, k: number): { shapes: RawShape[]; odd: boolean; clean: boolean } | 'spots' | null => {
  const { w, h, lab, rgb, solid } = p, n = w * h;
  let some = 0, vivid = 0;
  const light: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!solid[i]) continue;
    some++;
    if (Math.hypot(lab[3 * i + 1], lab[3 * i + 2]) > 0.06) vivid++;
    if (i % 37 === 0) light.push(lab[3 * i]);
  }
  if (some < n * 0.98 || vivid > n * 0.01) return null;
  const paper = quantile(light, 0.8);
  if (paper < 0.6) return null;
  // 紙の明るさの地図
  const B = Math.ceil(Math.max(w, h) / 24), gw = Math.ceil(w / B), gh = Math.ceil(h / B), grid = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    const list: number[] = [];
    for (let y = gy * B; y < Math.min(h, (gy + 1) * B); y += 3) for (let x = gx * B; x < Math.min(w, (gx + 1) * B); x += 3) list.push(lab[3 * (y * w + x)]);
    const v = quantile(list, 0.85);
    grid[gy * gw + gx] = v < paper - 0.3 ? paper : v;
  }
  // 紙の明るさがどこも同じなら、写真に撮ったものではなく、パソコンで描いた絵。紙の色を1つに決めてよい
  const clean = grid.filter((v) => Math.abs(v - paper) < 0.015).length > grid.length * 0.9;
  if (clean) grid.fill(paper);
  // 明るさが2段以上にはっきり分かれているなら、紙の影ではなく、背景に別の色が塗られている
  else if (stepped(grid)) return 'spots';
  const at = (gx: number, gy: number) => grid[Math.min(gh - 1, Math.max(0, gy)) * gw + Math.min(gw - 1, Math.max(0, gx))];
  const depth = new Float32Array(n), dark: number[] = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const fx = x / B - 0.5, fy = y / B - 0.5, gx = Math.floor(fx), gy = Math.floor(fy), u = fx - gx, v = fy - gy, i = y * w + x;
    const bg = (at(gx, gy) * (1 - u) + at(gx + 1, gy) * u) * (1 - v) + (at(gx, gy + 1) * (1 - u) + at(gx + 1, gy + 1) * u) * v;
    depth[i] = bg - lab[3 * i];
    if (depth[i] > 0.15) dark.push(depth[i]);
  }
  if (dark.length < n * 0.0003 || dark.length > n * 0.4) return null;
  const full = quantile(dark, 0.9);
  if (full < 0.3) return null;
  // 広く塗られた中間の濃さがあれば、線画ではなく濃淡のある絵として扱う
  const deep = quantile(dark, 0.97);
  let mid = 0;
  const ink = [0, 0, 0, 0], sheet = [0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    const r = depth[i] / full;
    if (flat[i] && r > 0.2 && r < 0.7) mid++;
    const s = depth[i] >= deep ? ink : r < 0.1 ? sheet : null;
    if (s) { for (let j = 0; j < 3; j++) s[j] += rgb[4 * i + j]; s[3]++; }
  }
  if (mid > n * 0.01) return null;
  const tone = (s: number[]) => toLab(toHex([0, 1, 2].map((j) => s[j] / s[3]) as RGB));
  // 紙でも線でもない色が少しでも塗られていれば、線画ではなく色つきの絵として扱う。2色にすると、その色や形がなくなってしまう
  let odd = false;
  if (ink[3] && sheet[3]) {
    const two = [tone(sheet), tone(ink)], far = (i: number, m: RGB) => Math.hypot(lab[3 * i] - m[0], lab[3 * i + 1] - m[1], lab[3 * i + 2] - m[2]);
    const spot = (test: (i: number) => boolean, d: number) => {
      const on = Uint8Array.from({ length: n }, (_, i) => (test(i) ? 1 : 0));
      let c = 0;
      for (const v of d > 0 ? shrink(on, w, h, d) : on) c += v;
      return c;
    };
    if (clean) {
      if (spot((i) => !!flat[i] && far(i, two[0]) > 0.035 && far(i, two[1]) > 0.1, Math.round(k) - 1) > TINT) return 'spots';
      if (spot((i) => unmixed(lab, i, two) > 0.05, 1) > TINT) return 'spots';
      // ほかの線よりはっきり薄い線。画像の画素が足りないほど細い線は、同じ色でも薄く見えるので、除いて考える
      if (!hairlines(Int8Array.from(depth, (d) => (d / full > 0.4 ? 1 : 0)), w, h)) {
        const peak = widest(depth, w, h, Math.ceil(2 * k));
        if (spot((i) => depth[i] / full > 0.15 && peak[i] / full < 0.72, 1) > TINT * 2) return 'spots';
      }
    } else odd = spot((i) => unmixed(lab, i, two) > 0.08, 3) > TINT * 5;
  }
  const alpha = new Float32Array(n);
  for (let i = 0; i < n; i++) alpha[i] = 0.5 + (depth[i] / full - 0.4) * 1.2;
  const rings = outline(alpha, w, h);
  if (!rings.length) return null;
  const hex = (s: number[]) => toHex([0, 1, 2].map((j) => s[j] / s[3]) as RGB);
  const white = clean ? Math.min(sheet[0], sheet[1], sheet[2]) > 249 * sheet[3] : paper > 0.93, tint = ink[3] ? tone(ink) : [0, 0, 0];
  return { odd, clean, shapes: [
    { rings: [[0, 0, w, 0, w, h, 0, h]], rule: 'nonzero', hex: white ? '#ffffff' : hex(sheet) },
    { rings, rule: 'evenodd', hex: ink[3] && (ink[0] + ink[1] + ink[2] > 330 * ink[3] || (clean && Math.hypot(tint[1], tint[2]) > 0.012)) ? hex(ink) : '#111111' },
  ] };
};

/** 印の付いた範囲を、ふちから d 画素ずつ狭める */
const shrink = (on: Uint8Array, w: number, h: number, d: number): Uint8Array => {
  let a = on;
  for (const [step, size] of [[1, w], [w, h]]) {
    const out = new Uint8Array(a.length);
    for (let i = 0; i < a.length; i++) {
      const at = step === 1 ? i % w : Math.floor(i / w);
      let ok = 1;
      for (let q = Math.max(-d, -at); q <= d && at + q < size; q++) if (!a[i + q * step]) { ok = 0; break; }
      out[i] = ok;
    }
    a = out;
  }
  return a;
};

/** 画素ごとに、上下左右 d 画素の四角の中でいちばん大きい値 */
const widest = (v: Float32Array, w: number, h: number, d: number): Float32Array => {
  let a = v;
  for (const [step, size] of [[1, w], [w, h]]) {
    const out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) {
      const at = step === 1 ? i % w : Math.floor(i / w);
      let m = -Infinity;
      for (let q = Math.max(-d, -at); q <= d && at + q < size; q++) m = Math.max(m, a[i + q * step]);
      out[i] = m;
    }
    a = out;
  }
  return a;
};

/** 画素の色が、代表の色どうしを混ぜた色（輪郭のぼけ）からどれだけ離れているか */
const unmixed = (lab: Float32Array, i: number, mean: RGB[]): number => {
  const x = lab[3 * i], y = lab[3 * i + 1], z = lab[3 * i + 2];
  let best = Infinity;
  for (let a = 0; a < mean.length; a++) for (let b = a; b < mean.length; b++) {
    const p = mean[a], q = mean[b], dx = q[0] - p[0], dy = q[1] - p[1], dz = q[2] - p[2], l = dx * dx + dy * dy + dz * dz;
    const t = l ? Math.min(1, Math.max(0, ((x - p[0]) * dx + (y - p[1]) * dy + (z - p[2]) * dz) / l)) : 0;
    best = Math.min(best, (x - p[0] - t * dx) ** 2 + (y - p[1] - t * dy) ** 2 + (z - p[2] - t * dz) ** 2);
  }
  return Math.sqrt(best);
};

/**
 * 代表の色を決める。輪郭のぼけた画素を外して数えるので、中間の色が混ざらない。
 * 画素の判定は、絵にある色を全部使って行い、上限の色数にまとめるのは最後にする（gather）。
 * 先に色をまとめると、消えた色と輪郭線の境目が、無関係な色に見えてしまう。
 */
const palette = ({ w, h, lab, solid }: Pixels, flat: Uint8Array, photo: boolean, apart: number, k: number, limit: number, sparse = false): RGB[] => {
  const room = limit + (photo ? 2 : 4);
  const n = w * h, at = (i: number): RGB => [lab[3 * i], lab[3 * i + 1], lab[3 * i + 2]];
  const dist = (i: number, m: RGB) => Math.sqrt((lab[3 * i] - m[0]) ** 2 + (lab[3 * i + 1] - m[1]) ** 2 + (lab[3 * i + 2] - m[2]) ** 2);
  // 小さい画像を広げると、境目のぼけの途中にも平らに見える画素ができる。まわりまで平らな画素だけを数える
  const deep = Math.round(k) - 1, use = photo ? solid : deep > 0 ? shrink(flat, w, h, deep) : flat;
  let total = 0;
  for (let i = 0; i < n; i++) total += use[i];
  const step = Math.max(1, Math.floor(total / 80000)), pick: number[] = [];
  for (let i = 0, q = 0; i < n; i++) if (use[i] && q++ % step === 0) pick.push(i);
  if (!pick.length) for (let i = 0; i < n; i += 50) if (solid[i]) pick.push(i);
  let mean: RGB[] = [at(pick[pick.length >> 1])];
  while (mean.length < room) {
    let best = -1, bi = 0;
    for (const i of pick) { const q = Math.min(...mean.map((m) => dist(i, m))); if (q > best) { best = q; bi = i; } }
    if (best < (photo ? 0.05 : 0.035)) break;
    mean.push(at(bi));
  }
  let size = mean.map(() => 0);
  const refine = () => {
    const sum = mean.map(() => [0, 0, 0, 0]);
    for (const i of pick) {
      let k = 0, b = Infinity;
      mean.forEach((m, j) => { const q = dist(i, m); if (q < b) { b = q; k = j; } });
      sum[k][0] += lab[3 * i]; sum[k][1] += lab[3 * i + 1]; sum[k][2] += lab[3 * i + 2]; sum[k][3]++;
    }
    mean = mean.map((m, j) => (sum[j][3] ? [sum[j][0] / sum[j][3], sum[j][1] / sum[j][3], sum[j][2] / sum[j][3]] : m));
    size = sum.map((s) => s[3] / pick.length);
    const keep = size.map((s) => s > (photo ? 0.004 : sparse ? 0.00002 : 0.00006));
    mean = mean.filter((_, j) => keep[j]);
    size = size.filter((_, j) => keep[j]);
  };
  for (let r = 0; r < 10; r++) refine();
  // 似た色どうしを、広いほうへまとめる
  let live = new Set<number>();
  const join = (enough: (d: number) => boolean) => {
    for (;;) {
      let bi = -1, bj = -1, bd = Infinity;
      for (const i of live) for (const j of live) {
        if (j <= i) continue;
        const d = Math.hypot(mean[i][0] - mean[j][0], mean[i][1] - mean[j][1], mean[i][2] - mean[j][2]);
        // 暗い色どうしの差は、目には見えにくい
        const e = mean[i][0] + mean[j][0] < 0.6 ? d * 0.6 : d;
        if (e < bd) { bd = e; bi = i; bj = j; }
      }
      if (bi < 0 || enough(bd)) return;
      const drop = size[bi] < size[bj] ? bi : bj, keep = drop === bi ? bj : bi;
      size[keep] += size[drop];
      live.delete(drop);
    }
  };
  const start = () => { live = new Set(mean.map((_, j) => j)); };
  /** 見分けにくい色どうしを、1色にしてしまう */
  const tidy = () => {
    start();
    join((d) => d > apart);
    const real = [...live];
    mean = real.map((j) => mean[j]);
    size = real.map((j) => size[j]);
    start();
  };
  tidy();
  // どの代表とも遠い細い線（ぼけていて、上では数えていない）の色を足す
  if (!photo) for (let r = 0; r < 3 && mean.length < room; r++) {
    const far: [number, number][] = [], arms = [2, Math.max(2, Math.round(k * 1.5)), Math.max(2, Math.round(k * 2.5))], rim = arms[2];
    for (let y = rim; y < h - rim; y++) for (let x = rim; x < w - rim; x++) {
      const i = y * w + x;
      if (use[i] || !solid[i]) continue;
      const q = unmixed(lab, i, mean);
      if (q < 0.085) continue;
      // 線の芯だけを数える。両側のどちらよりも、濃いか薄い画素
      const L = lab[3 * i];
      if (arms.some((a) => [1, w, w + 1, w - 1].some((d) => (L - lab[3 * (i - a * d)]) * (L - lab[3 * (i + a * d)]) > 0.004))) far.push([q, i]);
    }
    if (far.length < n * 0.0003) break;
    const top = far.sort((a, b) => b[0] - a[0]).slice(0, Math.ceil(far.length * 0.2)).map((f) => at(f[1]));
    mean.push([0, 1, 2].map((j) => top.reduce((s, t) => s + t[j], 0) / top.length) as RGB);
    size.push(far.length / n);
  }
  tidy();
  return mean;
};

/** 使っている色が上限を超えていれば、似た色どうしを広いほうへまとめる。戻り値は色ごとのまとめ先 */
const gather = (mean: RGB[], area: number[], limit: number): number[] => {
  const to = mean.map((_, j) => j), size = area.slice(), live = new Set(to.filter((j) => size[j]));
  while (live.size > limit) {
    let bi = -1, bj = -1, bd = Infinity;
    for (const i of live) for (const j of live) {
      if (j <= i) continue;
      const d = Math.hypot(mean[i][0] - mean[j][0], mean[i][1] - mean[j][1], mean[i][2] - mean[j][2]) * (mean[i][0] + mean[j][0] < 0.6 ? 0.6 : 1);
      if (d < bd) { bd = d; bi = i; bj = j; }
    }
    const drop = size[bi] < size[bj] ? bi : bj, keep = drop === bi ? bj : bi;
    size[keep] += size[drop];
    live.delete(drop);
    to.forEach((t, k) => { if (t === drop) to[k] = keep; });
  }
  return to;
};

/** なめらかに濃さが変わる塗りがあるとみなす、段の境目の広さ（画素の数） */
const SHADE = 480;
/**
 * 色が分かれる境目に、段差がなく、なめらかにつながっているところがあるかを調べる。
 * toned は、それが境目の大半をしめる絵。shade は、一部にだけ、なめらかに濃さが変わる塗りがある絵
 */
const smooth = ({ w, h, lab }: Pixels, flat: Uint8Array, mean: RGB[]): { toned: boolean; shade: boolean } => {
  const gap = 4, near = (i: number) => {
    let k = 0, b = Infinity;
    mean.forEach((m, j) => { const q = Math.hypot(lab[3 * i] - m[0], lab[3 * i + 1] - m[1], lab[3 * i + 2] - m[2]); if (q < b) { b = q; k = j; } });
    return k;
  };
  let soft = 0, all = 0;
  const own = mean.map(() => [0, 0]), pair = mean.map(() => mean.map(() => 0));
  for (let y = gap; y < h; y += gap) for (let x = gap; x < w; x += gap) {
    const i = y * w + x;
    if (!flat[i]) continue;
    const me = near(i);
    own[me][0] += Math.hypot(...mean[me].map((v, c) => v - lab[3 * i + c])); own[me][1]++;
    for (const s of [1, w]) {
      const j = i - gap * s, on = i + 3 * gap * s, back = j - 3 * gap * s;
      if (!flat[j]) continue;
      const you = near(j);
      // 淡い色どうしの境目では、にじみの細い帯が別の色に数えられることがある。両側に幅がある境目だけを見る
      if (you !== me && (back < 0 || on >= w * h || near(on) !== me || near(back) !== you)) continue;
      // 黒と紺のような暗い色どうしは、JPEGの乱れだけでも境目があいまいになるので数えない
      if (you === me || (mean[me][0] < 0.4 && mean[you][0] < 0.4)) continue;
      all++;
      if (Math.hypot(lab[3 * i] - lab[3 * j], lab[3 * i + 1] - lab[3 * j + 1], lab[3 * i + 2] - lab[3 * j + 2]) < 0.02) { soft++; pair[me][you]++; }
    }
  }
  // 濃さがなめらかに変わる塗りを段に分けると、段の中の画素も代表の色から少しずつずれている。
  // JPEGの乱れでつながって見えるだけの色どうしは、ずれが小さい
  const uneven = own.map(([a, b]) => a > b * 0.007), shade = pair.reduce((s, l, a) => s + l.reduce((t, v, b) => t + (uneven[a] && uneven[b] ? v : 0), 0), 0);
  return { toned: soft > w * h * 3e-4 && soft > all * 0.5, shade: shade * gap * gap > SHADE };
};

/** すべての画素に、代表の色の番号を付ける */
const classify = ({ w, h, lab, solid }: Pixels, flat: Uint8Array, mean: RGB[], photo: boolean): Int8Array => {
  const n = w * h, label = new Int8Array(n).fill(-1);
  const dist = (i: number, m: RGB) => (lab[3 * i] - m[0]) ** 2 + (lab[3 * i + 1] - m[1]) ** 2 + (lab[3 * i + 2] - m[2]) ** 2;
  const near = (i: number) => { let k = -1, b = Infinity; mean.forEach((m, j) => { const q = dist(i, m); if (q < b) { b = q; k = j; } }); return k; };
  for (let i = 0; i < n; i++) if (solid[i] && (photo || flat[i])) label[i] = near(i);
  if (photo) return label;
  // 境目のぼけた画素は、すぐ近くにある色のどちらかに寄せる。こうしないと、境目に中間の色の筋ができる
  const out = label.slice(), odd: number[] = [], strength = new Float32Array(n), sides = new Map<number, number[]>();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!solid[i] || flat[i]) continue;
    let mask = 0;
    for (let v = Math.max(-3, -y); v <= 3 && y + v < h; v++) for (let u = Math.max(-3, -x); u <= 3 && x + u < w; u++) {
      const l = label[i + v * w + u];
      if (l >= 0) mask |= 1 << l;
    }
    const list = mean.map((_, j) => j).filter((j) => mask & (1 << j));
    if (!list.length) { out[i] = near(i); strength[i] = 1e-3; continue; }
    out[i] = list.reduce((a, b) => (dist(i, mean[b]) < dist(i, mean[a]) ? b : a));
    if (unmixed(lab, i, list.map((j) => mean[j])) < 0.06) continue;
    strength[i] = Math.sqrt(dist(i, mean[out[i]]));
    sides.set(i, list);
    odd.push(i);
  }
  // 残りは細い線。まず、つながった1本が「背景と、ある1色の混ざり」だけで説明できるかを調べる。
  // 説明できる色のうち背景にいちばん近いものが、その線の色（黒い線がぼけて灰色に見えても、黒と判断できる）
  // 両側の色の中間にある画素は、線ではなく、塗りの境目のにじみ。線なら、明るさか色みが両側のどちらからも同じ向きに外れる
  const ridge = (i: number) => {
    const x = i % w, y = (i - x) / w;
    for (const [u, v] of [[1, 0], [0, 1], [1, 1], [1, -1]]) for (let k = 2; k <= 4; k++) {
      if (x < k || y < k || x + k >= w || y + k >= h) continue;
      const a = i - (v * w + u) * k, b = i + (v * w + u) * k;
      for (let c = 0; c < 3; c++) if ((lab[3 * i + c] - lab[3 * a + c]) * (lab[3 * i + c] - lab[3 * b + c]) > (c ? 0.0012 : 0.004)) return true;
    }
    return false;
  };
  const group = new Int32Array(n), done = new Set<number>();
  const reach = (i: number, p: RGB) => { let r = Infinity; for (const j of sides.get(i)!) r = Math.min(r, unmixed(lab, i, [mean[j], p])); return r; };
  odd.forEach((s, g) => {
    if (group[s]) return;
    const list = [s];
    group[s] = g + 1;
    for (let k = 0; k < list.length; k++) {
      const i = list[k], x = i % w;
      for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) {
        const j = i + v * w + u;
        if (x + u < 0 || x + u >= w || j < 0 || j >= n || group[j] || !sides.has(j)) continue;
        group[j] = g + 1;
        list.push(j);
      }
    }
    const peak = list.reduce((m, i) => Math.max(m, strength[i]), 0), core = list.filter((i) => strength[i] > peak * 0.4);
    const some = core.filter((_, k) => k % Math.ceil(core.length / 400) === 0), bg = mean[sides.get(core[0])![0]];
    // まわりの色とほとんど変わらない画素の集まりも、輪郭のわずかなむらで、線ではない
    if (peak < 0.15 || some.filter(ridge).length < some.length * 0.4) { for (const i of list) done.add(i); return; }
    const fit = mean.map((p, j) => ({ j, d: Math.hypot(p[0] - bg[0], p[1] - bg[1], p[2] - bg[2]), ok: some.filter((i) => reach(i, p) < 0.06).length / some.length }))
      .filter((q) => q.ok > 0.93).sort((a, b) => a.d - b.d)[0];
    if (!fit) return;
    for (const i of list) {
      done.add(i);
      // 背景よりこの色に近い画素だけを線にする
      const b = mean[out[i]], p = mean[fit.j], l = (p[0] - b[0]) ** 2 + (p[1] - b[1]) ** 2 + (p[2] - b[2]) ** 2;
      const t = l ? ((lab[3 * i] - b[0]) * (p[0] - b[0]) + (lab[3 * i + 1] - b[1]) * (p[1] - b[1]) + (lab[3 * i + 2] - b[2]) * (p[2] - b[2])) / l : 0;
      if (t > 0.3 || strength[i] > peak * 0.45) out[i] = fit.j;
    }
  });
  // 色のちがう線が交わっているところは、近所の同じ系統でいちばんはっきりした画素の色にそろえる
  const R = 8;
  for (const i of odd) {
    if (done.has(i)) continue;
    const x = i % w, y = (i - x) / w, bg = sides.get(i)!.map((j) => mean[j]);
    let e = i;
    for (let v = Math.max(-R, -y); v <= R && y + v < h; v++) for (let u = Math.max(-R, -x); u <= R && x + u < w; u++) {
      const j = i + v * w + u;
      if (strength[j] <= strength[e] || strength[j] < 0.05) continue;
      const c: RGB = [lab[3 * j], lab[3 * j + 1], lab[3 * j + 2]];
      if (bg.some((q) => unmixed(lab, i, [q, c]) < 0.05)) e = j;
    }
    if (strength[i] <= strength[e] * 0.45) continue;
    let best = Infinity;
    mean.forEach((p, j) => { const q = (sides.has(e) ? reach(e, p) : Math.sqrt(dist(e, p))) + 0.25 * Math.sqrt(dist(e, p)); if (q < best) { best = q; out[i] = j; } });
  }
  return out;
};

/** 濃さがなめらかに変わる所の、色の境目のざらつきをならす。輪郭や線の近くは、ぼかすと消えるので触らない */
const calm = (label: Int8Array, flat: Uint8Array, soft: Float32Array, mean: RGB[], w: number, h: number) => {
  const R = 10, near = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) for (let x = 0, row = 0; x < w; x++) {
    row += flat[y * w + x] ? 0 : 1;
    near[(y + 1) * (w + 1) + x + 1] = near[y * (w + 1) + x + 1] + row;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const x0 = Math.max(0, x - R), x1 = Math.min(w, x + R + 1), y0 = Math.max(0, y - R), y1 = Math.min(h, y + R + 1), i = y * w + x;
    // ざらつきのある写真では、平らな所にも外れた画素が少し混ざる
    const edge = near[y1 * (w + 1) + x1] - near[y0 * (w + 1) + x1] - near[y1 * (w + 1) + x0] + near[y0 * (w + 1) + x0];
    if (label[i] < 0 || edge > (x1 - x0) * (y1 - y0) * 0.02) continue;
    let best = Infinity;
    mean.forEach((m, j) => { const d = (soft[3 * i] - m[0]) ** 2 + (soft[3 * i + 1] - m[1]) ** 2 + (soft[3 * i + 2] - m[2]) ** 2; if (d < best) { best = d; label[i] = j; } });
  }
};

/** 印刷に出ない小さな点を、まわりでいちばん多い色に変える。戻り値は変えた画素の割合 */
const despeckle = (label: Int8Array, w: number, h: number, min: number, mean?: RGB[]): number => {
  // はっきりした絵では、細い斜めの線が角だけでつながっていることがあるので、ななめのとなりも、ひと続きに数える
  const slant = mean ? [-w - 1, 1 - w, w - 1, w + 1] : [];
  const n = w * h, seen = new Uint8Array(n), stack = new Int32Array(n);
  let changed = 0;
  for (let s = 0; s < n; s++) {
    if (seen[s] || label[s] < 0) continue;
    const c = label[s], votes = new Map<number, number>();
    let len = 1;
    stack[0] = s;
    seen[s] = 1;
    for (let k = 0; k < len; k++) {
      const i = stack[k], x = i % w;
      for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= n) continue;
        if (label[j] !== c) votes.set(label[j], (votes.get(label[j]) ?? 0) + 1);
        else if (!seen[j]) { seen[j] = 1; stack[len++] = j; }
      }
      for (const d of slant) {
        const j = i + d;
        if (j >= 0 && j < n && Math.abs((j % w) - x) === 1 && !seen[j] && label[j] === c) { seen[j] = 1; stack[len++] = j; }
      }
    }
    if (len >= (mean ? 360 : min) || !votes.size) continue;
    const to = [...votes].sort((a, b) => b[1] - a[1])[0][0];
    // 見分けにくいほど近い色の斑点は、JPEGのざらつきなので、大きめのものまで消す
    if (len >= min && (to < 0 || Math.hypot(...mean![c].map((v, j) => v - mean![to][j])) > 0.08)) continue;
    for (let k = 0; k < len; k++) label[stack[k]] = to;
    changed += len;
  }
  return changed / n;
};

/** 細い所だけの色を、にじみの残りとみなす広さ（画素の数）。できあがりで約3平方mm */
const SPECK = 260;
/** 絵のどこにも太い所（5×5画素）がなく、合わせてもごくわずかな色は、にじみの残りなので、となりの色へ変える */
const dust = (label: Int8Array, w: number, h: number, colors: number) => {
  const at: number[][] = Array.from({ length: colors }, () => []), n = w * h;
  for (let i = 0; i < n; i++) if (label[i] >= 0 && at[label[i]].length <= SPECK) at[label[i]].push(i);
  at.forEach((list, c) => {
    if (!list.length || list.length > SPECK) return;
    const same = (i: number) => {
      const x = i % w, y = (i - x) / w;
      if (x < 2 || y < 2 || x > w - 3 || y > h - 3) return false;
      for (let v = -2; v <= 2; v++) for (let u = -2; u <= 2; u++) if (label[i + v * w + u] !== c) return false;
      return true;
    };
    if (list.some(same)) return;
    for (let left = list; left.length;) {
      const rest: number[] = [];
      for (const i of left) {
        const votes = new Map<number, number>(), x = i % w;
        for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) if (j >= 0 && j < n && label[j] >= 0 && label[j] !== c) votes.set(label[j], (votes.get(label[j]) ?? 0) + 1);
        if (votes.size) label[i] = [...votes].sort((a, b) => b[1] - a[1])[0][0]; else rest.push(i);
      }
      if (rest.length === left.length) break;
      left = rest;
    }
  });
};

/** 図形を、元の画像と同じ大きさに描いてみる */
const paint = (shapes: RawShape[], w: number, h: number): Uint8ClampedArray => {
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h }).getContext('2d', { willReadFrequently: true })!;
  for (const q of shapes) {
    c.beginPath();
    for (const r of q.rings) {
      for (let i = 0; i < r.length; i += 2) if (i) c.lineTo(r[i], r[i + 1]); else c.moveTo(r[i], r[i + 1]);
      c.closePath();
    }
    c.fillStyle = q.hex;
    c.fill(q.rule);
  }
  return c.getImageData(0, 0, w, h).data;
};

/** 消えた線とみなす、ひと続きの長さと、合わせた長さ（画素の数）。できあがりで約0.6mmと約2mm */
const GAP = 6, GAPS = 20;
/**
 * 元の画像にある細い線が、できあがりの図形から消えているところがあるか。
 * 取り込んだあとの色分けだけを見ると、先に消えた線は、はじめからなかったことになる。元の画像の側から線を探して比べる
 */
const missed = (rgb: Uint8ClampedArray, made: Uint8ClampedArray, w: number, h: number, jpeg: boolean): boolean => {
  const n = w * h, lost = new Uint8Array(n), R = 3;
  // 近くのできあがりに、両側の色 a、b のどちらからも線の色 o のほうへ寄った画素があるか
  const kept = (i: number, o: number, a: number, b: number, p: number, q: number) => {
    for (let v = -2; v <= 2; v++) for (let u = -2; u <= 2; u++) {
      const m = 4 * (i + v * w + u);
      let s = 0, t = 0;
      for (let c = 0; c < 3; c++) { s += (made[m + c] - rgb[a + c]) * (rgb[o + c] - rgb[a + c]); t += (made[m + c] - rgb[b + c]) * (rgb[o + c] - rgb[b + c]); }
      if (s > p * 0.3 && t > q * 0.3) return true;
    }
    return false;
  };
  for (let y = R; y < h - R; y++) for (let x = R; x < w - R; x++) {
    const i = y * w + x;
    for (const d of [1, w, w + 1, w - 1]) {
      const a = 4 * (i - R * d), b = 4 * (i + R * d), o = 4 * i;
      let p = 0, q = 0, e = 0;
      for (let c = 0; c < 3; c++) { const s = rgb[o + c] - rgb[a + c], t = rgb[o + c] - rgb[b + c]; p += s * s; q += t * t; e += s * t; }
      // 両側のどちらから見ても、同じ向きに色がちがう所が、細い線。塗りの境目のにじみは、両側の間の色なので向きが逆になる
      if (Math.min(p, q) < FAINT_LINE ** 2 || e < Math.sqrt(p * q) * 0.6) continue;
      // JPEGでは、色の境目に、明るさが同じで色みだけちがう帯が写る。これは線ではない
      const y = (v: Uint8ClampedArray) => 0.299 * v[o] + 0.587 * v[o + 1] + 0.114 * v[o + 2];
      if (jpeg && Math.hypot(rgb[o] - made[o], rgb[o + 1] - made[o + 1], rgb[o + 2] - made[o + 2]) < 90 && Math.abs(y(rgb) - y(made)) < 24) continue;
      if (!kept(i, o, a, b, p, q)) lost[i] = 1;
      break;
    }
  }
  let sum = 0;
  for (let s = 0; s < n; s++) {
    if (!lost[s]) continue;
    const list = [s];
    lost[s] = 0;
    let x0 = w, x1 = 0, y0 = h, y1 = 0;
    for (let q = 0; q < list.length; q++) {
      const i = list[q], x = i % w, y = (i - x) / w;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (const d of [-1, 1, -w, w, w + 1, w - 1, 1 - w, -1 - w]) if (lost[i + d]) { lost[i + d] = 0; list.push(i + d); }
    }
    const long = Math.hypot(x1 - x0, y1 - y0);
    if (long >= GAP) sum += long;
  }
  return sum >= (jpeg ? 1.5 : 1) * GAPS;
};
/** 線とみなす色の差（0〜441）。JPEGの乱れより大きく、目で見てわかる差 */
const FAINT_LINE = 45;

/** とても細い線があると知らせる、長さの合計（できあがりのmm） */
const HAIR = 8;

/** 写真や画像を、数色の図形に置き換える */
export const importPhoto = async (file: Blob): Promise<Imported> => {
  const bmp = await createImageBitmap(file).catch(() => {
    throw new ImportError('この画像は読めませんでした。PNGかJPEGで保存し直してから選んでください。');
  });
  // 画素が足りない絵は、線がぼやけていて元の色や形を読み取りきれない
  const long = Math.max(bmp.width, bmp.height);
  const small = long < 1000 ? [`小さめの画像（長いほうが${long}ドット）なので、細い線や文字が崩れたり、色が変わったりすることがあります。1000ドット以上の画像かSVGがあれば、そちらを選んでください。`] : [];
  try {
    let p = read(bmp, 0);
    const { w, h } = p, n = w * h;
    let some = 0, even = 0;
    for (const s of p.solid) some += s;
    if (some < n * 0.002) throw new ImportError('絵が入っていない画像です。別の画像を選んでください。');
    const jpeg = /jpe?g/.test(file.type), flat = flatPixels(p), frame: Imported['frame'] = [0, 0, w, h];
    // 細い線の本当の色は、広げる前の画素で調べる
    const q = Math.min(1, w / bmp.width), raw = q < 1 ? p : exactly(bmp), { fine, hair } = strokes(raw.rgb, raw.w, raw.h, jpeg), back = w / raw.w;
    let line = lineArt(p, flat, w / bmp.width);
    // 紙とも線ともちがう色の線があれば、2色にはまとめられない
    if (line && line !== 'spots' && line.clean && fine.some((f) => f.sure && (line as { shapes: RawShape[] }).shapes.every((s) => apart(f.hex, toRgb(s.hex)) > 60))) line = 'spots';
    if (line && line !== 'spots') {
      const gone = hair > HAIR || missed(p.rgb, paint(line.shapes, w, h), w, h, jpeg);
      return { shapes: line.shapes, frame, notes: [...small, '線画として、紙と線の2色で読み取りました。印刷できないほど細い線は、自動で太らせます。', ...(line.odd ? ['線のほかの色は、読み取っていません。必要なら、次の画面で塗ってください。'] : gone ? ['とても細い線があります。途切れや消えた線がないか、絵で確かめてください。'] : [])], ...(line.odd ? { doubt: 'differs' } : !line.clean ? { doubt: 'rough' } : gone ? { doubt: 'thin' } : small.length ? { doubt: 'small' } : {}) };
    }
    for (const f of flat) even += f;
    const photo = even < some * 0.7;
    // 写真は、細かなざらつきを先にならす
    if (photo) p = read(bmp, 3);
    const k = w / bmp.width;
    let mean = palette(p, flat, photo, photo ? 0.06 : 0.028, k, photo ? PHOTO_COLORS : COLORS, line === 'spots');
    // なめらかに濃さが変わる絵（白黒写真など）では、はっきりした境目のない所で色が分かれる。そのときは色を少なめに選び直す
    const slope = photo ? null : smooth(p, flat, mean), toned = photo || slope!.toned;
    if (toned && !photo) mean = palette(p, flat, photo, 0.06, k, TONED_COLORS);
    const blocks = toned ? [] : solids(raw.rgb, raw.w, raw.h, jpeg);
    // 色の近さから推しはかって塗り分ける。写真や、色が多すぎる絵、にじみの強い絵に使う
    const guess = () => {
      let exact: RGB[] | null = null, sound: Uint8Array | null = null;
      let label = classify(p, flat, mean, photo);
      if (!toned) {
        const sum = mean.map(() => [0, 0, 0, 0]), all = mean.map(() => 0);
        // 平らな画素がほとんどない細い線の色は、たまたま平らに見えた所の色に引きずられないよう、代表の色のまま渡す
        for (const l of label) if (l >= 0) all[l]++;
        for (let i = 0; i < n; i++) if (label[i] >= 0 && flat[i]) { const s = sum[label[i]]; for (let j = 0; j < 3; j++) s[j] += p.rgb[4 * i + j]; s[3]++; }
        const done = settle(label, p.rgb, w, h, k, mean.map((m, j) => (sum[j][3] > all[j] * 0.01 ? sum[j].slice(0, 3).map((v) => v / sum[j][3]) as RGB : fromLab(m))));
        label = done.label;
        exact = done.colors;
        mean = exact.map((c) => toLab(toHex(c)));
      }
      if (toned && !photo) calm(label, flat, read(bmp, 5).lab, mean, w, h);
      const lost = despeckle(label, w, h, photo ? 150 : toned ? 60 : Math.round(Math.min(60, 8 * k * k)), photo || toned ? undefined : mean);
      if (photo) despeckle(label, w, h, 150);
      if (!photo && !toned) dust(label, w, h, mean.length);
      // ほんの少ししか残っていない色が、別の色とほとんど見分けられないなら、にじみが残ったものとみてまとめる。
      // 水色の上の白い線のように、両どなりの間の色でない淡い線は、差が小さくても目に見えるので残す
      if (!photo && !toned) {
        const left = mean.map(() => 0), side = mean.map(() => mean.map(() => 0));
        for (const l of label) if (l >= 0) left[l]++;
        for (let i = w; i < n; i++) for (const j of [i - 1, i - w]) {
          const p = label[i], q = label[j];
          if (p !== q && p >= 0 && q >= 0) { side[p][q]++; side[q][p]++; }
        }
        const like = mean.map((m, c) => {
          let to = c, best = 0.08;
          const rim = side[c].reduce((s, v) => s + v, 0);
          if (left[c] < n * 0.006) mean.forEach((q, j) => {
            const d = Math.hypot(...q.map((v, t) => v - m[t])), between = side[c][j] > rim * 0.15 && mean.some((o, k) => {
              // もう片方のとなりの色へ寄った色かどうか
              if (k === j || k === c || side[c][k] < rim * 0.1 || m[0] > Math.max(o[0], q[0]) || m[0] < Math.min(o[0], q[0])) return false;
              const u = o.map((v, t) => v - q[t]), v = m.map((x, t) => x - q[t]);
              return u.reduce((s, x, t) => s + x * v[t], 0) > 0.6 * Math.hypot(...u) * d;
            });
            if (left[j] > left[c] * 5 && d < best && (between || (left[c] < n * 0.002 && (d < 0.035 || m[0] + q[0] < 0.9)))) { best = d; to = j; }
          });
          return to;
        });
        for (let i = 0; i < n; i++) if (label[i] >= 0) label[i] = like[label[i]];
      }
      if (!toned && exact) {
        refill(blocks, label, exact, p.rgb, w, h, back, raw.rgb, raw.w, COLORS);
        const before = label.slice(), colors = exact.slice();
        sound = redraw(fine, label, exact, p.rgb, w, h, back, raw.w, jpeg);
        if (sound) {
          // 細かすぎる絵では、引き直すと、かえって合わなくなることがある。そのときは元に戻す。
          // ぼかして比べるだけだと、灰色の線を黒い点の並びで表した色分けのほうが合って見えるので、塗りかえた画素を1つずつ比べて、はっきり近くなっていれば残す
          const used = new Set(label), fit = (l: Int8Array, c: RGB[]) => misfit(l, p.rgb, w, h, k, c);
          let was = 0, now = 0;
          label.forEach((l, i) => {
            const b = before[i];
            if (l < 0 || b < 0 || apart(colors[b], exact![l]) < 14) return;
            const rgb: RGB = [p.rgb[4 * i], p.rgb[4 * i + 1], p.rgb[4 * i + 2]];
            was += apart(rgb, colors[b]);
            now += apart(rgb, exact![l]);
          });
          const old = fit(before, colors), next = fit(label, exact);
          if (used.size - (used.has(-1) ? 1 : 0) > COLORS || (now > was && next > old) || (now > was * 0.5 && next > old * 1.1 + 150)) { label = before; exact = colors; sound = null; }
        }
        mean = exact.map((c) => toLab(toHex(c)));
      }
      return { label, exact, sound, lost, mean };
    };
    // まず、元の画像に残っている本当の色だけで塗り分けてみる。読み切れなければ推しはかる方法も試し、元の画像に近いほうを使う
    const pure = toned ? null : trueColors(blocks, fine, raw.rgb, raw.w, raw.h, p.rgb, p.solid, w, h, COLORS, jpeg);
    // 小さいJPEGは、本来の色のままの画素が少ないので、必ず両方を試す
    const well = pure && !(jpeg && long < 1000) && pure.odd < n * 0.0004 && !differs(pure.label, p.rgb, w, h, k, pure.colors, null, pure) && !faded(pure.label, w, h, pure.colors);
    const other = well ? null : guess();
    const best = !pure || (other && (pure.odd > n * 0.01 || misfit(pure.label, p.rgb, w, h, k, pure.colors, pure) > misfit(other.label, p.rgb, w, h, k, other.exact!))) ? other! : { label: pure.label, exact: pure.colors, sound: null, mean: pure.colors.map((c) => toLab(toHex(c))) };
    const { label, exact, sound } = best;
    const plain = label.slice();
    // 印刷に出ない小さな点を省く
    const lost = best === other ? other.lost : despeckle(label, w, h, Math.round(Math.min(60, 8 * k * k)), best.mean);
    mean = best.mean;
    // にじんだ画素の、もう片方の色とその割合。塗り直した画素には使わない
    const soft = pure && best !== other ? { side: pure.side, share: pure.share.map((s, i) => (label[i] === plain[i] ? s : 1)) } : null;
    const sum = mean.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < n; i++) if (label[i] >= 0 && (photo || flat[i])) { const s = sum[label[i]]; for (let j = 0; j < 3; j++) s[j] += p.rgb[4 * i + j]; s[3]++; }
    // 色は、まとめ先の色そのものを使う。混ぜると、どちらでもない色になる
    const area = mean.map(() => 0);
    for (const l of label) if (l >= 0) area[l]++;
    const to = gather(mean, area, photo ? PHOTO_COLORS : toned ? TONED_COLORS : COLORS);
    for (let i = 0; i < n; i++) if (label[i] >= 0) label[i] = to[label[i]];
    if (soft) soft.side = soft.side.map((l) => (l < 0 ? l : to[l]));
    const count = mean.map(() => 0);
    for (const l of label) if (l >= 0) count[l]++;
    const rgb = (j: number): RGB => (exact ? exact[j] : sum[j][3] ? [sum[j][0] / sum[j][3], sum[j][1] / sum[j][3], sum[j][2] / sum[j][3]] : fromLab(mean[j]));
    const shown = mean.map((_, j) => rgb(j)), odd = !toned && (differs(label, p.rgb, w, h, k, shown, sound, soft) || faded(label, w, h, shown) || tinted(label, p.rgb, w, h, shown)), slim = !toned && !odd && hairlines(label, w, h);
    // 広い色から順に「この色より手前の全部」を重ねるので、色の境目にすき間ができない
    const shapes: RawShape[] = [], alpha = new Float32Array(n), part = new Float32Array(soft ? n : 0);
    const order = mean.map((_, j) => j).filter((j) => count[j] > 0).sort((a, b) => count[b] - count[a]);
    if (!photo && order.length === 2) {
      // 2色だけなら、ぼけの度合いから境目を画素より細かく求める。細い線もなめらかにつながる
      const a = rgb(order[0]), b = rgb(order[1]), d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], l = d[0] ** 2 + d[1] ** 2 + d[2] ** 2;
      for (let i = 0; i < n; i++) {
        const t = ((p.rgb[4 * i] - a[0]) * d[0] + (p.rgb[4 * i + 1] - a[1]) * d[1] + (p.rgb[4 * i + 2] - a[2]) * d[2]) / l;
        alpha[i] = p.solid[i] ? 0.5 + (t - 0.4) * 1.2 : 0;
      }
      const all = Float32Array.from(p.solid);
      for (const [j, m] of [[order[0], all], [order[1], alpha]] as const) shapes.push({ rings: outline(m, w, h), rule: 'evenodd', hex: toHex(rgb(j)) });
    } else order.forEach((j, r) => {
      // この色より手前の画素を1、ほかを0として、3×3の重み（1 2 1）でならす。縦と横に分けて計算する
      const front = new Uint8Array(256);
      for (const f of order.slice(r)) front[f] = 1;
      const row = new Uint8Array(n);
      for (let y = 0; y < h; y++) {
        const o = y * w;
        let before = front[label[o] & 255], here = before;
        for (let x = 0; x < w; x++) {
          const after = x < w - 1 ? front[label[o + x + 1] & 255] : here;
          row[o + x] = before + 2 * here + after;
          before = here; here = after;
        }
      }
      for (let y = 0; y < h; y++) {
        const o = y * w, up = y ? o - w : o, down = y < h - 1 ? o + w : o;
        for (let x = 0; x < w; x++) alpha[o + x] = (row[up + x] + 2 * row[o + x] + row[down + x]) / 16;
      }
      if (soft) {
        // にじみの割合がわかっていれば、境目を画素より細かい位置に置く。つながり方は、画素ごとの色分けのまま変えない
        for (let i = 0; i < n; i++) {
          const s = soft.share[i], a = front[label[i] & 255];
          part[i] = s < 1 ? a * s + front[soft.side[i] & 255] * (1 - s) : a;
        }
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const i = y * w + x;
          if (alpha[i] === 0 || alpha[i] === 1) continue;
          const l = x ? 1 : 0, r = x < w - 1 ? 1 : 0, u = y ? w : 0, d = y < h - 1 ? w : 0;
          const v = (4 * part[i] + 2 * (part[i - l] + part[i + r] + part[i - u] + part[i + d]) + part[i - u - l] + part[i - u + r] + part[i + d - l] + part[i + d + r]) / 16;
          alpha[i] = alpha[i] > 0.5 ? Math.max(0.52, v) : alpha[i] < 0.5 ? Math.min(0.48, v) : v;
        }
      }
      // 網の目の丸い角につられて線が太らないよう、位置が細かくわかっているときは、間引きも控えめにする
      const rings = outline(alpha, w, h, !!soft);
      if (rings.length) shapes.push({ rings, rule: 'evenodd', hex: toHex(rgb(j)) });
    });
    const thin = slim || (!toned && !odd && (hair > HAIR || missed(p.rgb, paint(shapes, w, h), w, h, jpeg)));
    const notes = [toned ? `${photo ? '写真として' : '濃さがなめらかに変わる画像なので'}、{色数}色の絵に置き換えました。目や口、文字などの細かい部分は消えることがあります。絵を見て、足りないところは「絵を描く、塗る」で描き足してください。`
      : `画像を{色数}色の絵に置き換えました。${to.some((t, j) => t !== j) ? '色が多いので、似た色はまとめています。' : ''}${odd ? '元の絵と違って見えるところがあります。線の途切れ、余計な色、消えた線がないか、絵で確かめてください。' : slope?.shade ? '色がなめらかに変わる所は、段に分かれています。気になるところがないか、絵で確かめてください。' : thin ? 'とても細い線（15cmのパズルで約0.4mmより細い線）があります。途切れや色の変化がないか、絵で確かめてください。' : lost > 0.004 ? '印刷に出ない小さな点は省きました。消えたところがないか、絵で確かめてください。' : '仕上がりを絵で確かめてください。'}`];
    const doubt = toned ? 'rough' : odd ? 'differs' : slope?.shade ? 'rough' : small.length ? 'small' : thin ? 'thin' : to.some((t, j) => t !== j) ? 'rough' : null;
    return { shapes, frame, notes: [...small, ...notes], ...(doubt ? { doubt } : {}) };
  } finally { bmp.close(); }
};

const fromLab = ([L, a, b]: RGB): RGB => {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s]
    .map((v) => 255 * (v <= 0.0031308 ? 12.92 * Math.max(0, v) : 1.055 * Math.min(1, v) ** (1 / 2.4) - 0.055)) as RGB;
};
