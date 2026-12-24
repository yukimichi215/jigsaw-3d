import { lab as labOf, toHex, type RGB } from '../core/color.ts';

/**
 * 色分けの仕上げ。「この色分けの絵を、画像と同じようにぼかしたら、元の画像と同じに見えるか」を物差しにして、
 * 境目の画素を1つずつ、合うほうの色へ動かす。
 * 輪郭線が途切れていれば、ぼかした絵は線の所だけ明るくなり、余計な色の筋があれば、そこだけ色が合わない。
 * どちらも同じ物差しで見つかるので、片方を直してもう片方が悪くなることがない。
 */

/** 色分けの境目1画素分の重さ。大きいほど、ギザギザや点が消えやすい */
const EDGE = 0.0016;
/** 最後に境目をなめらかにするときの、重さの倍率 */
const SMOOTH = 4;
/** 小さな部分を残すかどうかの境。元の画像の1画素分の広さを1として、合い方がこれだけ良くなるなら本物とみなす */
const KEEP = 0.03, KEEP_AREA = 0.005;
/** 線の途中の色のちがいを、本物とみなす境 */
const KEEP_LINE = 0.015;

/** 2色の境目にはさまれた筋を、にじみとみなす太さ。元の画像の画素の数 */
const BAND = 2.2;

/** 抜けた線を探すときの感度。小さいほど、淡い線まで拾う */
const SOW = 0.0006;

/** できあがりを元の画像と比べるとき、この差より大きければ「違って見える」とみなす。CLEAR は、はっきりした差 */
const APART = 0.07, CLEAR = 0.1;
/** 違って見える所を知らせる広さ（画素の数）。PATCH はひと続きの広さで、線なら2cmほど。SCATTER は散らばった所の合計 */
const PATCH = 550, SCATTER = 960;
/** にじみらしい色を知らせる広さ */
const FAINT = 150;

/** 線のわきに出る明るい縁の強さ。となりの色との差に対する割合 */
const HALO = 0.15;

const luma = (r: number, g: number, b: number): RGB => {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  return [y / 255, (0.564 * (b - y)) / 255, (0.713 * (r - y)) / 255];
};

/** luma の逆。表せない色は、明るさを保ったまま色みを弱めて収める */
const toRgb = ([y, cb, cr]: RGB): RGB => {
  const l = Math.min(1, Math.max(0, y)), r = cr / 0.713, b = cb / 0.564, d = [r, -(0.299 * r + 0.114 * b) / 0.587, b];
  const t = Math.min(1, ...d.map((v) => (v > 0 ? (1 - l) / v : v < 0 ? -l / v : 1)));
  return d.map((v) => (l + v * t) * 255) as RGB;
};

/** 片側だけのガウスぼかしの重み。[0] が中心 */
const kernel = (sigma: number): Float32Array => {
  const r = Math.max(1, Math.ceil(sigma * 2.4)), g = Float32Array.from({ length: r + 1 }, (_, i) => Math.exp(-(i * i) / (2 * sigma * sigma)));
  const sum = g.reduce((a, v) => a + v, 0) * 2 - g[0];
  return g.map((v) => v / sum);
};
/** 縦横にぼかす。端は、いちばん外の画素が続いているものとして扱う */
const blur = (src: Float32Array, w: number, h: number, g: Float32Array): Float32Array => {
  const r = g.length - 1, tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      let s = src[o + x] * g[0];
      if (x >= r && x + r < w) for (let q = 1; q <= r; q++) s += (src[o + x - q] + src[o + x + q]) * g[q];
      else for (let q = 1; q <= r; q++) s += (src[o + Math.max(0, x - q)] + src[o + Math.min(w - 1, x + q)]) * g[q];
      tmp[o + x] = s;
    }
  }
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) out[o + x] = tmp[o + x] * g[0];
    for (let q = 1; q <= r; q++) {
      const a = Math.max(0, y - q) * w, b = Math.min(h - 1, y + q) * w, v = g[q];
      for (let x = 0; x < w; x++) out[o + x] += (tmp[a + x] + tmp[b + x]) * v;
    }
  }
  return out;
};

export interface Settled {
  label: Int8Array;
  colors: RGB[];
}

