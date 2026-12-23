import { cubic, hitBox, inRings, ringsDist, rng, segDist2, bounds, type Box } from './geom.ts';
import type { CutLayout, Ring, TabStyle } from './types.ts';

export interface CutOptions {
  layout: CutLayout; tab: TabStyle; count: number; seed: number;
  tabSize: number; jitter: number; gap: number;
}

interface Net { verts: [number, number][]; cells: number[][] }

/** 分割線を作る。戻り値はピースのもとになる多角形（外周は板より外まで広げてある） */
export const makeCells = (w: number, h: number, board: Ring[], o: CutOptions): Ring[] => {
  const rand = rng(o.seed);
  const boardArea = Math.abs(sampleArea(w, h, board));
  const net = o.layout === 'grid'
    ? gridNet(w, h, Math.max(1, Math.round((o.count * w * h) / boardArea)), o.jitter, rand)
    : randomNet(w, h, board, o.count, o.jitter, rand);
  const cell = Math.sqrt(boardArea / o.count);

  // 辺ごとに、共有するピースを調べる
  const use = new Map<string, number>();
  const key = (a: number, b: number) => (a < b ? `${a}_${b}` : `${b}_${a}`);
  for (const c of net.cells) c.forEach((v, i) => {
    const k = key(v, c[(i + 1) % c.length]);
    use.set(k, (use.get(k) ?? 0) + 1);
  });
  const edges = [...use].filter(([, n]) => n > 1).map(([k]) => k.split('_').map(Number) as [number, number]);
  const curves = new Map<string, { pts: Ring; box: Box; a: number; b: number }>();
  for (const [a, b] of edges) {
    const pts = [...net.verts[a], ...net.verts[b]];
    curves.set(key(a, b), { pts, box: bounds([pts]), a, b });
  }

  const guard = Math.max(1.1, cell * 0.07) + o.gap;
  const inside = (x: number, y: number) => inRings(board, x, y) && ringsDist(board, x, y) > guard;
  for (const [a, b] of edges) {
    const self = curves.get(key(a, b))!;
    const [ax, ay] = net.verts[a], [bx, by] = net.verts[b];
    const len = Math.hypot(bx - ax, by - ay);
    let dir = rand() < 0.5 ? 1 : -1;
    const shift = (rand() - 0.5) * 0.22 * o.jitter, bend = (rand() - 0.5) * 0.09 * o.jitter;
    const tryCurve = (size: number, sh: number, d: number) => {
      // 首が細いと折れやすいので、仕上がりで1.2mmを下回らない太さにする
      const t = Math.max(o.tab === 'wave' ? 0 : (0.95 + o.gap / 2) / len, Math.min(0.125, (0.1 * o.tabSize * size * cell) / len));
      const { unit, knob } = profile(o.tab, t, sh, bend);
      const pts: Ring = [];
      for (let i = 0; i < unit.length; i += 2) {
        const u = unit[i], v = unit[i + 1] * d;
        pts.push(ax + (bx - ax) * u - (by - ay) * v, ay + (by - ay) * u + (bx - ax) * v);
      }
      pts[0] = ax; pts[1] = ay; pts[pts.length - 2] = bx; pts[pts.length - 1] = by;
      const box = bounds([pts]);
      for (let i = knob[0]; i <= knob[1]; i++) if (!inside(pts[2 * i], pts[2 * i + 1])) return false;
      for (const c of curves.values()) {
        if (c === self || !hitBox(box, c.box, guard)) continue;
        const near = c.a === a || c.a === b || c.b === a || c.b === b;
        if (!clear(pts, knob, c.pts, guard, near)) return false;
      }
      self.pts = pts; self.box = box;
      return true;
    };
    // 首の幅が細すぎる出っぱりは折れるので付けない
    const minLen = o.tab === 'wave' ? 3 : 5.5;
    if (len < minLen) continue;
    search: for (const size of [1, 0.88, 0.76, 0.64, 0.5]) for (const sh of [shift, 0, -shift]) for (let f = 0; f < 2; f++) {
      if (tryCurve(size, sh, dir)) break search;
      dir = -dir;
    }
  }

  const pad = Math.max(w, h) * 0.1 + 5;
  return net.cells.map((c) => {
    const out: Ring = [];
    c.forEach((v, i) => {
      const n = c[(i + 1) % c.length];
      const e = curves.get(key(v, n));
      if (e) {
        const p = e.pts;
        if (e.a === v) for (let q = 0; q < p.length - 2; q += 2) out.push(p[q], p[q + 1]);
        else for (let q = p.length - 2; q > 0; q -= 2) out.push(p[q], p[q + 1]);
        return;
      }
      // 外周の辺は、板の外側へ回り込ませる
      const [x0, y0] = net.verts[v], [x1, y1] = net.verts[n];
      const eps = 1e-3;
      const nx = x0 < eps && x1 < eps ? -pad : x0 > w - eps && x1 > w - eps ? pad : 0;
      const ny = y0 < eps && y1 < eps ? -pad : y0 > h - eps && y1 > h - eps ? pad : 0;
      out.push(x0, y0, x0 + nx, y0 + ny, x1 + nx, y1 + ny);
    });
    return out;
  });
};

