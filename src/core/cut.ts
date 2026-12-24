import { cubic, hitBox, inRings, ringsDist, rng, segDist2, bounds, type Box } from './geom.ts';
import type { CutLayout, Ring, TabStyle } from './types.ts';

export interface CutOptions {
  layout: CutLayout; tab: TabStyle; count: number; seed: number;
  tabSize: number; jitter: number; gap: number;
  /** 絵の線の場所。渡すと、線に沿わない切り方を選ぶ */
  art?: ArtLines;
}

interface Net { verts: [number, number][]; cells: number[][] }

/** 絵の線（色の境目）の場所から、分割線の通し方の悪さを測る */
export interface ArtLines {
  /** 分割線が、線のすぐそばを長く沿って通るほど大きくなる値。横切るだけなら0に近い */
  along(pts: Ring): number;
  /** ピースの角のまわりに線がどれだけあるか（0〜1） */
  around(x: number, y: number): number;
}

/** 細い線に沿って切ったり、ピースの角を線の上に置いたりすると、線が消えるか段になる。そういう切り方を避けるのに使う */
export const artLines = (art: Ring[], w: number, h: number): ArtLines => {
  const step = 0.15, reach = 3, nx = Math.ceil(w / step) + 1, ny = Math.ceil(h / step) + 1, near = new Uint8Array(nx * ny);
  const disk: [number, number][] = [];
  for (let y = -reach; y <= reach; y++) for (let x = -reach; x <= reach; x++) if (x * x + y * y <= reach * reach) disk.push([x, y]);
  for (const r of art) for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const dx = r[i] - r[j], dy = r[i + 1] - r[j + 1], n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / step));
    for (let k = 0; k < n; k++) {
      const x = Math.round((r[j] + (dx * k) / n) / step), y = Math.round((r[j + 1] + (dy * k) / n) / step);
      for (const [u, v] of disk) if (x + u >= 0 && x + u < nx && y + v >= 0 && y + v < ny) near[(y + v) * nx + x + u] = 1;
    }
  }
  const hit = (px: number, py: number) => {
    const x = Math.round(px / step), y = Math.round(py / step);
    return x >= 0 && x < nx && y >= 0 && y < ny && near[y * nx + x] > 0;
  };
  const along = (pts: Ring) => {
    let run = 0, sum = 0;
    // まっすぐ横切るときの長さ（約2mm）までは数えない。1か所で長く沿うほど、急に大きくする
    const end = () => { sum += Math.max(0, run - 2) ** 2; run = 0; };
    for (let i = 2; i < pts.length; i += 2) {
      const dx = pts[i] - pts[i - 2], dy = pts[i + 1] - pts[i - 1], l = Math.hypot(dx, dy), n = Math.max(1, Math.ceil(l / 0.25));
      for (let k = 0; k < n; k++) {
        if (hit(pts[i - 2] + (dx * (k + 0.5)) / n, pts[i - 1] + (dy * (k + 0.5)) / n)) run += l / n; else end();
      }
    }
    end();
    return sum;
  };
  const around = (x: number, y: number) => {
    let c = hit(x, y) ? 1 : 0;
    for (let k = 0; k < 16; k++) { const d = k % 2 ? 1 : 0.5; if (hit(x + d * Math.cos((k * Math.PI) / 8), y + d * Math.sin((k * Math.PI) / 8))) c++; }
    return c / 17;
  };
  return { along, around };
};