export const settle = (label: Int8Array, rgb: Uint8ClampedArray, w: number, h: number, k: number, colors: RGB[]): Settled => {
  const n = w * h, K2 = k * k;
  let pal = colors.map((c) => luma(...c));
  const img = [0, 1, 2].map(() => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    const r = rgb[4 * i], g = rgb[4 * i + 1], b = rgb[4 * i + 2], y = 0.299 * r + 0.587 * g + 0.114 * b;
    img[0][i] = y / 255; img[1][i] = (0.564 * (b - y)) / 255; img[2][i] = (0.713 * (r - y)) / 255;
  }
  const inside = (i: number) => { const x = i % w; return x > 0 && x < w - 1 && i >= w && i < n - w; };
  const N8 = [-1, 1, -w, w, -w - 1, -w + 1, w - 1, w + 1], S = 1.11 * EDGE * k * 0.354, L8 = [S, S, S, S, S * 0.707, S * 0.707, S * 0.707, S * 0.707];
  /** 境目の重さの倍率 */
  let stiff = 1;
  const border = (i: number) => { const l = label[i]; return l >= 0 && inside(i) && (label[i - 1] !== l || label[i + 1] !== l || label[i - w] !== l || label[i + w] !== l); };

  // ---- 縮小や保存でくっきりさせた画像では、濃い線のすぐ外側が、まわりより少し明るく（または濃く）なる。
  // これを絵の一部と読まないよう、近くにある色の範囲からのはみ出しは、差の一部分まで切り捨てる
  const near = (() => {
    const R = Math.round(2.5 * k), bit = Int32Array.from(label, (l) => (l >= 0 ? 1 << l : 0));
    let from = bit;
    for (const [step, len, lines] of [[1, w, h], [w, h, w]] as const) {
      const to = new Int32Array(n);
      for (let q = 0; q < lines; q++) {
        const o = step === 1 ? q * w : q;
        for (let a = 0; a < len;) {
          let b = a;
          const m = from[o + a * step];
          while (b < len && from[o + b * step] === m) b++;
          for (let t = Math.max(0, a - R); t < Math.min(len, b + R); t++) to[o + t * step] |= m;
          a = b;
        }
      }
      from = to;
    }
    return from;
  })();
  const span = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const m = near[i];
    if (!(m & (m - 1))) continue;
    let r = span.get(m);
    if (!r) {
      const l = pal.filter((_, j) => m & (1 << j));
      span.set(m, r = [0, 1, 2].flatMap((c) => [Math.min(...l.map((p) => p[c])), Math.max(...l.map((p) => p[c]))]));
    }
    for (let c = 0; c < 3; c++) {
      const lo = r[2 * c], hi = r[2 * c + 1], v = img[c][i], cut = HALO * (hi - lo);
      if (v > hi) img[c][i] = Math.max(hi, v - cut); else if (v < lo) img[c][i] = Math.min(lo, v + cut);
    }
  }

  // ---- 画像のぼけ具合を、いまの色分けから見積もる。明るさと色みは別に調べる（JPEGは色みのほうが粗い）
  const rim: number[] = [];
  for (let i = 0; i < n; i++) if (border(i)) rim.push(i);
  const probe = rim.filter((_, q) => q % Math.ceil(rim.length / 2500) === 0);
  // 境目がなければ（線がまだ1本も見つかっていなければ）、まわりと違う画素が見つかってから調べる
  const fit = (chs: number[], list: number[]) => {
    let best = list[0], low = Infinity;
    for (const s of list) {
      const g = kernel(Math.max(0.45, s * k)), r = g.length - 1;
      let e = 0;
      for (const i of probe) {
        const x = i % w, y = (i - x) / w, m = chs.map(() => 0);
        for (let v = -r; v <= r; v++) {
          const o = Math.min(h - 1, Math.max(0, y + v)) * w, gv = g[Math.abs(v)];
          for (let u = -r; u <= r; u++) {
            const l = label[o + Math.min(w - 1, Math.max(0, x + u))];
            if (l >= 0) for (let c = 0; c < chs.length; c++) m[c] += pal[l][chs[c]] * gv * g[Math.abs(u)];
          }
        }
        for (let c = 0; c < chs.length; c++) e += Math.min(0.01, (img[chs[c]][i] - m[c]) ** 2);
      }
      if (e < low) { low = e; best = s; }
    }
    return Math.max(0.45, best * k);
  };
  const sy = fit([0], [0.4, 0.5, 0.6, 0.75, 0.95]), sc = Math.max(sy, fit([1, 2], [0.4, 0.6, 0.8, 1, 1.25]));
  const gs = [kernel(sy), kernel(sc), kernel(sc)];
  // 1画素の色を変えたときの、まわりへの影響の広がり
  const spread = gs.map((g) => {
    const r = g.length - 1, at = (q: number) => (Math.abs(q) > r ? 0 : g[Math.abs(q)]);
    return Float32Array.from({ length: 2 * r + 1 }, (_, d) => { let s = 0; for (let q = -r; q <= r; q++) s += at(q) * at(d - q); return s; });
  });
  const self = spread.map((s) => s[0] * s[0]);

  // ---- miss は「あとどれだけその色へ寄せたいか」。色を変えるたびに、まわりだけ書き直す
  let miss: Float32Array[] = [];
  const measure = () => {
    miss = img.map((im, c) => {
      const m = new Float32Array(n);
      for (let i = 0; i < n; i++) m[i] = label[i] >= 0 ? pal[label[i]][c] : im[i];
      const b = blur(m, w, h, gs[c]);
      for (let i = 0; i < n; i++) b[i] = im[i] - b[i];
      return blur(b, w, h, gs[c]);
    });
  };
  const gain = (i: number, b: number) => {
    const p = pal[label[i]], q = pal[b];
    let e = 0;
    for (let c = 0; c < 3; c++) { const d = q[c] - p[c]; e += d * d * self[c] - 2 * d * miss[c][i]; }
    const a = label[i];
    for (let t = 0; t < 8; t++) { const l = label[i + N8[t]]; e += stiff * L8[t] * ((l !== b ? 1 : 0) - (l !== a ? 1 : 0)); }
    return e;
  };
  const put = (i: number, b: number) => {
    const p = pal[label[i]], q = pal[b], x = i % w, y = (i - x) / w;
    label[i] = b;
    for (let c = 0; c < 3; c++) {
      const d = q[c] - p[c], s = spread[c], r = s.length - 1, m = miss[c];
      if (Math.abs(d) < 1e-4) continue;
      const u0 = Math.max(-r, -x), u1 = Math.min(r, w - 1 - x);
      for (let v = Math.max(-r, -y); v <= r && y + v < h; v++) {
        const f = d * s[Math.abs(v)], o = i + v * w;
        for (let u = u0; u <= u1; u++) m[o + u] -= f * s[u < 0 ? -u : u];
      }
    }
  };
  const best = (i: number, not = -1): [number, number] => {
    let to = -1, e = Infinity, seen = 0;
    const l = label[i];
    for (let t = 0; t < 8; t++) {
      const b = label[i + N8[t]];
      if (b < 0 || b === l || b === not || seen & (1 << b)) continue;
      seen |= 1 << b;
      const v = gain(i, b);
      if (v < e) { e = v; to = b; }
    }
    return [to, e];
  };
  const mark = new Uint8Array(n);
  /** 良くなるあいだ、境目の画素を動かす。log には動かす前の色を残す */
  const relax = (todo: number[], rounds: number, log?: [number, number][]): number => {
    let sum = 0;
    for (let r = 0; r < rounds && todo.length; r++) {
      const next: number[] = [];
      for (const i of todo) mark[i] = 0;
      for (const i of todo) {
        if (!inside(i) || label[i] < 0) continue;
        const [to, e] = best(i);
        if (to < 0 || e > -1e-6) continue;
        log?.push([i, label[i]]);
        put(i, to);
        sum += e;
        if (!mark[i]) { mark[i] = 1; next.push(i); }
        for (const d of N8) if (!mark[i + d]) { mark[i + d] = 1; next.push(i + d); }
      }
      todo = next;
    }
    for (const i of todo) mark[i] = 0;
    return sum;
  };
  const rims = () => { const l: number[] = []; for (let i = 0; i < n; i++) if (border(i)) l.push(i); return l; };
  // ---- 太い所（芯）と、細い所
  const R = Math.max(1, Math.round(1.3 * k));
  const cores = () => {
    const out = new Uint8Array(n), count = colors.map(() => 0);
    for (const [step, len, lines] of [[1, w, h], [w, h, w]] as const) for (let q = 0; q < lines; q++) {
      const o = step === 1 ? q * w : q;
      for (let a = 0; a < len;) {
        let b = a;
        const l = label[o + a * step];
        while (b < len && label[o + b * step] === l) b++;
        for (let t = a === 0 ? 0 : a + R; t < (b === len ? len : b - R); t++) out[o + t * step] += 1;
        a = b;
      }
    }
    for (let i = 0; i < n; i++) { out[i] = out[i] === 2 && label[i] >= 0 ? 1 : 0; if (out[i]) count[label[i]]++; }
    return { out, count };
  };
  /** 芯のない、細い所だけの部分 */
  const thin = (): number[][] => {
    const { out: core } = cores(), seen = new Uint8Array(n), parts: number[][] = [];
    for (let s = 0; s < n; s++) {
      if (seen[s] || label[s] < 0) continue;
      const c = label[s], list = [s];
      let solid = false;
      seen[s] = 1;
      for (let q = 0; q < list.length; q++) {
        const i = list[q];
        if (core[i]) solid = true;
        if (!inside(i)) { solid = true; continue; }
        for (const d of N8) if (!seen[i + d] && label[i + d] === c) { seen[i + d] = 1; list.push(i + d); }
      }
      if (!solid) parts.push(list);
    }
    return parts;
  };
  /**
   * 2つの色にはさまれた細い筋で、元の画像の色もその2つの混ざりなら、境目のにじみ。どちらかの色に分ける。
   * まっすぐな境目では、にじみの1列が同じ濃さで続くので、合い方だけで決めると独立した色に見えてしまう。
   */
  const unblend = () => {
    for (let r = 0; r < 3; r++) {
      const todo = new Set<number>();
      for (const list of thin()) {
        const c = label[list[0]], side = pal.map(() => 0);
        let rim = 0;
        for (const i of list) for (let t = 0; t < 4; t++) { const l = label[i + N8[t]]; if (l >= 0 && l !== c) { side[l]++; rim++; } }
        if (!rim || (2 * list.length) / rim > Math.max(1.4, BAND * k)) continue;
        const [a, b] = side.map((_, j) => j).sort((p, q) => side[q] - side[p]);
        if (b === undefined || side[b] < rim * 0.2) continue;
        // はさんでいる2色を結ぶ線から、どれだけ外れた色か。縁がくっきりしすぎた画像では、少しはみ出すこともある
        const p = pal[a], d = pal[b].map((v, j) => v - p[j]), l = d.reduce((s, x) => s + x * x, 0);
        const off = (q: number[]) => {
          const u = Math.min(1.1, Math.max(-0.2, d.reduce((s, x, j) => s + x * (q[j] - p[j]), 0) / l));
          return Math.hypot(...q.map((x, j) => x - p[j] - u * d[j]));
        };
        // 実際の画像の色が、割り当てた色よりも「2色の混ざり」にずっと近ければ、その色はそこにはない
        // できあがりで0.25mmほどの筋なら、明るさが2色の間にあるだけで、にじみとみなす（重ね塗りの境目は、まっすぐには混ざらない）
        const own = img.map((q) => list.reduce((s, i) => s + q[i], 0) / list.length), t = d[0] ? (own[0] - p[0]) / d[0] : 0;
        const slight = (2 * list.length) / rim < 2.6 && Math.abs(d[0]) > 0.25 && t > 0.1 && t < 0.9 ? 0.13 : 0.05;
        if (off(own) > Math.max(slight, 0.35 * off(pal[c]))) continue;
        for (const i of list) { put(i, gain(i, a) < gain(i, b) ? a : b); todo.add(i); for (const d of N8) todo.add(i + d); }
      }
      if (!todo.size) return;
      relax([...todo], 8);
    }
  };
  // ---- 細い所にしか使われていない色を、丸ごと別の色に置き換えてみる。線がぼけて薄く見えただけの色なら、
  // 濃い色の細い線に直しても、合い方は変わらない
  const darken = () => {
    const { count: thick } = cores(), area = colors.map(() => 0);
    for (const l of label) if (l >= 0) area[l]++;
    const order = colors.map((_, j) => j).filter((j) => area[j] && thick[j] <= 40 * K2).sort((a, b) => area[a] - area[b]);
    for (const c of order) {
      const at: number[] = [], side = colors.map(() => 0);
      for (let i = 0; i < n; i++) if (label[i] === c) { at.push(i); if (inside(i)) for (const d of N8) if (label[i + d] >= 0) side[label[i + d]]++; }
      if (!at.length || at.length > 9000 * K2) continue;
      side[c] = 0;
      const bg = side.indexOf(Math.max(...side)), p = pal[c], q = pal[bg];
      // となりの色から見て、同じ向きで、より離れた色
      const like = colors.map((_, t) => t).filter((t) => {
        if (t === c || t === bg || !area[t]) return false;
        const d = pal[t].map((v, i) => v - q[i]), l = d.reduce((a, v) => a + v * v, 0), u = d.reduce((a, v, i) => a + v * (p[i] - q[i]), 0) / l;
        return u > 0.25 && u < 1.1 && Math.hypot(...d.map((v, i) => p[i] - q[i] - u * v)) < 0.07;
      });
      for (const t of like) {
        const log: [number, number][] = [];
        let sum = 0;
        for (const i of at) { if (!inside(i)) continue; sum += gain(i, t); log.push([i, c]); put(i, t); }
        const todo = new Set<number>();
        for (const i of at) if (inside(i)) { todo.add(i); for (const d of N8) todo.add(i + d); }
        sum += relax([...todo], 10, log);
        if (sum < at.length * KEEP_AREA) { area[t] += at.length; area[c] = 0; break; }
        for (let q = log.length - 1; q >= 0; q--) put(log[q][0], log[q][1]);
      }
    }
  };

  // ---- 線がまるごと抜けている所を探し、いちばん合う色を置く。合う色がなければ、色の一覧に足す
  const dot: [number, number][] = [], rho = Math.max(0.5, 0.45 * k);
  for (let v = -Math.floor(rho); v <= rho; v++) for (let u = -Math.floor(rho); u <= rho; u++) if (u * u + v * v <= rho * rho) dot.push([u, v]);
  const at = (s: Float32Array, d: number) => (d < s.length ? s[d] : 0);
  const heavy = spread.map((s) => dot.reduce((a, [u, v]) => a + dot.reduce((b, [x, y]) => b + at(s, Math.abs(u - x)) * at(s, Math.abs(v - y)), 0), 0));
  const ring = 2 * Math.PI * rho * EDGE * k;
  const strong = (i: number) => miss[0][i] ** 2 + miss[1][i] ** 2 + miss[2][i] ** 2;
  const edge = Math.ceil(rho) + 1;
  /** 画素 i のまわりに足りない色。点（dot）の範囲で合計する */
  const wanting = (i: number) => miss.map((q) => dot.reduce((t, [u, v]) => t + q[i + v * w + u], 0));
  /** 画素 i の所に色 b の線があるとしたら、足りない分をどれだけ説明できるか。線の太さは自由なので、薄いほうへは割り引かない */
  const explain = (a: number, b: number, m: number[]) => {
    let p = 0, q = 0;
    for (let c = 0; c < 3; c++) { const d = pal[b][c] - pal[a][c]; p += d * m[c]; q += d * d * heavy[c]; }
    const u = q ? Math.min(1, p / q) : 0;
    return u < 0.25 ? 0 : 2 * u * p - u * u * q;
  };
  const sow = (add: boolean): RGB | null => {
    const lack: [number, number][] = [], spots: number[] = [], where = new Map<number, number>();
    for (let y = edge; y < h - edge; y++) for (let x = edge; x < w - edge; x++) {
      const i = y * w + x, a = label[i];
      if (a < 0 || strong(i) < 6e-4) continue;
      const m = wanting(i);
      if (!add) {
        if (pal.some((_, b) => explain(a, b, m) > SOW * K2 + ring)) { where.set(i, spots.length); spots.push(i); }
        continue;
      }
      let low = 0;
      pal.forEach((_, b) => { if (b !== a) low = Math.max(low, explain(a, b, m)); });
      const most = m.reduce((t, v, c) => t + (v * v) / heavy[c], 0);
      if (most > SOW * K2 && low < most * 0.6) lack.push([strong(i), i]);
    }
    if (!add) {
      // つながった1本の線には、1つの色を選ぶ。画素ごとに選ぶと、線の途中で色が入れかわる
      const seen = new Uint8Array(spots.length);
      for (let s = 0; s < spots.length; s++) {
        if (seen[s]) continue;
        const list = [s];
        seen[s] = 1;
        for (let q = 0; q < list.length; q++) for (const d of N8) { const t = where.get(spots[list[q]] + d); if (t !== undefined && !seen[t]) { seen[t] = 1; list.push(t); } }
        const score = pal.map(() => 0);
        for (const t of list) { const i = spots[t], m = wanting(i); pal.forEach((_, b) => { score[b] += explain(label[i], b, m); }); }
        const top = Math.max(...score);
        // どれでも同じくらい説明できるなら、いちばん控えめな色
        const main = pal.map((_, b) => b).filter((b) => score[b] > top * 0.97)
          .sort((p, q) => Math.hypot(...pal[p].map((v, c) => v - pal[label[spots[s]]][c])) - Math.hypot(...pal[q].map((v, c) => v - pal[label[spots[s]]][c])))[0];
        for (const t of list) {
          const i = spots[t], a = label[i], m = wanting(i), can = pal.map((_, b) => (b === a ? 0 : explain(a, b, m))), most = Math.max(...can);
          if (most < SOW * K2 + ring) continue;
          const to = can[main] > most * 0.7 ? main : can.indexOf(most);
          let e = 0;
          for (let c = 0; c < 3; c++) { const d = pal[to][c] - pal[a][c]; e += d * d * heavy[c] - 2 * d * m[c]; }
          if (e < 0) { for (const [u, v] of dot) { const j = i + v * w + u; if (label[j] === a) put(j, to); } } else put(i, to);
        }
      }
      return null;
    }
    if (lack.length < 14 * K2) return null;
    const top = lack.sort((p, q) => q[0] - p[0]).slice(0, Math.ceil(lack.length * 0.2)), [by, bb, br] = [0, 1, 2].map((c) => top.reduce((t, [, i]) => t + img[c][i], 0) / top.length);
    return toRgb([by, bb, br]);
  };
  measure();
  relax(rims(), 12);
  for (let r = 0; r < 5; r++) {
    sow(false);
    relax(rims(), 8);
    const c = colors.length < 24 && r < 4 ? sow(true) : null;
    if (!c) break;
    colors = [...colors, c];
    pal = colors.map((q) => luma(...q));
  }

  unblend();
  darken();

  // ---- 細い線にしか使われていない色は、ぼけて薄く読まれている。いちばん合う濃さに直す
  const { count } = cores();
  let moved = false;
  colors = colors.map((c, j) => {
    if (count[j] > 40 * K2) return c;
    const at: number[] = [];
    for (let i = 0; i < n; i++) if (label[i] === j) at.push(i);
    if (at.length < 6 * K2) return c;
    // 線の芯に近い画素ほど、となりの色が混ざらない。芯に近い2割だけを使い、混ざった分を引いて元の色を求める
    const some = at.filter((_, q) => q % Math.ceil(at.length / 1500) === 0), own = pal[j], y = [0, 0, 0];
    for (let ch = 0; ch < 3; ch++) {
      const g = gs[ch], r = g.length - 1;
      const seen = some.map((i) => {
        const x = i % w, y = (i - x) / w;
        let mine = 0, rest = 0;
        for (let v = -r; v <= r; v++) for (let u = -r; u <= r; u++) {
          const l = label[Math.min(h - 1, Math.max(0, y + v)) * w + Math.min(w - 1, Math.max(0, x + u))], a = g[Math.abs(v)] * g[Math.abs(u)];
          if (l === j) mine += a; else if (l >= 0) rest += a * pal[l][ch];
        }
        return [mine, own[ch] + ((img[ch][i] - rest) / mine - own[ch]) * Math.min(1, mine / 0.6)];
      }).sort((a, b) => b[0] - a[0]).slice(0, Math.ceil(some.length * 0.2)).map((q) => q[1]).sort((a, b) => a - b);
      y[ch] = seen[seen.length >> 1];
    }
    if (Math.hypot(...y.map((v, q) => v - own[q])) < 0.02) return c;
    moved = true;
    // ほとんど黒の線に残る色みは、となりの色のにじみ
    if (y[0] < 0.1) { y[1] *= 0.3; y[2] *= 0.3; }
    return toRgb(y as RGB);
  });
  // 細い線の色で、ほかの色とほとんど同じものは、1つの色にそろえる。同じ黒が2色に分かれて読まれるのを防ぐ
  {
    const area = colors.map(() => 0), side = colors.map(() => colors.map(() => 0)), lab = colors.map((c) => labOf(toHex(c))), into = colors.map((_, j) => j);
    for (let i = 0; i < n; i++) if (label[i] >= 0) { area[label[i]]++; if (inside(i)) for (let t = 0; t < 4; t++) { const l = label[i + N8[t]]; if (l >= 0 && l !== label[i]) side[label[i]][l]++; } }
    const order = colors.map((_, j) => j).filter((j) => area[j]).sort((a, b) => count[b] - count[a] || area[b] - area[a]);
    order.forEach((c, r) => {
      // 線にしか使われていない色か。太めの線には、少しだけ芯がある
      const line = (j: number) => count[j] < Math.max(40 * K2, area[j] * 0.45), slim = line(c);
      const rim = side[c].reduce((s, v) => s + v, 0);
      for (const t of order.slice(0, r)) {
        const p = lab[c], q = lab[t], tint = Math.hypot(p[1] - q[1], p[2] - q[2]), d = Math.hypot(p[0] - q[0], tint);
        // 下地とよく似た色の線は、わずかな差でも線として見えるので、下地には混ぜない。黒と、ほとんど黒の差は見分けにくい。
        // ただし、黒い線と濃い灰色の塗りは別の色なので、大きくちがってもまとめるのは線どうしだけにする
        const under = side[c][t] > rim * 0.4;
        // JPEGでは、暗い線の色みが、となりの塗りの色みに引きずられる。明るさがほぼ同じなら、同じ色とみなす
        // どちらにもはっきり色みがあれば（こげ茶と深緑など）、もともと別の色
        const drift = Math.min(Math.hypot(p[1], p[2]), Math.hypot(q[1], q[2])) < 0.02 ? 0.055 : 0.035;
        const same = Math.hypot(...colors[c].map((v, j) => v - colors[t][j])) < 14 || (Math.abs(p[0] - q[0]) < 0.03 && p[0] + q[0] < 0.7 && tint < drift);
        if (into[t] === t && (same || (slim && (d < (under || drift < 0.05 && p[0] + q[0] < 0.7 ? 0.04 : 0.065) || (p[0] + q[0] < 0.7 && tint < drift && d < (line(t) && !under ? 0.2 : 0.08)))))) { into[c] = t; moved = true; return; }
      }
    });
    if (moved) {
      for (let i = 0; i < n; i++) if (label[i] >= 0) label[i] = into[label[i]];
      pal = colors.map((c) => luma(...c));
      measure();
      relax(rims(), 8);
    }
  }

  darken();

  // ---- 1本の線の途中だけが別の色になっている所を、つながる先の色に直してみる
  for (const list of thin()) {
    const c = label[list[0]], side = pal.map(() => 0);
    if (list.length > 1500 * K2 || list.some((i) => label[i] !== c)) continue;
    let rim = 0;
    for (const i of list) for (const d of N8) { const l = label[i + d]; if (l >= 0 && l !== c) { side[l]++; rim++; } }
    const gap = (t: number) => Math.hypot(...pal[t].map((v, i) => v - pal[c][i]));
    // 線のわきの色よりも、いまの色に近い色だけを試す
    const beside = (t: number) => Math.min(...side.map((v, j) => (j !== t && v > rim * 0.15 ? gap(j) : Infinity)));
    // ぼけた線は薄くなることはあっても、濃くはならない。はっきりしたほうの色には直しやすく、逆は合い方が良くなるときだけにする
    const clear = (t: number, own: number) => side.reduce((s, v, j) => s + (j === t ? 0 : v * Math.hypot(...pal[j].map((x, i) => x - pal[own][i]))), 0);
    for (const t of side.map((_, j) => j).filter((j) => side[j] && side[j] <= rim * 0.6 && gap(j) < beside(j) * 0.8).sort((a, b) => gap(a) - gap(b))) {
      const log: [number, number][] = [], todo = new Set<number>();
      let sum = 0;
      for (const i of list) { sum += gain(i, t); log.push([i, c]); put(i, t); todo.add(i); for (const d of N8) todo.add(i + d); }
      sum += relax([...todo], 6, log);
      if (sum < (clear(t, t) > clear(t, c) ? list.length * KEEP_LINE : 0)) break;
      for (let q = log.length - 1; q >= 0; q--) put(log[q][0], log[q][1]);
    }
  }
  unblend();

  // ---- 小さな部分や細い筋は、なくしてみて、合い方がほとんど変わらなければ取り除く
  const parts = thin().filter((p) => p.length < 1500 * K2);
  let work = 4e5 * Math.max(1, K2);
  for (const list of parts.sort((a, b) => a.length - b.length)) {
    const c = label[list[0]];
    if (list.length > work || list.some((i) => label[i] !== c)) continue;
    work -= list.length;
    const log: [number, number][] = [];
    let sum = 0, left = list;
    // 外側から順に、となりの色へ
    while (left.length) {
      const now: number[] = [], rest: number[] = [];
      for (const i of left) (best(i, c)[0] >= 0 ? now : rest).push(i);
      if (!now.length) break;
      for (const i of now) { const [to, e] = best(i, c); if (to < 0) continue; log.push([i, c]); put(i, to); sum += e; }
      left = rest;
    }
    if (left.length) sum = Infinity;
    else {
      const near = new Set<number>();
      for (const i of list) { near.add(i); for (const d of N8) near.add(i + d); }
      sum += relax([...near], 6, log);
    }
    if (sum > K2 * KEEP + list.length * KEEP_AREA) for (let q = log.length - 1; q >= 0; q--) put(log[q][0], log[q][1]);
  }
  // 画素の半分にかかる境目では、1つおきのギザギザでも合い方は同じになる。最後に、なめらかなほうへそろえる
  stiff = SMOOTH;
  relax(rims(), 8);
  return { label, colors };
};

