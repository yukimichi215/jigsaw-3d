import { toHex, type RGB } from '../core/color.ts';
import { area, thin } from '../core/geom.ts';
import type { Ring } from '../core/types.ts';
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

/** 濃さ（0〜1）の境目0.5をなぞり、見た目に影響しない範囲で点を間引く。小さなごみも除く */
const outline = (alpha: Float32Array, w: number, h: number): Ring[] => {
  const img = new ImageData(w, h);
  for (let i = 0; i < alpha.length; i++) img.data[4 * i + 3] = Math.round(Math.min(1, Math.max(0, alpha[i])) * 255);
  return traceAlpha(img).map((r) => thin([...r, r[0], r[1]], 0.25).slice(0, -2)).filter((r) => r.length >= 6 && Math.abs(area(r)) > 8);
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

/**
 * 白い紙に黒っぽい線の絵なら、紙と線の2色として読み取る。線画でなければ null。
 * 紙の明るさは場所ごとに求めるので、写真に撮った手描きの絵の影にも強い。
 */
const lineArt = (p: Pixels, flat: Uint8Array): { shapes: RawShape[] } | null => {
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
  let mid = 0;
  const ink = [0, 0, 0, 0], sheet = [0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    const r = depth[i] / full;
    if (flat[i] && r > 0.2 && r < 0.7) mid++;
    const s = r > 0.85 ? ink : r < 0.1 ? sheet : null;
    if (s) { for (let j = 0; j < 3; j++) s[j] += rgb[4 * i + j]; s[3]++; }
  }
  if (mid > n * 0.01) return null;
  const alpha = new Float32Array(n);
  for (let i = 0; i < n; i++) alpha[i] = 0.5 + (depth[i] / full - 0.4) * 1.2;
  const rings = outline(alpha, w, h);
  if (!rings.length) return null;
  const hex = (s: number[]) => toHex([0, 1, 2].map((j) => s[j] / s[3]) as RGB);
  return { shapes: [
    { rings: [[0, 0, w, 0, w, h, 0, h]], rule: 'nonzero', hex: paper > 0.93 ? '#ffffff' : hex(sheet) },
    { rings, rule: 'evenodd', hex: ink[3] && ink[0] + ink[1] + ink[2] > 330 * ink[3] ? hex(ink) : '#111111' },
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

/** 画素の色が、代表の色どうしを混ぜた色（輪郭のぼけ）からどれだけ離れているか */
const unmixed = (lab: Float32Array, i: number, mean: RGB[]): number => {
  const x = lab[3 * i], y = lab[3 * i + 1], z = lab[3 * i + 2];
  let best = Infinity;
  for (let a = 0; a < mean.length; a++) for (let b = a; b < mean.length; b++) {
    const p = mean[a], q = mean[b], dx = q[0] - p[0], dy = q[1] - p[1], dz = q[2] - p[2], l = dx * dx + dy * dy + dz * dz;
    const t = l ? Math.min(1, Math.max(0, ((x - p[0]) * dx + (y - p[1]) * dy + (z - p[2]) * dz) / l)) : 0;
    best = Math.min(best, Math.hypot(x - p[0] - t * dx, y - p[1] - t * dy, z - p[2] - t * dz));
  }
  return best;
};

/**
 * 代表の色を決める。輪郭のぼけた画素を外して数えるので、中間の色が混ざらない。
 * 画素の判定は、絵にある色を全部使って行う。先に色をまとめると、消えた色と輪郭線の境目が、無関係な色に見えてしまう。
 * to は、判定のあとで上限の色数にまとめるときのまとめ先
 */
const palette = ({ w, h, lab, solid }: Pixels, flat: Uint8Array, photo: boolean, apart: number, k: number, limit: number): { mean: RGB[]; to: number[] } => {
  const room = limit + (photo ? 2 : 4);
  const n = w * h, at = (i: number): RGB => [lab[3 * i], lab[3 * i + 1], lab[3 * i + 2]];
  const dist = (i: number, m: RGB) => Math.hypot(lab[3 * i] - m[0], lab[3 * i + 1] - m[1], lab[3 * i + 2] - m[2]);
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
    const keep = size.map((s) => s > (photo ? 0.004 : 0.00006));
    mean = mean.filter((_, j) => keep[j]);
    size = size.filter((_, j) => keep[j]);
  };
  for (let r = 0; r < 10; r++) refine();
  // 似た色どうしを、広いほうへまとめる
  let to: number[] = [], live = new Set<number>();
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
      to.forEach((t, k) => { if (t === drop) to[k] = keep; });
    }
  };
  const start = () => { to = mean.map((_, j) => j); live = new Set(to); };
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
  // 上限を超えた分は、まとめ先だけを決める
  join(() => live.size <= limit);
  return { mean, to };
};

/** 色が分かれる境目のうち、段差がなく、なめらかにつながっているものの割合。はっきり塗り分けた絵なら、ほぼ0になる */
const smooth = ({ w, h, lab }: Pixels, flat: Uint8Array, mean: RGB[]): number => {
  const gap = 4, near = (i: number) => {
    let k = 0, b = Infinity;
    mean.forEach((m, j) => { const q = Math.hypot(lab[3 * i] - m[0], lab[3 * i + 1] - m[1], lab[3 * i + 2] - m[2]); if (q < b) { b = q; k = j; } });
    return k;
  };
  let soft = 0, all = 0;
  for (let y = gap; y < h; y += gap) for (let x = gap; x < w; x += gap) {
    const i = y * w + x;
    if (!flat[i]) continue;
    const me = near(i);
    for (const j of [i - gap, i - gap * w]) {
      if (!flat[j]) continue;
      const you = near(j);
      // 黒と紺のような暗い色どうしは、JPEGの乱れだけでも境目があいまいになるので数えない
      if (you === me || (mean[me][0] < 0.4 && mean[you][0] < 0.4)) continue;
      all++;
      if (Math.hypot(lab[3 * i] - lab[3 * j], lab[3 * i + 1] - lab[3 * j + 1], lab[3 * i + 2] - lab[3 * j + 2]) < 0.02) soft++;
    }
  }
  return soft > w * h * 3e-4 ? soft / all : 0;
};

/** すべての画素に、代表の色の番号を付ける */
const classify = ({ w, h, lab, solid }: Pixels, flat: Uint8Array, mean: RGB[], photo: boolean, k: number): Int8Array => {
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
  recheck(out, flat, lab, mean, w, h);
  unfringe(out, lab, mean, w, h, k);
  return out;
};

/**
 * 塗られた所とつながっていない細い部分のうち、その色にはっきり近い画素が1つもないものを見直す。
 * 線がぼけて混ざった色が、たまたま別の色に似ただけなので、となりの色か、輪郭線に使われるいちばん濃い色に寄せる
 */
const recheck = (label: Int8Array, flat: Uint8Array, lab: Float32Array, mean: RGB[], w: number, h: number) => {
  const n = w * h, seen = new Uint8Array(n), was = label.slice();
  const dist = (i: number, m: RGB) => Math.hypot(lab[3 * i] - m[0], lab[3 * i + 1] - m[1], lab[3 * i + 2] - m[2]);
  const ink = mean.reduce((a, m, j) => (m[0] < mean[a][0] ? j : a), 0);
  for (let s = 0; s < n; s++) {
    if (seen[s] || flat[s] || was[s] < 0 || was[s] === ink) continue;
    const c = was[s], list = [s], beside = new Set<number>();
    let sure = false;
    seen[s] = 1;
    for (let k = 0; k < list.length; k++) {
      const i = list[k], x = i % w;
      if (flat[i] || dist(i, mean[c]) < 0.09) sure = true;
      for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) {
        const j = i + v * w + u;
        if (x + u < 0 || x + u >= w || j < 0 || j >= n || was[j] < 0) continue;
        if (was[j] !== c) beside.add(was[j]);
        else if (!seen[j]) { seen[j] = 1; list.push(j); }
      }
    }
    if (sure || !beside.size) continue;
    for (const i of list) {
      let best = mean[ink][0] < 0.5 ? dist(i, mean[ink]) * 0.6 : Infinity;
      if (best < Infinity) label[i] = ink;
      for (const j of beside) { const d = dist(i, mean[j]); if (d < best) { best = d; label[i] = j; } }
    }
  }
};

