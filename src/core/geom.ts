import type { Ring } from './types.ts';

export type Mat = [number, number, number, number, number, number];
export const IDENT: Mat = [1, 0, 0, 1, 0, 0];

export const mul = (m: Mat, n: Mat): Mat => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

export const applyMat = (m: Mat, r: Ring): Ring => {
  const o = new Array<number>(r.length);
  for (let i = 0; i < r.length; i += 2) {
    o[i] = m[0] * r[i] + m[2] * r[i + 1] + m[4];
    o[i + 1] = m[1] * r[i] + m[3] * r[i + 1] + m[5];
  }
  return o;
};

/** 同じ種からは必ず同じ並びになる乱数 */
export const rng = (seed: number) => {
  let a = (seed * 2654435761) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export const area = (r: Ring): number => {
  let s = 0;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) s += r[j] * r[i + 1] - r[i] * r[j + 1];
  return s / 2;
};

export type Box = [number, number, number, number];
export const EMPTY_BOX: Box = [Infinity, Infinity, -Infinity, -Infinity];
export const bounds = (rings: Ring[]): Box => {
  const b: Box = [...EMPTY_BOX];
  for (const r of rings) for (let i = 0; i < r.length; i += 2) {
    if (r[i] < b[0]) b[0] = r[i];
    if (r[i] > b[2]) b[2] = r[i];
    if (r[i + 1] < b[1]) b[1] = r[i + 1];
    if (r[i + 1] > b[3]) b[3] = r[i + 1];
  }
  return b;
};
export const joinBox = (a: Box, b: Box): Box =>
  [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
export const hitBox = (a: Box, b: Box, pad = 0) =>
  a[0] - pad <= b[2] && b[0] - pad <= a[2] && a[1] - pad <= b[3] && b[1] - pad <= a[3];

export const inRing = (r: Ring, x: number, y: number): boolean => {
  let c = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    if ((r[i + 1] > y) !== (r[j + 1] > y) &&
      x < ((r[j] - r[i]) * (y - r[i + 1])) / (r[j + 1] - r[i + 1]) + r[i]) c = !c;
  }
  return c;
};
export const inRings = (rings: Ring[], x: number, y: number): boolean =>
  rings.reduce((c, r) => c !== inRing(r, x, y), false);

export const segDist2 = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => {
  const dx = bx - ax, dy = by - ay;
  const l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
  const x = ax + t * dx - px, y = ay + t * dy - py;
  return x * x + y * y;
};

/** 点から輪郭までの最短距離 */
export const ringsDist = (rings: Ring[], x: number, y: number) => {
  let d = Infinity;
  for (const r of rings) for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    d = Math.min(d, segDist2(x, y, r[j], r[j + 1], r[i], r[i + 1]));
  }
  return Math.sqrt(d);
};

/** 3次ベジェ曲線を、誤差tol以内の折れ線にして追加する（始点は含まない） */
export const cubic = (
  out: number[], x0: number, y0: number, x1: number, y1: number,
  x2: number, y2: number, x3: number, y3: number, tol: number,
) => {
  const d = Math.max(Math.hypot(x0 - 2 * x1 + x2, y0 - 2 * y1 + y2), Math.hypot(x1 - 2 * x2 + x3, y1 - 2 * y2 + y3));
  const n = Math.min(200, Math.max(1, Math.ceil(Math.sqrt((0.75 * d) / tol))));
  for (let i = 1; i <= n; i++) {
    const t = i / n, u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, e = t * t * t;
    out.push(a * x0 + b * x1 + c * x2 + e * x3, a * y0 + b * y1 + c * y2 + e * y3);
  }
};

/** 折れ線の点を、誤差tol以内で間引く */
export const thin = (p: Ring, tol: number): Ring => {
  const n = p.length / 2;
  if (n < 3) return p.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let m = -1, md = tol * tol;
    for (let i = a + 1; i < b; i++) {
      const d = segDist2(p[2 * i], p[2 * i + 1], p[2 * a], p[2 * a + 1], p[2 * b], p[2 * b + 1]);
      if (d > md) { md = d; m = i; }
    }
    if (m > 0) { keep[m] = 1; stack.push([a, m], [m, b]); }
  }
  const o: Ring = [];
  for (let i = 0; i < n; i++) if (keep[i]) o.push(p[2 * i], p[2 * i + 1]);
  return o;
};