/** 境目の画素の、もう片方の色（side）と、label の色の割合（share） */
export interface Soft { side: Int8Array; share: Float32Array }

/** できあがりの色分けと元の画像を、ぼかして比べた差（2乗）。半分の大きさで計算する */
const blurred = (label: Int8Array, rgb: Uint8ClampedArray, w: number, h: number, k: number, colors: RGB[], soft?: Soft | null): { far: Float32Array; W: number; H: number } => {
  // ぼかすので、半分の大きさで比べれば足りる
  const W = w >> 1, H = h >> 1, n = W * H, pal = colors.map((c) => luma(...c)), g = kernel(Math.max(1.1, 0.65 * k)), d = [0, 1, 2].map(() => new Float32Array(n)), far = new Float32Array(n);
  for (let y = 0; y < 2 * H; y++) for (let x = 0; x < 2 * W; x++) {
    const i = y * w + x, j = (y >> 1) * W + (x >> 1), l = label[i];
    if (l < 0) continue;
    const p = pal[l], r = rgb[4 * i], g = rgb[4 * i + 1], b = rgb[4 * i + 2], v = 0.299 * r + 0.587 * g + 0.114 * b;
    d[0][j] += (v / 255 - p[0]) / 4; d[1][j] += ((0.564 * (b - v)) / 255 - p[1]) / 4; d[2][j] += ((0.713 * (r - v)) / 255 - p[2]) / 4;
    if (soft && soft.share[i] < 1) { const q = pal[soft.side[i]], t = (1 - soft.share[i]) / 4; for (let c = 0; c < 3; c++) d[c][j] -= (q[c] - p[c]) * t; }
  }
  for (const c of d) { const b = blur(c, W, H, g); for (let i = 0; i < n; i++) far[i] += b[i] * b[i]; }
  return { far, W, H };
};