/**
 * 色の境目に沿って出る、絵にない色の縁を取り除く。JPEGは色みを粗く保存するので、境目では明るさと色みの変わる場所がずれ、
 * 混ざった色が別の色に見える。細い部分のうち、明るさも色みも両どなりの色の間に収まるところは縁とみなし、どちらかの色に寄せる。
 * 本物の線は、両どなりのどちらよりも濃いか薄いか、色みが外れているので残る。k は元の1画素が何画素になっているか
 */
const unfringe = (label: Int8Array, lab: Float32Array, mean: RGB[], w: number, h: number, k: number) => {
  const n = w * h, r = Math.max(2, Math.round(k * 1.3)), reach = Math.max(4, Math.round(k * 2.5)), wide = Math.round(k * 5);
  const sum = new Int32Array((w + 1) * (h + 1));
  const fill = (on: (i: number) => boolean) => {
    for (let y = 0; y < h; y++) for (let x = 0, row = 0; x < w; x++) {
      if (on(y * w + x)) row++;
      sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row;
    }
  };
  const count = (x: number, y: number, d: number) => {
    const x0 = Math.max(0, x - d), x1 = Math.min(w, x + d + 1), y0 = Math.max(0, y - d) * (w + 1), y1 = Math.min(h, y + d + 1) * (w + 1);
    return sum[y1 + x1] - sum[y0 + x1] - sum[y1 + x0] + sum[y0 + x0];
  };
  const whole = (x: number, y: number, d: number) => (Math.min(w, x + d + 1) - Math.max(0, x - d)) * (Math.min(h, y + d + 1) - Math.max(0, y - d));
  // 画素ごとに、近くにある色の一覧と、細い部分かどうか
  const beside = new Int32Array(n), thick = new Int32Array(n), slim = new Uint8Array(n), core = new Uint8Array(n), solid = mean.map(() => 0), size = mean.map(() => 0);
  mean.forEach((_, c) => {
    fill((i) => label[i] === c);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (count(x, y, reach)) beside[i] |= 1 << c;
      core[i] = label[i] === c && count(x, y, r) === whole(x, y, r) ? 1 : 0;
    }
    fill((i) => core[i] === 1);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (count(x, y, reach)) thick[i] |= 1 << c;
      if (label[i] !== c) continue;
      size[c]++;
      if (count(x, y, r)) solid[c]++; else slim[i] = 1;
    }
  });
  const ink = mean.reduce((a, m, j) => (m[0] < mean[a][0] ? j : a), 0), inky = mean[ink][0] < 0.35;
  const off = (i: number, m: RGB) => Math.hypot(lab[3 * i] - m[0], lab[3 * i + 1] - m[1], lab[3 * i + 2] - m[2]);
  const between = (i: number, sides: number[]) => {
    const L = lab[3 * i], a = lab[3 * i + 1], b = lab[3 * i + 2], c = label[i], m = mean[c];
    // 線の向こう側の色みが、線を越えてにじんでいることもある
    const bleed = thick[i] & (1 << c) && Math.hypot(L - m[0], a - m[1], b - m[2]) > 0.06 ? m : null;
    const on = (s: RGB, t: RGB) => {
      const da = t[1] - s[1], db = t[2] - s[2], l = da * da + db * db, u = l ? Math.min(1, Math.max(0, ((a - s[1]) * da + (b - s[2]) * db) / l)) : 0;
      return Math.hypot(a - s[1] - u * da, b - s[2] - u * db) < 0.045;
    };
    for (let p = 0; p < sides.length; p++) for (let q = p + 1; q < sides.length; q++) {
      const s = mean[sides[p]], t = mean[sides[q]];
      if (L < Math.min(s[0], t[0]) - 0.03 || L > Math.max(s[0], t[0]) + 0.03) continue;
      if (on(s, t) || (bleed && (on(s, bleed) || on(t, bleed)))) return true;
    }
    return false;
  };
  const list = new Map<number, number[]>(), others = (i: number) => {
    // 自分の色から遠い画素は、途切れかけた輪郭線の続きかもしれないので、いちばん濃い色も候補に入れる
    const m = (beside[i] | (inky && slim[i] && off(i, mean[label[i]]) > 0.09 ? 1 << ink : 0)) & ~(1 << label[i]);
    let q = list.get(m);
    if (!q) list.set(m, q = mean.map((_, j) => j).filter((j) => m & (1 << j)));
    return q;
  };
  const real = mean.map((_, c) => solid[c] > size[c] * 0.05);
  const mixed = new Uint8Array(n), next = label.slice(), fake = mean.map(() => 0);
  for (let i = 0; i < n; i++) if (slim[i] && between(i, others(i))) {
    mixed[i] = 1;
    if (!real[label[i]] && between(i, others(i).filter((j) => real[j]))) fake[label[i]]++;
  }
  // 塗りから離れた小さな点は、点ごとに調べる
  const seen = new Uint8Array(n), lone = new Uint8Array(n);
  for (let q = 0; q < n; q++) {
    if (!slim[q] || seen[q]) continue;
    const c = label[q], dot = [q];
    let bad = 0, free = true;
    seen[q] = 1;
    for (let t = 0; t < dot.length; t++) {
      const i = dot[t], x = i % w;
      bad += mixed[i];
      for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= n || label[j] !== c) continue;
        if (!slim[j]) free = false;
        else if (!seen[j]) { seen[j] = 1; dot.push(j); }
      }
    }
    if (free && dot.length < 60 * k * k && bad > dot.length * 0.5) for (const i of dot) lone[i] = 1;
  }
  mean.forEach((_, c) => {
    const at: number[] = [];
    for (let i = 0; i < n; i++) if (slim[i] && label[i] === c) at.push(i);
    if (!at.length) return;
    fill((i) => slim[i] === 1 && label[i] === c);
    const all = at.map((i) => count(i % w, Math.floor(i / w), wide));
    fill((i) => mixed[i] === 1 && label[i] === c);
    at.forEach((i, q) => {
      if (count(i % w, Math.floor(i / w), wide) < all[q] * 0.6 && !lone[i] && fake[c] < size[c] * 0.6) return;
      let best = Infinity;
      // 明るさのほうが細かく残っているので、明るさを重く見る
      for (const j of others(i)) {
        if (fake[j] > size[j] * 0.6) continue;
        const m = mean[j], d = (lab[3 * i] - m[0]) ** 2 + 0.3 * ((lab[3 * i + 1] - m[1]) ** 2 + (lab[3 * i + 2] - m[2]) ** 2);
        if (d < best) { best = d; next[i] = j; }
      }
    });
  });
  // 太い部分がどこにもない色のうち、明るさの同じ別の色に、となりの色みがにじんだだけのものは、その色に戻す
  const touch = mean.map(() => mean.map(() => 0));
  for (let i = 0; i < n; i++) if (slim[i]) for (const j of others(i)) touch[label[i]][j]++;
  const swap = mean.map((_, c) => c);
  mean.forEach((m, c) => {
    if (real[c] || !size[c]) return;
    let best = 0.12;
    mean.forEach((d, j) => {
      const gap = Math.abs(d[0] - m[0]) + 0.3 * Math.hypot(d[1] - m[1], d[2] - m[2]);
      if (j === c || gap >= best || touch[c][j] < size[c] * 0.15 || !(real[j] || size[j] > size[c])) return;
      if (mean.some((t, q) => {
        if (q === c || q === j || !real[q] || touch[c][q] < size[c] * 0.15) return false;
        const da = t[1] - d[1], db = t[2] - d[2], l = da * da + db * db, u = l ? ((m[1] - d[1]) * da + (m[2] - d[2]) * db) / l : 0;
        return u > 0.1 && u < 0.9 && Math.hypot(m[1] - d[1] - u * da, m[2] - d[2] - u * db) < 0.03;
      })) { best = gap; swap[c] = j; }
    });
  });
  for (let i = 0; i < n; i++) if (next[i] >= 0) label[i] = swap[next[i]];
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