export const ellipseRing = (cx: number, cy: number, rx: number, ry: number, n = 96): Ring => {
  const o: Ring = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * 2 * Math.PI;
    o.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
  }
  return o;
};

export const roundRect = (x: number, y: number, w: number, h: number, rad: number): Ring => {
  const r = Math.min(rad, w / 2, h / 2);
  if (r <= 0) return [x, y, x + w, y, x + w, y + h, x, y + h];
  const o: Ring = [];
  const n = Math.max(6, Math.ceil(r * 2));
  const cs = [[x + w - r, y + r, -90], [x + w - r, y + h - r, 0], [x + r, y + h - r, 90], [x + r, y + r, 180]];
  for (const [cx, cy, a0] of cs) for (let i = 0; i <= n; i++) {
    const a = ((a0 + (90 * i) / n) * Math.PI) / 180;
    o.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
  return o;
};

export type Cap = 'butt' | 'round' | 'square';
export type Join = 'miter' | 'round' | 'bevel';

/** 線に太さを付けた輪郭を作る。向きのそろった多角形の集まりで、nonzeroで塗ると線になる */
export const strokeRings = (
  src: Ring, closed: boolean, width: number, cap: Cap = 'round', join: Join = 'round', miterLimit = 4, tol = 0.05,
): Ring[] => {
  const p: Ring = [];
  for (let i = 0; i < src.length; i += 2) {
    const n = p.length;
    if (!n || Math.hypot(src[i] - p[n - 2], src[i + 1] - p[n - 1]) > 1e-9) p.push(src[i], src[i + 1]);
  }
  if (closed && p.length > 2 && Math.hypot(p[0] - p[p.length - 2], p[1] - p[p.length - 1]) <= 1e-9) p.length -= 2;
  const n = p.length / 2, h = width / 2, out: Ring[] = [];
  const steps = Math.max(8, Math.ceil(Math.PI / Math.acos(Math.max(0, 1 - tol / Math.max(h, tol)))));
  if (n === 1) {
    if (cap === 'round') out.push(ellipseRing(p[0], p[1], h, h, steps));
    if (cap === 'square') out.push([p[0] - h, p[1] - h, p[0] + h, p[1] - h, p[0] + h, p[1] + h, p[0] - h, p[1] + h]);
    return out;
  }
  const segs = closed ? n : n - 1;
  const dir: [number, number][] = [];
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % n;
    const dx = p[2 * j] - p[2 * i], dy = p[2 * j + 1] - p[2 * i + 1], l = Math.hypot(dx, dy);
    dir.push([dx / l, dy / l]);
  }
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % n, [dx, dy] = dir[i];
    let x0 = p[2 * i], y0 = p[2 * i + 1], x1 = p[2 * j], y1 = p[2 * j + 1];
    if (!closed && cap === 'square') {
      if (i === 0) { x0 -= dx * h; y0 -= dy * h; }
      if (i === segs - 1) { x1 += dx * h; y1 += dy * h; }
    }
    const nx = -dy * h, ny = dx * h;
    out.push([x0 - nx, y0 - ny, x1 - nx, y1 - ny, x1 + nx, y1 + ny, x0 + nx, y0 + ny]);
  }
  for (let i = closed ? 0 : 1; i < (closed ? n : n - 1); i++) {
    const a = dir[(i - 1 + segs) % segs], b = dir[i % segs];
    const cr = a[0] * b[1] - a[1] * b[0], dt = a[0] * b[0] + a[1] * b[1];
    if (Math.abs(cr) < 1e-9 && dt > 0) continue;
    const x = p[2 * i], y = p[2 * i + 1], s = cr > 0 ? -1 : 1;
    const ax = -a[1] * h * s, ay = a[0] * h * s, bx = -b[1] * h * s, by = b[0] * h * s;
    const w: Ring = [x, y, x + ax, y + ay];
    if (join === 'round') {
      const a0 = Math.atan2(ay, ax);
      let da = Math.atan2(by, bx) - a0;
      while (da > Math.PI) da -= 2 * Math.PI;
      while (da < -Math.PI) da += 2 * Math.PI;
      const k = Math.ceil((Math.abs(da) / (2 * Math.PI)) * steps);
      for (let q = 1; q < k; q++) w.push(x + h * Math.cos(a0 + (da * q) / k), y + h * Math.sin(a0 + (da * q) / k));
    } else if (join === 'miter') {
      const half = Math.sqrt((1 + dt) / 2);
      if (half > 1e-6 && 1 / half <= miterLimit) {
        const mx = ax + bx, my = ay + by, f = (h / half) / Math.hypot(mx, my);
        w.push(x + mx * f, y + my * f);
      }
    }
    w.push(x + bx, y + by);
    out.push(area(w) < 0 ? flip(w) : w);
  }
  if (!closed && cap === 'round') {
    out.push(ellipseRing(p[0], p[1], h, h, steps), ellipseRing(p[2 * n - 2], p[2 * n - 1], h, h, steps));
  }
  return out;
};