/** 長さ1の辺の上に描く、出っぱりの形 */
const profile = (tab: TabStyle, t: number, shift: number, bend: number): { unit: Ring; knob: [number, number] } => {
  const m = 0.5 + shift;
  const unit: Ring = [0, 0];
  if (tab === 'wave') {
    const a = Math.min(0.2, t * 1.7);
    cubic(unit, 0, 0, 0.18, 0, m * 0.5, a, m * 0.62, a, 0.002);
    const k0 = unit.length / 2 - 1;
    cubic(unit, m * 0.62, a, m * 0.95, a, 1 - (1 - m) * 0.95, -a, 1 - (1 - m) * 0.62, -a, 0.002);
    const k1 = unit.length / 2 - 1;
    cubic(unit, 1 - (1 - m) * 0.62, -a, 1 - (1 - m) * 0.5, -a, 0.82, 0, 1, 0, 0.002);
    return { unit, knob: [k0, k1] };
  }
  if (tab === 'angular') {
    unit.push(m - t, 0, m - 1.75 * t, 2.1 * t, m + 1.75 * t, 2.1 * t, m + t, 0, 1, 0);
    return { unit, knob: [1, 4] };
  }
  const tol = 0.0012;
  cubic(unit, 0, 0, 0.2, bend, m + bend * 0.3, -t * 0.9, m - t, t, tol);
  const k0 = unit.length / 2 - 1;
  cubic(unit, m - t, t, m - 2.1 * t, 3.1 * t, m + 2.1 * t, 3.1 * t, m + t, t, tol);
  const k1 = unit.length / 2 - 1;
  cubic(unit, m + t, t, m - bend * 0.3, -t * 0.9, 0.8, -bend, 1, 0, tol);
  return { unit, knob: [k0, k1] };
};

/** 線pが線qと交わらず、出っぱりの部分は十分に離れているか */
const clear = (p: Ring, knob: [number, number], q: Ring, guard: number, near: boolean) => {
  const g2 = guard * guard, np = p.length / 2, nq = q.length / 2;
  for (let i = 0; i < np; i++) if (i >= knob[0] && i <= knob[1]) {
    for (let j = 1; j < nq; j++) {
      if (segDist2(p[2 * i], p[2 * i + 1], q[2 * j - 2], q[2 * j - 1], q[2 * j], q[2 * j + 1]) < g2) return false;
    }
  }
  // 相手の出っぱりとの距離も見る（相手の点から自分の線まで）
  for (let j = 1; j < nq - 1; j++) for (let i = Math.max(1, knob[0]); i <= knob[1]; i++) {
    if (segDist2(q[2 * j], q[2 * j + 1], p[2 * i - 2], p[2 * i - 1], p[2 * i], p[2 * i + 1]) < g2) return false;
  }
  for (let i = 1; i < np; i++) for (let j = 1; j < nq; j++) {
    if (near && (i === 1 || i === np - 1) && (j === 1 || j === nq - 1)) continue;
    if (cross(p, i, q, j)) return false;
  }
  return true;
};

const cross = (p: Ring, i: number, q: Ring, j: number) => {
  const ax = p[2 * i - 2], ay = p[2 * i - 1], bx = p[2 * i], by = p[2 * i + 1];
  const cx = q[2 * j - 2], cy = q[2 * j - 1], dx = q[2 * j], dy = q[2 * j + 1];
  const o = (x0: number, y0: number, x1: number, y1: number, x: number, y: number) =>
    (x1 - x0) * (y - y0) - (y1 - y0) * (x - x0);
  return o(ax, ay, bx, by, cx, cy) * o(ax, ay, bx, by, dx, dy) < 0 &&
    o(cx, cy, dx, dy, ax, ay) * o(cx, cy, dx, dy, bx, by) < 0;
};

const sampleArea = (w: number, h: number, board: Ring[]) => {
  const n = 80;
  let c = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    if (inRings(board, ((i + 0.5) / n) * w, ((j + 0.5) / n) * h)) c++;
  }
  return (Math.max(c, 1) / (n * n)) * w * h;
};

/** 個数と縦横比に合う列数と行数 */
export const gridSize = (w: number, h: number, n: number): [number, number] => {
  let best: [number, number] = [1, n], bs = Infinity;
  for (let c = 1; c <= n; c++) for (const r of [Math.floor(n / c), Math.ceil(n / c)]) {
    if (r < 1) continue;
    const s = Math.abs(Math.log((c * r) / n)) * 2.2 + Math.abs(Math.log(w / c / (h / r)));
    if (s < bs) { bs = s; best = [c, r]; }
  }
  return best;
};

