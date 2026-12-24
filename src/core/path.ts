import { cubic, type Mat } from './geom.ts';
import type { Ring } from './types.ts';

/** at は、曲線を折れ線にする前の頂点が pts の何番目にあるか */
export interface SubPath { pts: Ring; closed: boolean; at?: number[] }

const ARGS: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
const NUM = /[\s,]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
const FLAG = /[\s,]*([01])/y;

/** SVGのパス文字列を折れ線にする。壊れた箇所があれば、そこまでを返す（SVGの規格どおり） */
export const flattenPath = (d: string, tol: number): SubPath[] => {
  const out: SubPath[] = [];
  let cur: SubPath | null = null;
  let x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, prev = '';
  let i = 0;
  const read = (re: RegExp): number => {
    re.lastIndex = i;
    const m = re.exec(d);
    if (!m) return NaN;
    i = re.lastIndex;
    return +m[1];
  };
  const begin = () => {
    if (!cur) { cur = { pts: [x, y], closed: false, at: [0] }; out.push(cur); }
    return cur.pts;
  };
  const cmd = /[\s,]*([a-zA-Z])/y;
  while (i < d.length) {
    cmd.lastIndex = i;
    const m = cmd.exec(d);
    if (!m) break;
    i = cmd.lastIndex;
    let c = m[1];
    const n = ARGS[c.toUpperCase()];
    if (n === undefined) break;
    if (n === 0) {
      if (cur) (cur as SubPath).closed = true;
      cur = null; x = sx; y = sy; prev = 'Z';
      continue;
    }
    let first = true;
    for (;;) {
      const save = i;
      const a: number[] = [];
      for (let k = 0; k < n; k++) a.push(read(c.toUpperCase() === 'A' && (k === 3 || k === 4) ? FLAG : NUM));
      if (a.some(Number.isNaN)) {
        i = save;
        if (first) return out;
        break;
      }
      first = false;
      const rel = c >= 'a', ox = rel ? x : 0, oy = rel ? y : 0;
      const C = c.toUpperCase();
      switch (C) {
        case 'M':
          x = sx = ox + a[0]; y = sy = oy + a[1]; cur = null; begin();
          c = rel ? 'l' : 'L';
          break;
        case 'L': { const p = begin(); x = ox + a[0]; y = oy + a[1]; p.push(x, y); break; }
        case 'H': { const p = begin(); x = ox + a[0]; p.push(x, y); break; }
        case 'V': { const p = begin(); y = oy + a[0]; p.push(x, y); break; }
        case 'C': case 'S': {
          const p = begin();
          const q = C === 'C' ? a : [
            ...(prev === 'C' || prev === 'S' ? [2 * x - cx - ox, 2 * y - cy - oy] : [x - ox, y - oy]), ...a];
          const ex = ox + q[4], ey = oy + q[5];
          cubic(p, x, y, ox + q[0], oy + q[1], ox + q[2], oy + q[3], ex, ey, tol);
          cx = ox + q[2]; cy = oy + q[3]; x = ex; y = ey;
          break;
        }
        case 'Q': case 'T': {
          const p = begin();
          if (C === 'Q') { cx = ox + a[0]; cy = oy + a[1]; }
          else if (prev === 'Q' || prev === 'T') { cx = 2 * x - cx; cy = 2 * y - cy; }
          else { cx = x; cy = y; }
          const ex = ox + a[n - 2], ey = oy + a[n - 1];
          cubic(p, x, y, x + (2 / 3) * (cx - x), y + (2 / 3) * (cy - y),
            ex + (2 / 3) * (cx - ex), ey + (2 / 3) * (cy - ey), ex, ey, tol);
          x = ex; y = ey;
          break;
        }
        case 'A': {
          const p = begin();
          const ex = ox + a[5], ey = oy + a[6];
          arc(p, x, y, a[0], a[1], a[2], a[3], a[4], ex, ey, tol);
          x = ex; y = ey;
        }
      }
      if (C !== 'M') (cur as SubPath | null)?.at?.push((cur as unknown as SubPath).pts.length / 2 - 1);
      prev = C;
    }
  }
  return out;
};

const arc = (
  out: number[], x0: number, y0: number, rx: number, ry: number, rot: number,
  large: number, sweep: number, x1: number, y1: number, tol: number,
) => {
  rx = Math.abs(rx); ry = Math.abs(ry);
  if (!rx || !ry || (x0 === x1 && y0 === y1)) { out.push(x1, y1); return; }
  const f = (rot * Math.PI) / 180, c = Math.cos(f), s = Math.sin(f);
  const dx = (x0 - x1) / 2, dy = (y0 - y1) / 2;
  const px = c * dx + s * dy, py = -s * dx + c * dy;
  const l = (px * px) / (rx * rx) + (py * py) / (ry * ry);
  if (l > 1) { rx *= Math.sqrt(l); ry *= Math.sqrt(l); }
  const den = rx * rx * py * py + ry * ry * px * px;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry - den) / den));
  const qx = (k * rx * py) / ry, qy = (-k * ry * px) / rx;
  const cx = c * qx - s * qy + (x0 + x1) / 2, cy = s * qx + c * qy + (y0 + y1) / 2;
  const a0 = Math.atan2((py - qy) / ry, (px - qx) / rx);
  let da = Math.atan2((-py - qy) / ry, (-px - qx) / rx) - a0;
  if (sweep && da < 0) da += 2 * Math.PI;
  if (!sweep && da > 0) da -= 2 * Math.PI;
  const step = 2 * Math.acos(Math.max(0, 1 - tol / Math.max(rx, ry, tol)));
  const n = Math.min(400, Math.max(2, Math.ceil(Math.abs(da) / step)));
  for (let i = 1; i < n; i++) {
    const a = a0 + (da * i) / n, u = rx * Math.cos(a), v = ry * Math.sin(a);
    out.push(cx + c * u - s * v, cy + s * u + c * v);
  }
  out.push(x1, y1);
};

export const matScale = (m: Mat) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