/** ぼかして比べたとき、はっきり違う画素の数。2つの色分けの、どちらが元の画像に近いかを決めるのに使う */
export const misfit = (label: Int8Array, rgb: Uint8ClampedArray, w: number, h: number, k: number, colors: RGB[], soft?: Soft): number => {
  let c = 0;
  for (const v of blurred(label, rgb, w, h, k, colors, soft).far) if (v > APART * APART) c++;
  return c;
};

/**
 * できあがりの色分けと元の画像を、少し離れて見るようにぼかして比べ、はっきり違う所があるかを調べる。
 * 境目のわずかなずれはぼかすと消え、線の抜けや余計な線、色の取りちがえは残る。
 * 1か所が広く違う場合と、点線のように、小さな違いが絵のあちこちに続く場合の両方を見る。
 * sound は、本当の色と太さを確かめて引き直した線の所。画素の半分ほどの太さの差しかないので、調べない。
 */
export const differs = (label: Int8Array, rgb: Uint8ClampedArray, w: number, h: number, k: number, colors: RGB[], sound?: Uint8Array | null, soft?: Soft | null): boolean => {
  const { far, W, H } = blurred(label, rgb, w, h, k, colors, soft), n = W * H;
  if (sound) for (let i = 0; i < n; i++) if (sound[2 * ((i / W) | 0) * w + 2 * (i % W)]) far[i] = 0;
  return ([[APART, PATCH, Infinity], [CLEAR, PATCH, SCATTER]] as const).some(([apart, one, all]) => {
    const bad = Uint8Array.from(far, (v) => (v > apart * apart ? 1 : 0));
    let most = 0, sum = 0;
    for (let s = 0; s < n; s++) {
      if (!bad[s]) continue;
      const list = [s];
      bad[s] = 0;
      for (let q = 0; q < list.length; q++) for (const d of [-1, 1, -W, W, W + 1, W - 1, 1 - W, -1 - W]) if (bad[list[q] + d]) { bad[list[q] + d] = 0; list.push(list[q] + d); }
      most = Math.max(most, list.length);
      if (list.length > 3) sum += list.length;
    }
    return most * 4 > one || sum * 4 > all;
  });
};