export const flip = (r: Ring): Ring => {
  const o: Ring = [];
  for (let i = r.length - 2; i >= 0; i -= 2) o.push(r[i], r[i + 1]);
  return o;
};

/** 破線にする */
export const dash = (p: Ring, closed: boolean, pattern: number[], offset: number): Ring[] => {
  const sum = pattern.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return [p];
  const pts = closed ? [...p, p[0], p[1]] : p;
  let total = 0;
  for (let i = 2; i < pts.length; i += 2) total += Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]);
  if (total / sum > 5000) return [p];
  let k = 0, left = ((offset % (sum * 2)) + sum * 2) % (sum * 2);
  while (left > 0 && left >= pattern[k % pattern.length]) left -= pattern[k++ % pattern.length];
  let rest = pattern[k % pattern.length] - left;
  const out: Ring[] = [];
  let cur: Ring | null = k % 2 === 0 ? [pts[0], pts[1]] : null;
  for (let i = 2; i < pts.length; i += 2) {
    let x = pts[i - 2], y = pts[i - 1];
    let l = Math.hypot(pts[i] - x, pts[i + 1] - y);
    while (l > rest) {
      x += ((pts[i] - x) * rest) / l; y += ((pts[i + 1] - y) * rest) / l; l -= rest;
      for (;;) {
        if (cur) {
          if (cur.length > 2 || cur[0] !== x || cur[1] !== y) cur.push(x, y);
          out.push(cur);
          cur = null;
        } else cur = [x, y];
        rest = pattern[++k % pattern.length];
        if (rest > 0) break;
      }
    }
    rest -= l;
    cur?.push(pts[i], pts[i + 1]);
  }
  if (cur && cur.length > 2) out.push(cur);
  return out;
};

/** 逆向きの変換。つぶれていて戻せないときは null */
export const invert = (m: Mat): Mat | null => {
  const d = m[0] * m[3] - m[1] * m[2];
  if (!(Math.abs(d) > 1e-18)) return null;
  const a = m[3] / d, b = -m[1] / d, c = -m[2] / d, e = m[0] / d;
  return [a, b, c, e, -(a * m[4] + c * m[5]), -(b * m[4] + e * m[5])];
};

/** 輪郭を、へこみのない多角形 by の内側だけにする */
export const cropRing = (r: Ring, by: Ring): Ring => {
  const s = area(by) < 0 ? -1 : 1;
  let out = r;
  for (let i = 0, j = by.length - 2; i < by.length && out.length; j = i, i += 2) {
    const ax = by[j], ay = by[j + 1], dx = (by[i] - ax) * s, dy = (by[i + 1] - ay) * s;
    const side = (x: number, y: number) => dx * (y - ay) - dy * (x - ax);
    const cur = out;
    out = [];
    for (let k = 0, q = cur.length - 2; k < cur.length; q = k, k += 2) {
      const a = side(cur[q], cur[q + 1]), b = side(cur[k], cur[k + 1]);
      if ((a >= 0) !== (b >= 0)) { const t = a / (a - b); out.push(cur[q] + (cur[k] - cur[q]) * t, cur[q + 1] + (cur[k + 1] - cur[q + 1]) * t); }
      if (b >= 0) out.push(cur[k], cur[k + 1]);
    }
  }
  return out.length >= 6 ? out : [];
};