const gridNet = (w: number, h: number, n: number, jitter: number, rand: () => number): Net => {
  const [cols, rows] = gridSize(w, h, n);
  const verts: [number, number][] = [];
  const jx = (w / cols) * 0.17 * jitter, jy = (h / rows) * 0.17 * jitter;
  for (let r = 0; r <= rows; r++) for (let c = 0; c <= cols; c++) {
    const a = (rand() * 2 - 1) * jx, b = (rand() * 2 - 1) * jy;
    verts.push([(c * w) / cols + (c > 0 && c < cols ? a : 0), (r * h) / rows + (r > 0 && r < rows ? b : 0)]);
  }
  const cells: number[][] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const i = r * (cols + 1) + c;
    cells.push([i, i + 1, i + cols + 2, i + cols + 1]);
  }
  return { verts, cells };
};

/** ばらばらな形（ボロノイ分割） */
const randomNet = (w: number, h: number, board: Ring[], n: number, jitter: number, rand: () => number): Net => {
  const pts: [number, number][] = [];
  const want = Math.min(12000, n * 60);
  for (let guard = 0; pts.length < want && guard < want * 30; guard++) {
    const x = rand() * w, y = rand() * h;
    if (inRings(board, x, y)) pts.push([x, y]);
  }
  while (pts.length < n) pts.push([rand() * w, rand() * h]);
  let sites = pts.slice(0, n);
  // くり返すほど大きさがそろう
  const rounds = Math.round(12 - 9 * jitter);
  for (let k = 0; k < rounds; k++) {
    const sum = sites.map(() => [0, 0, 0]);
    for (const [x, y] of pts) {
      let b = 0, bd = Infinity;
      for (let i = 0; i < n; i++) {
        const d = (sites[i][0] - x) ** 2 + (sites[i][1] - y) ** 2;
        if (d < bd) { bd = d; b = i; }
      }
      sum[b][0] += x; sum[b][1] += y; sum[b][2]++;
    }
    sites = sites.map((s, i) => (sum[i][2] ? [sum[i][0] / sum[i][2], sum[i][1] / sum[i][2]] : s));
  }
  const raw = sites.map((s, i) => {
    let poly: [number, number][] = [[0, 0], [w, 0], [w, h], [0, h]];
    const order = sites.map((q, j) => [j, (q[0] - s[0]) ** 2 + (q[1] - s[1]) ** 2]).filter(([j]) => j !== i)
      .sort((a, b) => a[1] - b[1]);
    for (const [j, d2] of order) {
      const reach = Math.max(...poly.map((p) => (p[0] - s[0]) ** 2 + (p[1] - s[1]) ** 2));
      if (d2 > 4 * reach) break;
      const q = sites[j];
      const nx = q[0] - s[0], ny = q[1] - s[1], c = (nx * (q[0] + s[0]) + ny * (q[1] + s[1])) / 2;
      const next: [number, number][] = [];
      poly.forEach((p, k) => {
        const e = poly[(k + 1) % poly.length];
        const dp = nx * p[0] + ny * p[1] - c, de = nx * e[0] + ny * e[1] - c;
        if (dp <= 0) next.push(p);
        if (dp * de < 0) {
          const t = dp / (dp - de);
          next.push([p[0] + (e[0] - p[0]) * t, p[1] + (e[1] - p[1]) * t]);
        }
      });
      poly = next;
    }
    return poly;
  });
  // 近すぎる角は1つにまとめ、短い辺をなくす
  const verts: [number, number][] = [];
  const edgeOf = (p: [number, number]) =>
    (p[0] < 1e-6 ? 1 : 0) + (p[0] > w - 1e-6 ? 2 : 0) + (p[1] < 1e-6 ? 4 : 0) + (p[1] > h - 1e-6 ? 8 : 0);
  const near = Math.sqrt((w * h) / n) * 0.16;
  const find = (p: [number, number]) => {
    const e = edgeOf(p);
    let same = -1;
    verts.forEach((v, i) => {
      const d = Math.hypot(v[0] - p[0], v[1] - p[1]);
      if (d < 1e-5 || (d < near && edgeOf(v) === e && e !== 5 && e !== 6 && e !== 9 && e !== 10)) {
        if (same < 0 || d < Math.hypot(verts[same][0] - p[0], verts[same][1] - p[1])) same = i;
      }
    });
    if (same >= 0) return same;
    verts.push(p);
    return verts.length - 1;
  };
  const cells = raw.map((poly) => {
    const c = poly.map(find);
    return c.filter((v, i) => v !== c[(i + 1) % c.length]);
  }).filter((c) => c.length > 2);
  return { verts, cells };
};