/**
 * にじみらしい色が残っているか。ごく細い線にだけ使われ、まわりの色と、絵にあるもっとはっきりした色との
 * ちょうど間にある色は、細い線がぼけて薄く読まれたものかもしれない。
 */
export const faded = (label: Int8Array, w: number, h: number, colors: RGB[]): boolean => {
  const pal = colors.map((c) => luma(...c)), area = pal.map(() => 0), side = pal.map(() => pal.map(() => 0));
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, l = label[i];
    if (l < 0) continue;
    area[l]++;
    for (const j of [i - 1, i + 1, i - w, i + w]) if (label[j] >= 0 && label[j] !== l) side[l][label[j]]++;
  }
  return pal.some((p, c) => {
    const rim = side[c].reduce((s, v) => s + v, 0), q = pal[side[c].indexOf(Math.max(...side[c]))];
    if (area[c] < FAINT || (2 * area[c]) / rim > 3) return false;
    return pal.some((o, t) => {
      const d = o.map((v, i) => v - q[i]), l = d.reduce((s, v) => s + v * v, 0), u = d.reduce((s, v, i) => s + v * (p[i] - q[i]), 0) / l;
      return t !== c && area[t] > 0 && l > 0.04 && u > 0.2 && u < 0.85 && Math.hypot(...d.map((v, i) => p[i] - q[i] - u * v)) < 0.06;
    });
  });
};