/** 写真や画像を、数色の図形に置き換える */
export const importPhoto = async (file: Blob): Promise<Imported> => {
  const bmp = await createImageBitmap(file).catch(() => {
    throw new ImportError('この画像は読めませんでした。PNGかJPEGで保存し直してから選んでください。');
  });
  // 画素が足りない絵は、線がぼやけていて元の色や形を読み取りきれない
  const long = Math.max(bmp.width, bmp.height);
  const small = long < 600 ? [`小さい画像（長いほうが${long}ドット）なので、細い線や文字が崩れたり、色が変わったりすることがあります。もっと大きい画像があれば、そちらを選んでください。`] : [];
  try {
    let p = read(bmp, 0);
    const { w, h } = p, n = w * h;
    let some = 0, even = 0;
    for (const s of p.solid) some += s;
    if (some < n * 0.002) throw new ImportError('絵が入っていない画像です。別の画像を選んでください。');
    const flat = flatPixels(p), frame: Imported['frame'] = [0, 0, w, h];
    const line = lineArt(p, flat);
    if (line) return { shapes: line.shapes, frame, notes: ['線画として、紙と線の2色で読み取りました。印刷できないほど細い線は、自動で太らせます。', ...small] };
    for (const f of flat) even += f;
    const photo = even < some * 0.7;
    // 写真は、細かなざらつきを先にならす
    if (photo) p = read(bmp, 3);
    const k = w / bmp.width;
    let { mean, to } = palette(p, flat, photo, photo ? 0.06 : 0.028, k, photo ? PHOTO_COLORS : COLORS);
    // なめらかに濃さが変わる絵（白黒写真など）では、はっきりした境目のない所で色が分かれる。そのときは色を少なめに選び直す
    const toned = photo || smooth(p, flat, mean) > 0.5;
    if (toned && !photo) ({ mean, to } = palette(p, flat, photo, 0.06, k, TONED_COLORS));
    const label = classify(p, flat, mean, photo, k);
    if (toned && !photo) calm(label, flat, read(bmp, 5).lab, mean, w, h);
    const lost = despeckle(label, w, h, photo ? 150 : toned ? 60 : Math.round(Math.min(60, 8 * k * k)), photo || toned ? undefined : mean);
    if (photo) despeckle(label, w, h, 150);
    // ほんの少ししか残っていない色が、別の色とほとんど見分けられないなら、にじみが残ったものとみてまとめる
    if (!photo && !toned) {
      const left = mean.map(() => 0);
      for (const l of label) if (l >= 0) left[l]++;
      const like = mean.map((m, c) => {
        let to = c, best = 0.08;
        if (left[c] < n * 0.002) mean.forEach((q, j) => { const d = Math.hypot(...q.map((v, t) => v - m[t])); if (left[j] > left[c] * 5 && d < best) { best = d; to = j; } });
        return to;
      });
      for (let i = 0; i < n; i++) if (label[i] >= 0) label[i] = like[label[i]];
    }
    const sum = mean.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < n; i++) if (label[i] >= 0 && (photo || flat[i])) { const s = sum[label[i]]; for (let j = 0; j < 3; j++) s[j] += p.rgb[4 * i + j]; s[3]++; }
    // 色は、まとめ先の色そのものを使う。混ぜると、どちらでもない色になる
    for (let i = 0; i < n; i++) if (label[i] >= 0) label[i] = to[label[i]];
    const count = mean.map(() => 0);
    for (const l of label) if (l >= 0) count[l]++;
    const rgb = (j: number): RGB => (sum[j][3] ? [sum[j][0] / sum[j][3], sum[j][1] / sum[j][3], sum[j][2] / sum[j][3]] : fromLab(mean[j]));
    // 広い色から順に「この色より手前の全部」を重ねるので、色の境目にすき間ができない
    const shapes: RawShape[] = [], alpha = new Float32Array(n);
    const order = mean.map((_, j) => j).filter((j) => count[j] > 0).sort((a, b) => count[b] - count[a]);
    if (!photo && order.length === 2) {
      // 2色だけなら、ぼけの度合いから境目を画素より細かく求める。細い線もなめらかにつながる
      const a = mean[order[0]], b = mean[order[1]], d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], l = d[0] ** 2 + d[1] ** 2 + d[2] ** 2;
      for (let i = 0; i < n; i++) {
        const t = ((p.lab[3 * i] - a[0]) * d[0] + (p.lab[3 * i + 1] - a[1]) * d[1] + (p.lab[3 * i + 2] - a[2]) * d[2]) / l;
        alpha[i] = p.solid[i] ? 0.5 + (t - 0.4) * 1.2 : 0;
      }
      const all = Float32Array.from(p.solid);
      for (const [j, m] of [[order[0], all], [order[1], alpha]] as const) shapes.push({ rings: outline(m, w, h), rule: 'evenodd', hex: toHex(rgb(j)) });
    } else order.forEach((j, r) => {
      const front = new Set(order.slice(r));
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let s = 0;
        for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) {
          const X = Math.min(w - 1, Math.max(0, x + u)), Y = Math.min(h - 1, Math.max(0, y + v));
          if (front.has(label[Y * w + X])) s += u && v ? 1 : u || v ? 2 : 4;
        }
        alpha[y * w + x] = s / 16;
      }
      const rings = outline(alpha, w, h);
      if (rings.length) shapes.push({ rings, rule: 'evenodd', hex: toHex(rgb(j)) });
    });
    const notes = [toned ? `${photo ? '写真として' : '濃さがなめらかに変わる画像なので'}、{色数}色の絵に置き換えました。目や口、文字などの細かい部分は消えることがあります。絵を見て、足りないところは「絵を描く、塗る」で描き足してください。`
      : `画像を{色数}色の絵に置き換えました。${to.some((t, j) => t !== j) ? '色が多いので、似た色はまとめています。' : ''}${lost > 0.004 ? '印刷に出ない小さな点は省きました。消えたところがないか、絵で確かめてください。' : '仕上がりを絵で確かめてください。'}`];
    return { shapes, frame, notes: [...notes, ...small] };
  } finally { bmp.close(); }
};

const fromLab = ([L, a, b]: RGB): RGB => {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s]
    .map((v) => 255 * (v <= 0.0031308 ? 12.92 * Math.max(0, v) : 1.055 * Math.min(1, v) ** (1 / 2.4) - 0.055)) as RGB;
};