/** 分割線を作る。戻り値はピースのもとになる多角形（外周は板より外まで広げてある） */
export const makeCells = (w: number, h: number, board: Ring[], o: CutOptions): Ring[] => {
  const rand = rng(o.seed);
  const boardArea = Math.abs(sampleArea(w, h, board));
  const net = o.layout === 'grid'
    ? gridNet(w, h, Math.max(1, Math.round((o.count * w * h) / boardArea)), o.jitter, rand)
    : randomNet(w, h, board, o.count, o.jitter, rand);
  const cell = Math.sqrt(boardArea / o.count);

  if (o.art) dodge(net, w, h, cell * 0.1, o.art);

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
    let least = Infinity;
    const tryCurve = (size: number, sh: number, d: number, bend: number, extra = 0) => {
      // 首が細いと折れやすいので、仕上がりで1.2mmを下回らない太さにする
      const t = Math.max(o.tab === 'wave' ? 0 : (0.95 + o.gap / 2) / len, Math.min(0.125, (0.1 * o.tabSize * size * cell) / len));
      const { unit, knob } = profile(o.tab, t, sh, bend);
      const pts: Ring = [];
      for (let i = 0; i < unit.length; i += 2) {
        const u = unit[i], v = unit[i + 1] * d;
        pts.push(ax + (bx - ax) * u - (by - ay) * v, ay + (by - ay) * u + (bx - ax) * v);
      }
      pts[0] = ax; pts[1] = ay; pts[pts.length - 2] = bx; pts[pts.length - 1] = by;
      const price = o.art ? o.art.along(pts) + extra : 0;
      if (price >= least || (o.art && pinched(pts, 1.24 + o.gap))) return false;
      const box = bounds([pts]);
      for (let i = knob[0]; i <= knob[1]; i++) if (!inside(pts[2 * i], pts[2 * i + 1])) return false;
      for (const c of curves.values()) {
        if (c === self || !hitBox(box, c.box, guard)) continue;
        const near = c.a === a || c.a === b || c.b === a || c.b === b;
        if (!clear(pts, knob, c.pts, guard, near)) return false;
        if (o.art && squeezed(pts, c.pts, 1.24 + o.gap)) return false;
      }
      least = price;
      self.pts = pts; self.box = box;
      return true;
    };
    // 首の幅が細すぎる出っぱりは折れるので付けない
    const minLen = o.tab === 'wave' ? 3 : 5.5;
    if (len < minLen) continue;
    if (o.art) {
      // 出っぱりの位置、向き、大きさ、曲がり方を変えてみて、絵の線にいちばん沿わないものを選ぶ。もとの形に近いものを優先する
      pick: for (const size of [1, 0.88, 0.76, 0.64]) for (const sh of [shift, ...SHIFTS]) for (const more of BENDS) for (const d of [dir, -dir]) {
        const extra = (1 - size) * 1.5 + Math.abs(more) * 3;
        if (extra < least) tryCurve(size, sh, d, bend + more, extra);
        if (least === 0) break pick;
      }
      if (least < Infinity) continue;
    }
    search: for (const size of [1, 0.88, 0.76, 0.64, 0.5]) for (const sh of [shift, 0, -shift]) for (let f = 0; f < 2; f++) {
      if (tryCurve(size, sh, dir, bend)) break search;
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

const SHIFTS = [0, 0.045, -0.045, 0.09, -0.09, 0.135, -0.135, 0.18, -0.18], BENDS = [0, 0.05, -0.05, 0.1, -0.1];

/** ピースの角を、まわりの分割線が絵の線に沿わない所へ少し（far まで）ずらす */
const dodge = (net: Net, w: number, h: number, far: number, art: ArtLines) => {
  const next = net.verts.map(() => new Set<number>()), eps = 1e-3, tries = 25;
  for (const c of net.cells) c.forEach((v, i) => { const n = c[(i + 1) % c.length]; next[v].add(n); next[n].add(v); });
  const home = net.verts.map(([x, y]) => [x, y]);
  for (let pass = 0; pass < 2; pass++) net.verts.forEach((v, i) => {
    const onX = v[0] < eps || v[0] > w - eps, onY = v[1] < eps || v[1] > h - eps;
    if (onX && onY) return;
    let best = Infinity, to = v;
    for (let k = 0; k < tries; k++) {
      // ひまわりの種の並びで、まわりをまんべんなく試す
      const a = k * 2.4, d = far * Math.sqrt(k / (tries - 1));
      const q: [number, number] = [onX ? v[0] : home[i][0] + d * Math.cos(a), onY ? v[1] : home[i][1] + d * Math.sin(a)];
      let c = 0.02 * d + 8 * art.around(q[0], q[1]);
      for (const n of next[i]) {
        // 短くなった辺には出っぱりが付きにくいので、もとの長さを保つ
        const e = net.verts[n], was = Math.hypot(home[i][0] - home[n][0], home[i][1] - home[n][1]);
        c += art.along([...q, ...e]) + 20 * Math.max(0, was * 0.95 - Math.hypot(q[0] - e[0], q[1] - e[1]));
      }
      if (c < best) { best = c; to = q; }
    }
    net.verts[i] = to;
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

/** 1本の分割線の中で、離れた所どうしが limit より近づいているか。近いと、出っぱりの首やその根元が折れやすい */
const pinched = (p: Ring, limit: number) => {
  const n = p.length / 2, at = [0];
  for (let i = 1; i < n; i++) at.push(at[i - 1] + Math.hypot(p[2 * i] - p[2 * i - 2], p[2 * i + 1] - p[2 * i - 1]));
  for (let i = 0; i < n; i++) for (let j = n - 1; j > i && at[j] - at[i] > limit * 2; j--) {
    if ((p[2 * i] - p[2 * j]) ** 2 + (p[2 * i + 1] - p[2 * j + 1]) ** 2 < limit * limit) return true;
  }
  return false;
};

/** となりの分割線との間が limit より狭いか。2本が出会う角のまわりは、狭くて当然なので調べない */
const squeezed = (p: Ring, q: Ring, limit: number) => {
  const np = p.length, nq = q.length, ends = [[0, 0], [0, nq - 2], [np - 2, 0], [np - 2, nq - 2]].filter(([i, j]) => Math.hypot(p[i] - q[j], p[i + 1] - q[j + 1]) < 1e-6);
  if (!ends.length) return false;
  const [i0] = ends[0], cx = p[i0], cy = p[i0 + 1], far = (limit * 2.5) ** 2;
  for (let i = 0; i < np; i += 2) {
    if ((p[i] - cx) ** 2 + (p[i + 1] - cy) ** 2 < far) continue;
    for (let j = 2; j < nq; j += 2) if (segDist2(p[i], p[i + 1], q[j - 2], q[j - 1], q[j], q[j + 1]) < limit * limit) return true;
  }
  return false;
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