/** 境目に1画素だけ出た歯や、1画素だけ欠けた所をならす。1画素ずつ順に直すので、1つおきの歯は、つながった1列になる */
const comb = (label: Int8Array, w: number, h: number) => {
  for (let r = 0; r < 2; r++) for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, l = label[i];
    let same = 0, other = -1, mixed = false;
    for (const j of [i - 1, i + 1, i - w, i + w]) if (label[j] === l) same++; else if (other < 0) other = label[j]; else if (other !== label[j]) mixed = true;
    if (l >= 0 && other >= 0 && same < 2 && !mixed) label[i] = other;
  }
};

/**
 * できあがりで約0.35mmより細い線（長いほうを1400画素、150mmとして3画素まで）が、あちこちにあるか。
 * これより細い線は、画像に元の色や形が残りきらないので、きれいに読めたとは言いきれない。
 */
export const hairlines = (found: Int8Array, w: number, h: number): boolean => {
  const n = w * h, slim = new Uint8Array(n), label = found.slice();
  // 太い線のふちの歯を、細い線と数えないようにする
  comb(label, w, h);
  for (const [step, len, lines] of [[1, w, h], [w, h, w]] as const) for (let q = 0; q < lines; q++) {
    const o = step === 1 ? q * w : q;
    for (let a = 0, b = 0; a < len; a = b) {
      const l = label[o + a * step];
      while (b < len && label[o + b * step] === l) b++;
      if (l >= 0 && a > 0 && b < len && b - a <= 3) for (let t = a; t < b; t++) slim[o + t * step] = 1;
    }
  }
  let sum = 0;
  for (let s = 0; s < n; s++) {
    if (!slim[s]) continue;
    const c = label[s], list = [s];
    slim[s] = 0;
    for (let q = 0; q < list.length; q++) {
      const x = list[q] % w;
      for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) {
        const j = list[q] + v * w + u;
        if (x + u >= 0 && x + u < w && slim[j] && label[j] === c) { slim[j] = 0; list.push(j); }
      }
    }
    // とがった角の先などの短い所は数えない
    if (list.length > 90) sum += list.length;
  }
  return sum > 400;
};

/**
 * 細い線が、よく似た別の色（背景の薄緑など）に置き換わっていないか。
 * 線の画素は両わきの色とまじって薄く写るので、まじり方で説明できる分を除き、残った色のずれだけを見る。
 */
export const tinted = (label: Int8Array, rgb: Uint8ClampedArray, w: number, h: number, colors: RGB[]): boolean => {
  const c = colors.length, sums = new Float64Array(c * c * 4);
  for (const [step, len, lines] of [[1, w, h], [w, h, w]] as const) for (let q = 0; q < lines; q++) {
    const o = step === 1 ? q * w : q;
    for (let a = 0, b = 0; a < len; a = b) {
      const l = label[o + a * step];
      while (b < len && label[o + b * step] === l) b++;
      if (l < 0 || !a || b >= len || b - a > 6 || label[o + (a - 1) * step] !== label[o + b * step] || label[o + b * step] < 0) continue;
      const i = 4 * (o + ((a + b) >> 1) * step), t = 4 * (l * c + label[o + b * step]);
      for (let v = 0; v < 3; v++) sums[t + v] += rgb[i + v];
      sums[t + 3]++;
    }
  }
  for (let l = 0; l < c; l++) for (let s = 0; s < c; s++) {
    const t = 4 * (l * c + s), n = sums[t + 3];
    if (n < Math.max(w, h)) continue;
    const d = colors[l].map((v, i) => v - colors[s][i]), m = d.map((_, i) => sums[t + i] / n - colors[s][i]);
    const u = d.reduce((e, v, i) => e + v * m[i], 0) / (d.reduce((e, v) => e + v * v, 0) || 1);
    if (Math.hypot(...d.map((v, i) => m[i] - u * v)) > TINT) return true;
  }
  return false;
};
/** 線の色が変わったとみなす、色のずれ（0〜441） */
const TINT = 14;
