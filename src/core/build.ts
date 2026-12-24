import type { CrossSection, ManifoldToplevel } from '../../vendor/manifold/manifold.d.ts';
import { boardRing } from './board.ts';
import { mergeColors, pickColors } from './color.ts';
import { artLines, cutKey, digest, makeCells, reuseCells, saveCut, type Cells } from './cut.ts';
import { digitRings } from './digits.ts';
import { auditStl, stl, threeMF, type Audit, type ColoredItem, type Mesh, type Placed } from './formats.ts';
import { area, bounds, hitBox, inRings, ringsDist, thin, EMPTY_BOX, type Box } from './geom.ts';
import { pack } from './pack.ts';
import { meshVolume, stack, type Slab } from './solid.ts';
import type {
  BuildResult, Check, Doc, ExportFile, ExportKind, Inspection, LayoutResult, Part, PieceModel, Ring, Settings, Shape,
} from './types.ts';
import { zip } from './zip.ts';

type CS = CrossSection;
type V2 = [number, number];

const toV2 = (r: Ring): V2[] => {
  const o: V2[] = [];
  for (let i = 0; i < r.length; i += 2) o.push([r[i], r[i + 1]]);
  return o;
};
const toRing = (p: readonly (readonly number[])[]): Ring => p.flatMap((v) => [v[0], v[1]]);

/** 高さの段。下から順に重なる */
interface Tier { top: number; section: CS; colors: { id: number; section: CS }[] }

interface Plan {
  board: CS;
  pieces: CS[];
  tiers: Tier[];
  /** 細すぎて印刷できない面積の割合。色ごと */
  lost: Map<number, number>;
  layout: LayoutResult;
  cutArea: number;
  /** ピースどうしが重なっている面積(mm²) */
  overlap: number;
  /** 細かすぎて、となりとくっついてしまう部分 */
  crushed: CS;
}

/** 1ピース分の断面。solid は一体の立体、parts は色ごとの部品 */
interface PieceCut { solid: Slab[]; parts: { color: number; slabs: Slab[] }[] }

/** となり合う段のふちを、これだけずつ内側へずらす(mm)。印刷には影響しない小ささで、面どうしが重なるのを防ぐ */
const STEP = 0.005;
/** これより細い部分は、立体にする前に取り除く(mm) */
const TINY = 0.03;

/** 色どうしの重なりのずれで出る筋は、幅がこの2倍に満たない(mm)。描いた線は、これより太くしてから計算する */
const HAIR = 0.07;
/** 図形どうしの間のすき間は、幅がこの2倍以上あれば絵の一部とみなす(mm) */
const GAP = 0.03;
/** 色の付いた部分の最小の厚み(mm)。土台と同じ高さや彫り込みの色も、この厚みの色層を持つ */
const SKIN = 0.6;

/** ピースのふちに残る色のかけらは、この広さ(mm²)より小さく、差し渡しも1.4mmまでなら、となりの色にする */
const CRUMB = 0.6;

export class Engine {
  private trash: { delete(): void }[] = [];
  private kept: { delete(): void }[] = [];
  private planKey: unknown[] = [];
  /** 計算のもとにした、覚えてあった分け方の印 */
  private planCut: string | undefined;
  private plan: Plan | null = null;
  private solids: { pieces: Mesh[]; tray: Mesh | null; volumes: number[]; trayVolume: number; audits: Audit[] } | null = null;
  private cuts: PieceCut[] | null = null;
  private regionKey: unknown[] = [];
  private regions: { map: Map<number, CS>; before: Map<number, CS>; lost: Map<number, number>; thin: { id: number; section: CS }[]; raw: CS; /** 描いた線（太らせた分も含む） */ strokes: Map<number, CS> } | null = null;
  private regionKept: { delete(): void }[] = [];
  private wasm: ManifoldToplevel;

  /** 進み具合の知らせ先。割合は0〜1 */
  onProgress: (label: string, ratio: number) => void = () => {};
  private last = 0;

  constructor(wasm: ManifoldToplevel) { this.wasm = wasm; }

  private progress(label: string, ratio: number) {
    const now = Date.now();
    if (now - this.last < 120) return;
    this.last = now;
    this.onProgress(label, ratio);
  }

  private t<T extends { delete(): void }>(o: T): T { this.trash.push(o); return o; }
  private sweep(keep: Set<unknown> = new Set()) {
    const rest = this.trash.filter((o) => keep.has(o));
    for (const o of this.trash) if (!keep.has(o)) o.delete();
    this.trash = [];
    return rest;
  }

  private cs(rings: Ring[], rule: 'EvenOdd' | 'NonZero' | 'Positive' = 'NonZero'): CS {
    const list = rings.filter((r) => r.length >= 6).map(toV2);
    return list.length ? this.t(new this.wasm.CrossSection(list, rule)) : this.empty();
  }
  private empty(): CS { return this.t(this.wasm.CrossSection.square([0, 0])); }
  private rings(c: CS): Ring[] { return c.toPolygons().map(toRing); }
  private union(a: CS[]): CS {
    return a.length === 1 ? a[0] : a.length ? this.t(this.wasm.CrossSection.union(a)) : this.empty();
  }
  /** 重なりがないとわかっているピースを、1つの断面にまとめる。union より速い */
  private join(a: CS[]) { return this.cs(a.flatMap((c) => this.rings(c))); }
  private add(a: CS, b: CS) { return this.t(a.add(b)); }
  private sub(a: CS, b: CS) { return this.t(a.subtract(b)); }
  private and(a: CS, b: CS) { return this.t(a.intersect(b)); }
  private grow(a: CS, d: number, join: 'Round' | 'Miter' = 'Round') {
    const run = (c: CS) => this.t(c.offset(d, join, 2, Math.max(12, Math.min(64, Math.ceil(Math.abs(d) * 16) * 4))));
    const out = run(a);
    // 計算部品は、いちばん端の輪郭の向きで内と外を見分ける。穴やくずが端に触れていると取りちがえ、縮めるはずが空になったり広がったりする。
    // 結果がおかしいときは、離れた場所に目印の四角を置いて、向きをまちがえないようにしてやり直す
    if (d < 0 ? !out.isEmpty() && out.area() <= a.area() : out.area() >= a.area()) return out;
    const b = a.bounds(), far = 50 + Math.abs(d) * 4, x = b.min[0], y0 = b.min[1] - far, y1 = b.max[1] + far, w = 10 + Math.abs(d) * 2;
    if (!Number.isFinite(x + y0 + y1)) return out;
    const mark = (y: number) => [x, y - w, x + 2 * w, y - w, x + 2 * w, y + w, x, y + w];
    return this.cs(this.rings(run(this.cs([...this.rings(a), mark(y0 - w), mark(y1 + w)]))).filter((r) => r[1] > y0 + far / 2 && r[1] < y1 - far / 2));
  }
  /** 計算の誤差や重なりのすき間でできる、目に見えない小さな島と穴を取り除く */
  private tidy(a: CS, min = 0.01) {
    const all = this.rings(a), kept = all.filter((r) => Math.abs(area(r)) > min);
    return kept.length === all.length ? a : this.cs(kept);
  }
  private simple(a: CS, e: number) { return this.t(a.simplify(e)); }

  /** 太さが 2r に満たない線を、両側へ by ずつ太らせる。あとの計算で、くずと一緒に消えてしまわないようにする */
  private fatten(c: CS, r: number, by = r) {
    const hair = this.rings(this.sub(c, this.grow(this.simple(this.grow(c, -r, 'Miter'), r * 0.1), r * 1.05, 'Miter')))
      // とがった角の先に残る、ごく短い切れ端は線ではない
      .filter((q) => { const b = bounds([q]); return Math.hypot(b[2] - b[0], b[3] - b[1]) > r * 8; });
    return hair.length ? this.add(c, this.grow(this.cs(hair), by)) : c;
  }

  /**
   * 細い部分の輪郭のうち、その色の図形 own のふちに当たる割合。
   * 手前の図形どうしの間からのぞいたすき間なら0に近く、手前の図形の端からわずかにはみ出しただけなら半分ほど、線そのものなら1に近い
   */
  private ownEdge(r: CS, own: CS, reach = 0.08): number {
    const rim = this.sub(this.grow(r, reach, 'Miter'), r), a = rim.area();
    return a > 0 ? this.sub(rim, own).area() / a : 0;
  }

  /** 取り込んだ図形や描いた線を、重なりのない輪郭に整える */
  normalize(shapes: Shape[], frame: Box | null): Shape[] {
    const out: Shape[] = [];
    try {
      const clip = frame && this.cs([[frame[0], frame[1], frame[2], frame[1], frame[2], frame[3], frame[0], frame[3]]]);
      let points = 0;
      for (const [i, s] of shapes.entries()) {
        if (i % 20 === 0) this.progress('絵を読み取っています', i / shapes.length);
        const start = this.trash.length;
        let c = this.cs(s.rings, s.rule === 'evenodd' ? 'EvenOdd' : 'NonZero');
        for (const k of s.clips ?? []) c = this.and(c, this.cs(k.rings, k.rule === 'evenodd' ? 'EvenOdd' : 'NonZero'));
        const b = bounds(s.rings), size = Math.max(b[2] - b[0], b[3] - b[1], 1e-6);
        // 取り込みのときは、印刷では表せない細かさ（150mmの板で0.015mmほど）を省いて軽くする
        const whole = frame ? Math.max(frame[2] - frame[0], frame[3] - frame[1]) : 0;
        if (whole) c = this.fatten(c, whole * 3e-4);
        if (clip) c = this.and(c, clip);
        c = this.simple(c, frame ? Math.max(whole * 1e-4, size * 2e-5) : size * 2e-5);
        const rings = this.rings(c).filter((r) => Math.abs(area(r)) > 1e-9);
        points += rings.reduce((q, r) => q + r.length / 2, 0);
        if (points > 500000) throw new Error('TOO_HEAVY');
        if (rings.length && size > whole * 0.0008) out.push({ id: s.id, rings, rule: 'nonzero', color: s.color });
        for (const o of this.trash.splice(start)) o.delete();
      }
      return out;
    } finally { this.sweep(); }
  }

  /** 似た色をまとめて、指定の数まで減らす。戻り値は「元の色 → まとめ先」。base があれば、土台の色も1色に数える */
  reduce(doc: Pick<Doc, 'shapes' | 'colors'>, max: number, base?: string): Map<number, number> {
    const weight = new Map<number, number>();
    let total = 0;
    for (const s of doc.shapes) {
      if (s.color === null) continue;
      const a = Math.abs(s.rings.reduce((q, r) => q + area(r), 0));
      weight.set(s.color, (weight.get(s.color) ?? 0) + a);
      total += a;
    }
    for (const [k, v] of weight) weight.set(k, v / (total || 1));
    return base ? pickColors(doc.colors, weight, max, base) : mergeColors(doc.colors, weight, max);
  }

  private place(doc: Doc, board: Box) {
    const s = doc.settings, m = Math.min(s.margin, (board[2] - board[0]) * 0.45, (board[3] - board[1]) * 0.45);
    const w = board[2] - board[0] - 2 * m, h = board[3] - board[1] - 2 * m;
    const sx = w / doc.artW, sy = h / doc.artH;
    const scale = s.fit === 'cover' ? Math.max(sx, sy) : Math.min(sx, sy);
    return { scale, ox: board[0] + m + (w - doc.artW * scale) / 2, oy: board[1] + m + (h - doc.artH * scale) / 2 };
  }

  /** 見えている色の範囲を求める（mm、yは下向き） */
  private colorRegions(doc: Doc, pos: { scale: number; ox: number; oy: number }) {
    const s = doc.settings;
    const key = [doc.shapes, pos.scale, pos.ox, pos.oy, s.thicken, s.nozzle];
    if (this.regions && key.every((k, i) => k === this.regionKey[i])) return this.regions;
    for (const o of this.regionKept) o.delete();
    this.regionKept = [];
    this.regions = null;
    // 呼び出し元が使っている図形まで片付けないよう、片付けの対象を分ける
    const outer = this.trash;
    this.trash = [];
    try {
      return this.findRegions(doc, pos, key);
    } finally {
      this.sweep();
      this.trash = outer;
    }
  }

  /** 細い部分が多すぎる絵では、目につく長いものから順に、頂点の合計が上限に収まるだけを残す */
  private keepLongest(list: { id: number; section: CS }[], limit: number) {
    if (list.reduce((n, q) => n + q.section.numVert(), 0) <= limit) return;
    const all = list.flatMap(({ id, section }) => this.rings(section).map((r) => {
      const b = bounds([r]);
      return { id, r, size: Math.hypot(b[2] - b[0], b[3] - b[1]) };
    })).sort((a, b) => b.size - a.size);
    let n = 0;
    const kept = all.filter((q) => (n += q.r.length / 2) <= limit);
    for (const q of list) q.section = this.cs(kept.filter((k) => k.id === q.id).map((k) => k.r));
  }

  /** 広い所から先細りになっているだけの部分（線と線の間のくさび形など）を外し、細いまま続くすき間だけを残す */
  private solidSlits(part: CS, whole: CS, half: number): CS {
    const list = this.rings(part).filter((r) => area(r) > 0);
    if (!list.length || list.length > 600) return part;
    const wide = this.grow(this.sub(whole, this.grow(part, 0.01, 'Miter')), 0.06), drop = list.filter((r) => {
      // ゆるやかに細くなる長い帯は、途中で切ると段が目立つので残す
      const b = bounds([r]);
      if (Math.hypot(b[2] - b[0], b[3] - b[1]) > half * 15) return false;
      const me = this.cs([r]);
      const touch = this.and(me, wide).area() / 0.05;
      return touch > half * 1.5 && touch < half * 3.2;
    });
    return drop.length ? this.sub(part, this.grow(this.cs(drop), 0.002, 'Miter')) : part;
  }

  private findRegions(doc: Doc, pos: { scale: number; ox: number; oy: number }, key: unknown[]) {
    const s = doc.settings;

    // 図形ごとに、手前で重なっている図形だけを引いて、見えている部分を求める
    const map = (r: Ring) => r.map((v, i) => v * pos.scale + (i % 2 ? pos.oy : pos.ox));
    const list = doc.shapes.map((sh) => { const rings = sh.rings.map(map); return { color: sh.color, rings, box: bounds(rings) }; }).reverse();
    const seen = new Map<number, CS[]>(), owns = new Map<number, CS[]>();
    const above: CS[] = [], drawn = new Map<number, CS[]>(), ahead = new Map<number, CS[]>(), inks = new Map<number, CS[]>(), half = s.nozzle / 2;
    const total = list.length;
    // 頂点の多い絵ほど、印刷に影響しない範囲（最大0.04mm）で粗くする
    const fine = Math.min(0.04, Math.max(0.015, list.reduce((n, q) => n + q.rings.reduce((k, r) => k + r.length / 2, 0), 0) * 5e-7));
    let all: CS | null = null, allCount = 0;
    list.forEach((q, i) => {
      if (i % 40 === 0) this.progress('絵の重なりを計算しています', i / total);
      const mark = this.trash.length;
      let me = this.cs(q.rings);
      // 図形そのものが細いところは、描いた線とみなす
      const slim = this.sub(me, this.grow(this.simple(this.grow(me, -half * 1.1, 'Miter'), 0.01), half * 1.1 + 0.03, 'Miter'));
      if (!slim.isEmpty()) me = this.fatten(this.fatten(me, HAIR * 0.6, HAIR), HAIR * 1.1, HAIR * 0.5);
      me = this.simple(me, fine);
      const hits: number[] = [];
      for (let k = 0; k < i; k++) if (hitBox(list[k].box, q.box)) hits.push(k);
      let vis = me;
      if (hits.length > 150) {
        // 多くの図形が乗っているときは、手前全部をまとめたものを使い回す
        all = this.wasm.CrossSection.union([...(all ? [all] : []), ...above.slice(allCount)]);
        this.trash.push(all);
        allCount = i;
        vis = this.sub(me, all);
      } else if (hits.length) vis = this.sub(me, this.union(hits.map((k) => above[k])));
      const empty = vis.isEmpty();
      if (q.color !== null && !empty) seen.set(q.color, [...(seen.get(q.color) ?? []), vis]);
      above.push(me);
      if (q.color !== null) owns.set(q.color, [...(owns.get(q.color) ?? []), me]);
      let line: CS | null = null, front: CS | null = null;
      if (q.color !== null && !empty && !slim.isEmpty()) {
        line = this.and(this.grow(slim, HAIR * 1.5, 'Miter'), vis);
        drawn.set(q.color, [...(drawn.get(q.color) ?? []), line]);
        // 線の手前にある図形のうち、線のすぐわきの部分。太らせた線が、手前の図形に食い込まないようにする
        const near = box(line), over = hits.filter((k) => list[k].color !== q.color && hitBox(list[k].box, near, half));
        if (over.length) front = this.and(this.union(over.map((k) => above[k])), this.grow(line, half * 1.2));
        if (front && !front.isEmpty()) ahead.set(q.color, [...(ahead.get(q.color) ?? []), front]);
      }
      // 分割線に沿うと消えることのある太さの線。太らせる線よりも、もう少し太いものまで含む
      let ink: CS | null = null;
      if (q.color !== null && !empty) {
        const w = this.widest(s) / 2, body = this.grow(this.simple(this.grow(me, -w, 'Miter'), 0.02), w + 0.04, 'Miter');
        ink = this.and(this.sub(me, body), vis);
        if (!ink.isEmpty()) inks.set(q.color, [...(inks.get(q.color) ?? []), ink]);
      }
      const keep = new Set<unknown>([me, line, ink, front, empty ? null : vis, all]);
      this.trash.splice(mark).forEach((o) => { if (keep.has(o)) this.trash.push(o); else o.delete(); });
    });
    const by = seen;
    const out = new Map<number, CS>(), lost = new Map<number, number>();
    const thinParts: { id: number; section: CS }[] = [];
    const extra: { id: number; section: CS; rest?: boolean }[] = [];
    let done = 0;
    for (const [id, list] of by) {
      this.progress('細い線を調べています', done++ / by.size);
      const c = this.tidy(this.union(list));
      const wide = this.grow(this.simple(this.grow(c, -half * 1.1, 'Miter'), 0.01), half * 1.1, 'Miter');
      const narrow = this.sub(c, this.grow(wide, 0.03, 'Miter'));
      // 色どうしの境目にできる、ごく細いくずは数えない
      let real = this.grow(this.simple(this.grow(narrow, -HAIR, 'Miter'), 0.01), HAIR, 'Miter');
      // ただし、手前の図形どうしの間に細く見せたすき間（タイルの目地など）は、もっと細くても絵の一部として残す
      const mine = owns.get(id)!;
      if (mine.length <= 300 && narrow.numVert() < 20000) {
        const slit = this.sub(this.grow(this.simple(this.grow(narrow, -GAP, 'Miter'), 0.005), GAP, 'Miter'), this.grow(real, 0.02, 'Miter'));
        const list = this.rings(slit).filter((r) => { const b = bounds([r]); return area(r) > 0 && Math.hypot(b[2] - b[0], b[3] - b[1]) > 1.5; });
        if (list.length && list.length <= 300) {
          const own = this.union(mine), kept = list.filter((r) => this.ownEdge(this.and(this.cs([r]), slit), own) < 0.2);
          if (kept.length) real = this.add(real, this.and(slit, this.cs(kept)));
        }
      }
      const a = c.area();
      if (a > 0) lost.set(id, real.area());
      if (!real.isEmpty()) thinParts.push({ id, section: real });
      out.set(id, c);
    }
    this.keepLongest(thinParts, 8000);
    // もとの太さに応じて太らせる量を変える。一律に太らせると、線と線のすき間まで埋まりやすい
    const open = (c: CS, r: number) => this.grow(this.simple(this.grow(c, -r, 'Miter'), 0.01), r + 0.01, 'Miter');
    // 引き算の誤差で残る、幅のない筋を取り除く。残したまま太らせると、線の太さのこぶになる
    const wipe = (c: CS, r: number) => this.grow(this.grow(c, -r, 'Miter'), r * 1.05, 'Miter');
    if (s.thicken) for (const { id, section } of thinParts) {
      const line = this.and(section, this.union(drawn.get(id) ?? []));
      // 描いた線と、線と線の間に細くのぞいた背景とを分ける。背景のほうは、線を太らせて余った場所にだけ広げる
      for (const [part, rest] of [[line, false], [this.solidSlits(wipe(this.sub(section, line), 0.015), out.get(id)!, half), true]] as const) {
        if (part.isEmpty()) continue;
        // もとの太さによらず、できあがりがほぼ同じ太さになるように、細い所ほど多く太らせる
        const thicken = (c: CS, times: number) => {
          const list: CS[] = [];
          let left = c, was = 0;
          for (const k of [0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 0.95, 1.05, 1.15]) {
            const thick = k > 1.1 ? this.empty() : this.and(left, open(part, half * k)), slim = wipe(this.sub(left, thick), 0.004);
            if (!slim.isEmpty()) list.push(this.grow(slim, times * half * Math.max(0.05, 1.1 - (was + k) / 2)));
            left = thick; was = k;
            if (left.isEmpty()) break;
          }
          return this.union(list);
        };
        let fat = thicken(part, 1);
        const front = rest ? [] : ahead.get(id) ?? [];
        if (front.length) {
          // 太らせた分は、手前の図形に食い込ませない。片側をふさがれた線は反対側へ倍だけ太らせ、両側ともふさがれたときだけ食い込ませる
          const wall = this.sub(this.union(front), part), slim = (c: CS) => {
            const list = this.rings(this.sub(part, open(c, half * 0.75))).filter((r) => { const b = bounds([r]); return area(r) > 0 && Math.hypot(b[2] - b[0], b[3] - b[1]) > 5 * s.nozzle; });
            return list.length ? this.and(part, this.cs(list)) : this.empty();
          };
          const both = fat;
          fat = this.sub(both, wall);
          const one = slim(fat);
          if (!one.isEmpty()) {
            fat = this.add(fat, this.sub(thicken(one, 2), wall));
            const none = slim(fat);
            if (!none.isEmpty()) fat = this.add(fat, thicken(none, 1));
          }
        }
        extra.push({ id, rest, section: this.simple(fat, fine) });
      }
    }
    const before = new Map(out), strokes = new Map([...out.keys()].flatMap((id): [number, CS][] => { const l = [...extra.filter((e) => e.id === id && !e.rest).map((e) => e.section), ...(inks.get(id) ?? [])]; return l.length ? [[id, this.union(l)]] : []; }));
    const raw = this.tidy(this.union([...out.values()]));
    // 太らせた線を重ねる。描いた線を先に、その中では手前の線を先に置く
    if (extra.length) {
      const own = new Map<number, CS>();
      let later = this.empty();
      for (const e of [...extra.filter((q) => !q.rest), ...extra.filter((q) => q.rest)]) {
        const mine = this.sub(e.section, later);
        own.set(e.id, own.has(e.id) ? this.add(own.get(e.id)!, mine) : mine);
        later = this.add(later, e.section);
      }
      done = 0;
      for (const [id, c] of out) {
        this.progress('細い線を太らせています', done++ / out.size);
        const rest = this.sub(c, later), mine = own.get(id);
        out.set(id, mine ? this.add(rest, mine) : rest);
      }
    }
    this.regionKept = this.sweep(new Set<unknown>([...out.values(), ...before.values(), ...thinParts.map((t) => t.section), ...strokes.values(), raw]));
    this.regionKey = key;
    this.regions = { map: out, before, lost, thin: thinParts, raw, strokes };
    return this.regions;
  }

  /**
   * 細い線が分割線に沿うと、両側に残る幅が狭すぎて線が消える。そこだけピースの内側へ広げて、線をつなげる。
   * 広げる量は、分割線がまん中を通る所でいちばん多く、線のふちへ近づくほど0までなだらかに減らす。
   * 点から線までの距離を e、分割線の切り口までの距離を s とすると、e <= (s - w) / 2 の範囲を足せばそうなる（w = 線の太さ - すき間 - 残したい幅）
   */
  private mendLines(s: Settings, map: Map<number, CS>, pieces: CS[], strokes: Map<number, CS>): Map<number, CS> {
    if (!s.thicken || [...map.values()].reduce((q, c) => q + c.numVert(), 0) > 60000) return map;
    const least = this.least(s) * 1.12, widest = this.widest(s);
    const open = (c: CS, r: number) => this.grow(this.simple(this.grow(c, -r, 'Miter'), 0.004), r + 0.002, 'Miter');
    const rough = pieces.map((p) => this.simple(p, 0.01)), all = this.join(rough), b = all.bounds();
    const sheet = this.cs([[b.min[0] - 1, b.min[1] - 1, b.max[0] + 1, b.min[1] - 1, b.max[0] + 1, b.max[1] + 1, b.min[0] - 1, b.max[1] + 1]]);
    const inner = (d: number) => this.join(rough.map((p) => this.grow(p, -d, 'Miter')));
    const near = this.sub(sheet, inner(1.5));
    // 切り口からの深さごとの帯
    const steps = 8, deep = Array.from({ length: steps + 1 }, (_, i) => (i ? inner((least * i) / steps) : all));
    const rims = deep.slice(1).map((d, i) => this.sub(deep[i], d));
    const out = new Map(map), adds = new Map<number, CS>();
    for (const [id, c] of map) {
      const own = strokes.get(id), part = own ? this.and(c, near) : this.empty();
      // 描いた線だけを直す。図形の間から細くのぞいた帯は、先細りのことが多く、広げるとでこぼこになる
      if (!own || part.isEmpty()) continue;
      const kept = open(this.and(part, all), least / 2);
      // 分割線に沿って長く消えている所だけを直す。ななめに横切るだけの所は、そのままのほうがきれい
      const thin = this.and(this.sub(part, this.grow(open(part, widest / 2), 0.03, 'Miter')), this.grow(own, 0.3));
      if (thin.isEmpty()) continue;
      const gone = this.grow(this.simple(this.grow(this.sub(thin, this.grow(kept, s.gap / 2 + least * 0.75)), -0.04, 'Miter'), 0.004), 0.04, 'Miter');
      const long = this.rings(gone).filter((r) => { const q = bounds([r]); return area(r) > 0 && Math.hypot(q[2] - q[0], q[3] - q[1]) > 0.5; });
      if (!long.length) continue;
      const zone = this.grow(this.simple(this.cs(long), 0.02), 2.2);
      const adding: CS[] = [], bands = rims.map((q) => this.and(q, zone));
      let rest = this.simple(this.and(thin, this.grow(zone, 0.5)), 0.003);
      for (let w = widest; w > s.nozzle * 0.6 && !rest.isEmpty(); w -= 0.05) {
        // 太さが w 前後の線
        const line = open(rest, Math.max(0, (w - 0.05) / 2));
        rest = this.sub(rest, this.grow(line, 0.02, 'Miter'));
        if (line.isEmpty()) continue;
        const spare = w - 0.025 - s.gap - least;
        for (let i = 0; i < steps; i++) {
          const e = ((least * (i + 0.5)) / steps - spare) / 2;
          if (e > 0.004) adding.push(this.and(this.grow(line, e), bands[i]));
        }
      }
      let add = this.and(this.grow(this.simple(this.grow(this.union(adding), 0.12), 0.01), -0.12), all);
      if (add.isEmpty()) continue;
      // 広げたために、となりの線との間がつぶれるなら、そこは広げない
      const close = (q: CS) => this.grow(this.simple(this.grow(q, least * 0.6), 0.01), -least * 0.6);
      const local = this.and(part, this.grow(zone, 1)), whole = this.add(local, this.union(adding));
      const tight = this.grow(this.simple(this.grow(this.sub(close(whole), this.add(whole, close(local))), -0.02, 'Miter'), 0.004), 0.02, 'Miter');
      if (!tight.isEmpty()) add = this.grow(this.simple(this.grow(this.sub(add, this.grow(tight, least)), -0.02, 'Miter'), 0.004), 0.02, 'Miter');
      if (!add.isEmpty()) adds.set(id, add);
    }
    for (const [id, more] of adds) {
      let add = more;
      // ほかの線は削らない
      for (const [k, c] of map) if (k !== id && adds.has(k)) add = this.sub(add, c);
      for (const [k, c] of out) out.set(k, k === id ? this.add(c, add) : this.sub(c, add));
    }
    return out;
  }
  /** ピースの上に残す色の、いちばん細い幅(mm) */
  private least(s: Settings) { return s.nozzle * 0.7; }
  /** これより細い線は、まん中を分割線が通ると、両側とも細くなりすぎて消える */
  private widest(s: Settings) { return this.least(s) * 1.12 * 2 + s.gap; }

  private makeTiers(doc: Doc, board: CS, map: Map<number, CS>): Tier[] {
    const s = doc.settings;
    const top = (h: number) => +Math.max(s.base + h, 0.8).toFixed(4);
    const e = s.nozzle / 2 * 0.9;
    const heights = new Map<number, { id: number; section: CS }[]>();
    for (const c of doc.colors) {
      const r = map.get(c.id);
      if (!r) continue;
      const k = top(c.height);
      heights.set(k, [...(heights.get(k) ?? []), { id: c.id, section: this.and(r, board) }]);
    }
    const colored = this.tidy(this.union([...heights.values()].flat().map((c) => c.section)));
    const bare = this.sub(board, colored);
    const bareTop = top(0);
    heights.set(bareTop, [...(heights.get(bareTop) ?? []), { id: -1, section: bare }]);
    const order = [...heights].sort((a, b) => b[0] - a[0]);
    // 上の段から順に「この高さ以上の範囲」を作る。細い溝は埋める
    const above: { top: number; section: CS; list: { id: number; section: CS }[] }[] = [];
    let acc = this.cs([]);
    order.forEach(([z, list], i) => {
      this.progress('高さごとに分けています', i / order.length);
      let sec: CS;
      if (i === order.length - 1) sec = board;
      else {
        // 印刷できない細かなくずを落とす。角は丸めずに残す
        const own = list.map((l) => this.and(l.section, this.grow(this.grow(l.section, -0.1, 'Miter'), 0.16, 'Miter')));
        const raw = this.tidy(this.union([acc, ...own]));
        const closed = this.grow(this.simple(this.grow(raw, e, 'Miter'), 0.01), -e, 'Miter');
        const gaps = this.rings(this.sub(closed, this.grow(raw, 0.01, 'Miter'))).filter((r) => Math.abs(area(r)) > 0.03);
        sec = gaps.length ? this.and(this.add(raw, this.grow(this.cs(gaps), 0.02, 'Miter')), board) : raw;
        sec = this.tidy(sec);
      }
      acc = sec;
      above.push({ top: z, section: sec, list });
    });
    return above.map((a, i) => {
      const next = i ? above[i - 1].section : null;
      let rest = next ? this.sub(a.section, next) : a.section;
      const colors: Tier['colors'] = [];
      a.list.forEach((l, k) => {
        if (k === a.list.length - 1) { colors.push({ id: l.id, section: rest }); return; }
        const mine = this.and(rest, this.grow(l.section, 0.02));
        colors.push({ id: l.id, section: mine });
        rest = this.sub(rest, mine);
      });
      return { top: a.top, section: a.section, colors: colors.filter((c) => c.section.area() > 1e-4) };
    }).reverse();
  }

  private getPlan(doc: Doc): Plan {
    const s = doc.settings;
    const { bedW: _w, bedD: _d, baseHex: _h, lockRatio: _l, ratio: _r, ...shape } = s;
    const key = [doc.shapes, JSON.stringify([doc.colors.map((c) => [c.id, c.height]), shape, doc.artW, doc.artH])];
    if (this.plan && key.every((k, i) => k === this.planKey[i]) && (doc.cut?.id === this.planCut || doc.cut?.id === this.plan.layout.cut?.id)) return this.plan;
    for (const o of this.kept) o.delete();
    this.kept = [];
    this.plan = null;
    this.solids = null;
    this.cuts = null;

    let W = s.width, H = s.height;
    let board: CS, pos: { scale: number; ox: number; oy: number };
    if (s.board === 'silhouette' && doc.shapes.some((q) => q.color !== null)) {
      // 絵の輪郭に余白を付けた形。離れた部分は、余白でつながる範囲で1枚にする
      const art = bounds(doc.shapes.filter((q) => q.color !== null).flatMap((q) => q.rings));
      const m = Math.max(1, Math.min(s.margin, W * 0.3));
      const scale = (W - 2 * m) / (art[2] - art[0]);
      H = (art[3] - art[1]) * scale + 2 * m;
      pos = { scale, ox: m - art[0] * scale, oy: m - art[1] * scale };
      const map = this.colorRegions(doc, pos).map;
      const all = this.union([...map.values()]);
      const fat = this.grow(this.grow(all, m + 4), -4);
      const outer = this.rings(fat).filter((r) => area(r) > 0);
      board = this.simple(this.cs(outer), 0.02);
      const b = board.bounds();
      // 溝を埋めた結果で外寸が変わらないよう、位置だけ合わせる
      W = Math.max(W, b.max[0]);
      H = Math.max(H, b.max[1]);
    } else {
      const ring = boardRing(s.board === 'silhouette' ? 'round' : s.board, W, H);
      board = this.cs([ring]);
      pos = this.place(doc, bounds([ring]));
    }
    const { map: whole, before, lost, thin: narrow, raw, strokes } = this.colorRegions(doc, pos);
    this.progress('ピースに分けています', 0);
    const boardRings = this.rings(board);
    const edge = boardRings.map((r) => thin([...r, r[0], r[1]], 0.08).slice(0, -2));
    let shrunk: CS[] = [], cutArea = 0, split = 1, overlap = 0;
    const outers = (f: CS) => this.rings(f).filter((r) => area(r) > 0);
    const inset = (frags: CS[], gap: number) => frags.map((f) => this.simple(this.grow(this.grow(this.simple(f, 0.012), -gap / 2 - TINY, 'Miter'), TINY), 0.004)).filter((f) => f.area() > 1);
    /** 板を切って、正しく分けられたかを調べる */
    const chop = (cells: Ring[]) => {
      const frags = this.fragments(cells, board, s);
      // 面積の合計だけでは、重なりと欠けが打ち消し合って見逃す。重なりは直接調べる
      overlap = frags.reduce((q, f) => q + f.area(), 0) - this.union(frags).area();
      cutArea = frags.reduce((q, f) => q + f.area(), 0) / board.area();
      shrunk = inset(frags, s.gap);
      split = shrunk.filter((f) => outers(f).length > 1).length;
      return frags;
    };
    const wrong = () => Math.abs(cutArea - 1) > 0.002 || split > 0 || overlap > 0.05;

    // 前に決めた分け方があれば、それを使う。決め直すのは、個数などを変えたときと、板や絵が大きく変わって合わなくなったときだけ
    const mark = digest(doc.shapes.flatMap((q) => q.rings)), design = cutKey(s), old = doc.cut?.key === design ? doc.cut : null;
    const plain = () => artLines(doc.shapes.flatMap((q) => q.rings.map((r) => r.map((v, k) => v * pos.scale + (k % 2 ? pos.oy : pos.ox)))), W, H);
    let cut = old;
    if (old) {
      const same = old.art === mark && Math.max(...[pos.scale / old.scale - 1, pos.ox - old.ox, pos.oy - old.oy, W - old.w, H - old.h].map(Math.abs)) < 1e-6;
      const got = reuseCells(old, W, H, edge, s, pos, same ? null : plain);
      const frags = got && chop(got.cells);
      if (!frags || wrong()) cut = null;
      // すき間を変えただけで結果が変わらないよう、折れやすさは、分け方を決めたときのすき間で比べる
      else if (!same && this.weakPieces(s.gap === old.gap ? shrunk : inset(frags, old.gap)).length > old.weak) cut = null;
    }
    if (!cut) {
      const art = s.dodge ? artLines([...whole.values()].flatMap((c) => this.rings(c)), W, H) : undefined;
      // 試し印刷のあとで、すき間を少し広げても折れやすくならないよう、余裕を見て決める
      const room = s.dodge ? Math.max(s.gap, 0.3) : s.gap;
      let best: { weak: number; shrunk: CS[]; cutArea: number; overlap: number; made: Cells } | null = null, sound = 0, made!: Cells;
      // 折れやすいピースを減らすための、やり直しの回数。ピースが多いときは、時間がかかるわりに減らないので、ひかえる
      const tries = s.count > 150 ? 0 : s.count > 60 ? 1 : 3;
      // 分割線が重なってピースどうしが重なる場合や、くびれてちぎれたピースがある場合は、利用者に頼まず自動でやり直す
      for (let k = 0; k < 8; k++) {
        made = makeCells(W, H, edge, {
          layout: s.layout, tab: s.tab, count: s.count, seed: s.seed + k * 7919, tabSize: s.tabSize, jitter: s.jitter, gap: room, art,
        });
        const frags = chop(made.cells);
        if (wrong()) continue;
        if (!s.dodge) break;
        // できたピースを、書き出し前の検査と同じ方法で調べ、折れやすいものがあれば、別の分け方も試して少ないほうを使う
        const weak = this.weakPieces(s.gap === room ? shrunk : inset(frags, room)).length;
        if (!best || weak < best.weak) best = { weak, shrunk, cutArea, overlap, made };
        if (!weak || ++sound > tries) break;
      }
      if (best) ({ shrunk, cutArea, overlap, made } = best);
      cut = saveCut(made, { key: design, art: mark, ...pos, w: W, h: H, gap: room, weak: best?.weak ?? this.weakPieces(shrunk).length }, s.tab, s.dodge ? plain() : undefined);
    }
    const pieces = shrunk
      // どうしてもちぎれるときは、いちばん大きいかたまりだけを残す
      .map((f) => {
        const o = outers(f);
        return o.length < 2 ? f : this.and(f, this.cs([o.reduce((a, b) => (area(b) > area(a) ? b : a))]));
      })
      .map((c) => ({ c, b: c.bounds() }))
      .sort((a, b) => {
        // 左上から右下へ番号を振る
        const rowH = Math.sqrt((W * H) / s.count);
        const ra = Math.round((a.b.min[1] + a.b.max[1]) / 2 / rowH), rb = Math.round((b.b.min[1] + b.b.max[1]) / 2 / rowH);
        return ra - rb || a.b.min[0] - b.b.min[0];
      }).map((p) => p.c);
    this.progress('色の高さを計算しています', 0.1);
    const map = this.mendLines(s, whole, pieces, strokes);
    const tiers = this.makeTiers(doc, board, map);

    // もとの絵で細かった部分が、仕上がりでも同じ色で残っているかを調べる
    const half = s.nozzle * 0.475;
    const bare = this.sub(board, raw);
    const bareThin = this.sub(bare, this.grow(this.simple(this.grow(bare, -half, 'Miter'), 0.01), half + 0.03, 'Miter'));
    const owner = [...narrow.map((n) => n.id), -1];
    const missing = [...narrow, { id: -1, section: bareThin }].map((n) => {
      const now = this.union(tiers.flatMap((t) => t.colors.filter((c) => c.id === n.id).map((c) => c.section)));
      return this.sub(this.and(n.section, board), this.grow(now, 0.03, 'Miter'));
    });
    // 太らせた線の間にあったすき間のように、太らせる前はあったのに、近くに同じ色がまったく残っていない部分
    if ([...before.values()].reduce((q, c) => q + c.numVert(), 0) < 60000) for (const [id, c] of [...before, [-1, bare] as const]) {
      const now = this.union(tiers.flatMap((t) => t.colors.filter((q) => q.id === id).map((q) => q.section)));
      missing.push(this.sub(this.and(c, board), this.grow(now, half + 0.1, 'Miter')));
      owner.push(id);
    }
    // 手前の図形の端からわずかにはみ出した色は、なくなっても絵は変わらないので数えない
    const crushed = this.union(missing.map((m, i) => {
      const open = this.grow(this.simple(this.grow(m, -0.04, 'Miter'), 0.01), 0.04, 'Miter'), list = this.rings(open).filter((r) => area(r) > 0.03);
      if (owner[i] === -1 || !list.length || list.length > 300) return open;
      const own = this.union(doc.shapes.filter((q) => q.color === owner[i]).map((q) => this.cs(q.rings.map((r) => r.map((v, k) => v * pos.scale + (k % 2 ? pos.oy : pos.ox))))));
      return this.sub(open, this.grow(this.cs(list.filter((r) => { const e = this.ownEdge(this.and(this.cs([r]), open), own); return e > 0.25 && e < 0.75; })), 0.02, 'Miter'));
    }));

    const layout: LayoutResult = {
      board: boardRings, pieces: pieces.map((p) => this.rings(p)), ...pos, width: W, height: H, cut,
    };
    this.kept = this.sweep(new Set<unknown>([board, crushed, ...pieces, ...tiers.flatMap((t) => [t.section, ...t.colors.map((c) => c.section)])]));
    this.plan = { board, pieces, tiers, lost, layout, cutArea, overlap, crushed };
    this.planKey = key;
    this.planCut = doc.cut?.id;
    return this.plan;
  }

  /** 分割線で板を切り、小さすぎる切れ端はとなりのピースにくっつける */
  private fragments(cells: Ring[], board: CS, s: Settings): CS[] {
    let list: { c: CS; a: number; len: number }[] = [];
    const mk = (c: CS) => ({ c, a: c.area(), len: this.rings(c).reduce((q, r) => q + perimeter(r), 0) });
    for (const cell of cells) {
      const x = this.and(this.cs([cell]), board);
      if (x.isEmpty()) continue;
      for (const d of x.decompose()) list.push(mk(this.t(d)));
    }
    list = list.filter((f) => f.a > 0.01);
    const avg = board.area() / s.count, small = avg * 0.32;
    for (let guard = 0; guard < 500; guard++) {
      list.sort((a, b) => a.a - b.a);
      const i = list.findIndex((f) => f.a < small && !(f as { solo?: boolean }).solo);
      if (i < 0) break;
      const f = list[i], fb = box(f.c);
      let best = -1, shared = 0.5, merged: CS | null = null;
      list.forEach((g, j) => {
        if (j === i || !hitBox(fb, box(g.c), 0.01)) return;
        const u = this.add(f.c, g.c);
        const len = (f.len + g.len - this.rings(u).reduce((q, r) => q + perimeter(r), 0)) / 2;
        if (len > shared) { shared = len; best = j; merged = u; }
      });
      if (best < 0) { (f as { solo?: boolean }).solo = true; continue; }
      const m = mk(merged!);
      list = list.filter((_, j) => j !== i && j !== best);
      list.push(m);
    }
    return list.map((f) => f.c);
  }

  layout(doc: Doc): LayoutResult {
    try { return this.getPlan(doc).layout; } finally { this.sweep(); }
  }

  /** 断面を、立体に使う輪郭にする。yを上向きに変え、保存の精度（単精度）にそろえる */
  private loops(c: CS, h: number): Ring[] {
    const list = this.rings(c).map((r) => {
      const o: Ring = [];
      for (let i = r.length - 2; i >= 0; i -= 2) {
        const x = Math.fround(r[i]), y = Math.fround(h - r[i + 1]), n = o.length;
        if (!n || Math.hypot(x - o[n - 2], y - o[n - 1]) > 2e-4) o.push(x, y);
      }
      while (o.length > 2 && Math.hypot(o[0] - o[o.length - 2], o[1] - o[o.length - 1]) <= 2e-4) o.length -= 2;
      return o;
    }).filter((r) => r.length >= 6 && Math.abs(area(r)) > 1e-4);
    // 輪郭どうしが1点で触れているところは、それぞれ内側へごくわずかに（段のずれより小さく）離す
    const count = new Map<string, number>(), key = (x: number, y: number) => `${Math.round(x * 1000)},${Math.round(y * 1000)}`;
    for (const r of list) for (let i = 0; i < r.length; i += 2) count.set(key(r[i], r[i + 1]), (count.get(key(r[i], r[i + 1])) ?? 0) + 1);
    if (![...count.values()].some((n) => n > 1)) return list;
    return list.map((r) => r.map((v, i) => {
      const x = i & ~1, n = r.length;
      if (count.get(key(r[x], r[x + 1]))! < 2) return v;
      const a = (x + n - 2) % n, b = (x + 2) % n, dx = r[b] - r[a], dy = r[b + 1] - r[a + 1], l = Math.hypot(dx, dy) || 1;
      return Math.fround(v + ((i & 1 ? dx : -dy) / l) * 0.0015);
    }));
  }
  /** 糸のように細い部分と、1点だけで触れ合う部分をなくす。inset は内側へずらす量 */
  private clean(c: CS, r = TINY, inset = 0.002) {
    return this.grow(this.simple(this.grow(this.simple(c, 0.0005), -r), 0.001), r - inset);
  }
  private mesh(slabs: Slab[]): Mesh {
    return stack(slabs, (p) => this.wasm.triangulate(p));
  }

  /** 大きな断面を、ピースごとの範囲に手早く切り分ける */
  private distribute(c: CS, boxes: Box[], ids: number[], out: (i: number, c: CS) => void) {
    if (ids.length === 1 || c.numVert() < 300) { for (const i of ids) out(i, c); return; }
    const b = ids.map((i) => boxes[i]).reduce((p, q) => [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.max(p[2], q[2]), Math.max(p[3], q[3])] as Box);
    const ax = b[2] - b[0] > b[3] - b[1] ? 0 : 1;
    const order = [...ids].sort((i, j) => boxes[i][ax] + boxes[i][ax + 2] - boxes[j][ax] - boxes[j][ax + 2]);
    const m = order.length >> 1;
    for (const half of [order.slice(0, m), order.slice(m)]) {
      const q = half.map((i) => boxes[i]).reduce((p, r) => [Math.min(p[0], r[0]), Math.min(p[1], r[1]), Math.max(p[2], r[2]), Math.max(p[3], r[3])] as Box);
      const rect = this.cs([[q[0] - 1, q[1] - 1, q[2] + 1, q[1] - 1, q[2] + 1, q[3] + 1, q[0] - 1, q[3] + 1]]);
      this.distribute(this.and(c, rect), boxes, half, out);
    }
  }

  /** すべてのピースの断面を求める */
  private getCuts(doc: Doc, plan: Plan): PieceCut[] {
    if (this.cuts) return this.cuts;
    const n = plan.pieces.length, all = plan.pieces.map((_, i) => i), boxes = plan.pieces.map(box);
    const local = plan.tiers.map((t) => t.colors.map((q) => {
      const list = new Array<CS>(n);
      this.distribute(q.section, boxes, all, (i, c) => { list[i] = c; });
      return list;
    }));
    this.cuts = plan.pieces.map((p, i) => {
      this.progress('立体を作っています', i / n);
      const start = this.trash.length;
      const cut = this.cutPiece(doc, plan, p, i, local.map((l) => l.map((q) => q[i])));
      for (const o of this.trash.splice(start)) o.delete();
      return cut;
    });
    return this.cuts;
  }

  /**
   * ピースの中を、どの色も印刷できる幅を持つように分け直す。
   * 先に、色ごとに十分な幅のある部分を確保する。残った細い切れ端だけを、となりの色に渡す。
   * こうすると、幅の足りている線が、まわりの都合で別の色や高さに変わることがない
   */
  private settle(p: CS, local: CS[][], r: number): CS[][] {
    const out = local.map((l) => l.map((c) => {
      const mine = this.and(p, c);
      return mine.isEmpty() ? mine : this.and(this.grow(this.simple(this.grow(mine, -r, 'Miter'), 0.003), r + 0.003, 'Miter'), mine);
    }));
    // 切れ目のわきに少しだけ残った色のかけらは、印刷しても粒にしかならない。となりの色に渡す
    let core: CS | null = null;
    const own = out.map((l, k) => l.map((c, j) => {
      const bits = c.isEmpty() ? [] : this.rings(c).filter((q) => { const a = area(q), b = bounds([q]); return a > 0 && a < CRUMB && Math.hypot(b[2] - b[0], b[3] - b[1]) < 1.4; });
      if (!bits.length) return c;
      core ??= this.grow(p, -0.05);
      const edge = bits.filter((q) => { const b = this.cs([q]); return this.sub(b, core!).area() > 0.004; });
      if (!edge.length) return c;
      // 細い線の切れ端は、消すと線が途切れて見えるので残す。広い形の端と、線でもごく短い粒だけを対象にする
      const b = bounds(edge), near = this.and(local[k][j], this.cs([[b[0] - 2, b[1] - 2, b[2] + 2, b[1] - 2, b[2] + 2, b[3] + 2, b[0] - 2, b[3] + 2]]));
      const fat = this.grow(this.simple(this.grow(near, -r * 2.7, 'Miter'), 0.01), r * 2.7 + 0.02, 'Miter'), drop = edge.filter((q) => { const e = this.cs([q]), v = bounds([q]); return (e.area() < CRUMB / 3 && Math.hypot(v[2] - v[0], v[3] - v[1]) < 0.9) || this.and(e, fat).area() > e.area() * 0.5; });
      return drop.length ? this.sub(c, this.grow(this.cs(drop), 0.002, 'Miter')) : c;
    }));
    // いちばん上の段に、ノズルの太さほどの粒しかないと、印刷しても何もない層になる。その段は立てない
    for (let k = own.length - 1; k > 0 && own[k].every((c) => c.isEmpty() || this.rings(c).every((q) => area(q) < CRUMB / 3)); k--) own[k] = own[k].map(() => this.empty());
    const was = out.map((l) => [...l]);
    // 渡す相手がないとき（ピースのほとんどがかけらのとき）は、そのままにする
    if (own.flat().some((c) => c.area() > CRUMB)) own.forEach((l, k) => { out[k] = l; });
    // 切り口に沿って細く残った部分が、となりより低いときは、そのまま残す。となりへ渡すと、まっすぐな線のわきに、切り口まで届く段ができる
    const rim = this.sub(p, this.grow(p, -0.03));
    local.forEach((l, k) => l.forEach((c, j) => {
      const mine = this.and(p, c), bits = mine.isEmpty() ? [] : this.rings(this.sub(mine, this.union(out.flat()))).filter((q) => area(q) > 0.002);
      if (!bits.length) return;
      const keep = this.rings(this.edgeStrips(this.cs(bits), rim));
      if (!keep.length) return;
      const high = this.union(out.slice(k + 1).flat()), low = this.union(out.slice(0, k).flat());
      const ok = keep.filter((q) => { const g = this.grow(this.cs([q]), 0.02); return this.and(g, low).area() <= this.and(g, high).area(); });
      if (ok.length) out[k][j] = this.union([out[k][j], this.and(this.cs(ok), mine)]);
    }));
    // 残った切れ端は、つながった1かたまりごとに、いちばん長く接している色へ丸ごと渡す。分けて渡すと、境目がでこぼこになる
    let left = this.sub(p, this.union(out.flat()));
    for (let pass = 0; pass < 3 && left.area() > 0.001; pass++) {
      const bits = this.rings(left).filter((q) => area(q) > 1e-5).map((q) => ({ q, b: bounds([q]), best: 0, k: -1, j: -1 }));
      if (!bits.length) break;
      const reach = 0.02, near = this.grow(left, reach, 'Miter');
      out.forEach((l, k) => l.forEach((c, j) => {
        const touch = c.isEmpty() ? [] : this.rings(this.and(near, c)), sum = new Map<(typeof bits)[number], number>();
        for (const t of touch) {
          const a = Math.abs(area(t)), tb = bounds([t]);
          let to: (typeof bits)[number] | null = null, d = reach * 3;
          for (const bit of bits) if (hitBox(tb, bit.b, reach * 2)) { const e = ringsDist([bit.q], t[0], t[1]); if (e < d) { d = e; to = bit; } }
          if (to) sum.set(to, (sum.get(to) ?? 0) + a);
        }
        for (const [bit, a] of sum) if (a > bit.best) { bit.best = a; bit.k = k; bit.j = j; }
      }));
      const given: CS[] = [];
      out.forEach((l, k) => l.forEach((c, j) => {
        const mine = bits.filter((q) => q.k === k && q.j === j);
        if (!mine.length) return;
        const more = this.and(left, this.cs(mine.map((q) => q.q)));
        given.push(more);
        l[j] = this.union([c, this.and(this.grow(more, 0.004, 'Miter'), this.sub(p, this.union(out.flatMap((m, u) => m.filter((_, v) => u !== k || v !== j)))))]);
      }));
      if (!given.length) break;
      left = this.sub(left, this.union(given));
    }
    // 近くに受け取る色がなかったかけらは、もとの色に戻す
    if (left.area() > 0.001) out.forEach((l, k) => l.forEach((c, j) => {
      const back = this.and(left, was[k][j]);
      if (!back.isEmpty()) out[k][j] = this.add(c, back);
    }));
    return out;
  }

  /** 細い切れ端のうち、ピースのふち rim に沿っているもの */
  private edgeStrips(c: CS, rim: CS): CS {
    const list = this.rings(c).filter((q) => area(q) > 0);
    return this.cs(list.filter((q) => { const b = bounds([q]); return this.and(this.cs([q]), rim).area() > 0.025 * Math.min(0.3, Math.hypot(b[2] - b[0], b[3] - b[1]) * 0.4); }));
  }

  private cutPiece(doc: Doc, plan: Plan, p: CS, index: number, local: CS[][]): PieceCut {
    const s = doc.settings, H = plan.layout.height, { tiers } = plan;
    const r = this.least(s) / 2;
    const areas = this.settle(p, local, r);
    const above: CS[] = [];
    for (let k = tiers.length - 1, sum = this.empty(); k > 0; k--) above[k] = sum = this.union([sum, ...areas[k]]);
    // ピースごとに段の形を整える。ふちに残る細い溝は埋め、細い盛り上がりは低いほうへ落とす
    const level: CS[] = [p], rim = this.sub(p, this.grow(p, -0.03));
    for (let k = 1; k < tiers.length; k++) {
      const prev = level[k - 1], lower = this.sub(p, above[k]);
      const wide = this.simple(this.grow(this.simple(this.grow(lower, -r * 0.9), 0.004), r * 0.93), 0.004);
      const strips = this.edgeStrips(this.simple(this.sub(lower, wide), 0.004), rim), low = strips.isEmpty() ? wide : this.union([wide, this.grow(strips, 0.006, 'Miter')]);
      let c = low.isEmpty() ? this.grow(p, -STEP * k) : this.grow(this.simple(this.grow(this.sub(p, low), -r * 0.9), STEP * 0.2), r * 0.9 - STEP * k);
      // 下の段のふちに触れていると面がつぶれるので、必ず内側に離す
      if (this.sub(c, this.grow(prev, -STEP * 0.4, 'Miter')).area() > 1e-9) c = this.clean(this.and(c, this.grow(prev, -STEP)), TINY, STEP);
      if (c.area() < 0.1) break;
      // 段のずれ(STEP)より十分小さい範囲で点を間引く。間引かないと、段を重ねるごとに点が増え続ける
      level.push(this.simple(c, STEP * 0.3));
    }
    const ring = level.map((c) => this.loops(c, H));

    // 色ごとの部品
    const caps: { color: number; c: CS; z0: number; z1: number }[] = [];
    level.forEach((c, k) => {
      let rest = level[k + 1] ? this.sub(c, level[k + 1]) : c;
      const t = tiers[k];
      t.colors.forEach((q, j) => {
        let mine = rest;
        if (j < t.colors.length - 1) { mine = this.and(rest, areas[k][j]); rest = this.sub(rest, mine); }
        if (q.id === -1) return;
        // 0.3mm角ほどに満たない点は、印刷に出ないので置かない
        const x = this.tidy(this.clean(this.simple(mine, 0.002)), 0.08);
        if (!x.isEmpty()) caps.push({ color: q.id, c: this.simple(x, 0.002), z0: t.top > s.base + 1e-6 ? s.base : t.top - SKIN, z1: t.top });
      });
    });

    const bottom = (flat: number): Slab | null => {
      if (!s.foot && !s.numbers) return null;
      const z = s.numbers ? Math.max(2 * s.layer, 0.4) : s.layer;
      if (z >= flat - 0.2) return null;
      const f = this.clean(p, Math.max(s.foot, 0.01) + TINY, Math.max(s.foot, 0.01));
      const loops = this.loops(f, H);
      if (!loops.length) return null;
      if (s.numbers) {
        const digits = this.cs(this.numberAt(this.rings(f), String(index + 1)));
        if (!digits.isEmpty() && this.sub(digits, this.grow(f, -0.2)).isEmpty()) loops.push(...this.loops(digits, H).map(turn));
      }
      return { z0: 0, z1: z, loops };
    };
    const pile = (first: Slab | null, list: { top: number; loops: Ring[] }[]): Slab[] => {
      const out: Slab[] = first ? [first] : [];
      for (const l of list) out.push({ z0: out.at(-1)?.z1 ?? 0, z1: l.top, loops: l.loops });
      return out;
    };

    const solid = pile(bottom(tiers[0].top), ring.map((loops, k) => ({ top: tiers[k].top, loops })));
    // 土台の部品は、色の部品が食い込む分だけ低くなる
    const floors = [...new Set([...caps.map((c) => c.z0), s.base])].sort((a, b) => a - b);
    const body: { top: number; loops: Ring[] }[] = [];
    let last = p;
    floors.forEach((f, k) => {
      const under = caps.filter((c) => c.z0 < f - 1e-6).map((c) => c.c);
      let c = p;
      if (under.length) {
        c = this.clean(this.sub(p, this.union(under)), 0.05, STEP * k + 0.002);
        if (this.sub(c, this.grow(last, -STEP * 0.4, 'Miter')).area() > 1e-9) c = this.clean(this.and(c, this.grow(last, -STEP)));
      }
      if (c.area() < 0.1 || (k && body.length < k)) return;
      if (k) c = this.simple(c, STEP * 0.2);
      body.push({ top: f, loops: k ? this.loops(c, H) : ring[0] });
      last = c;
    });
    const parts: PieceCut['parts'] = [{ color: -1, slabs: pile(bottom(floors[0]), body) }];
    for (const c of caps) parts.push({ color: c.color, slabs: [{ z0: c.z0, z1: c.z1, loops: this.loops(c.c, H) }] });
    return { solid, parts };
  }

  /** 底面の番号を置く位置と大きさ。ピースの中でいちばん広い場所を探す */
  private numberAt(p: Ring[], text: string): Ring[] {
    const b = bounds(p);
    let bx = 0, by = 0, bd = 0;
    for (let i = 1; i < 14; i++) for (let j = 1; j < 14; j++) {
      const x = b[0] + ((b[2] - b[0]) * i) / 14, y = b[1] + ((b[3] - b[1]) * j) / 14;
      if (!inRings(p, x, y)) continue;
      const d = ringsDist(p, x, y);
      if (d > bd) { bd = d; bx = x; by = y; }
    }
    const h = Math.min(8, (bd * 1.7) / Math.max(1, text.length * 0.62));
    if (h < 2.6) return [];
    // 裏から見て正しく読めるように左右を反転する
    return digitRings(text, h, Math.max(0.5, h * 0.13)).map((r) => {
      const o = r.map((v, i) => (i % 2 ? by - v : bx - v));
      return o;
    });
  }

  private trayCut(doc: Doc, plan: Plan): { slabs: Slab[]; outer: Ring[] } {
    const s = doc.settings, H = plan.layout.height;
    const slack = Math.max(0.3, s.gap * 1.5) - s.gap / 2;
    const hole = this.loops(this.grow(plan.board, slack), H).map(turn), outer = this.loops(this.grow(plan.board, slack + s.trayWall), H);
    const floor = 1.6, groove = 0.4, wall = floor + s.base;
    const rim: Slab = { z0: floor, z1: wall, loops: [...outer, ...hole] };
    if (!s.trayGuide) return { outer, slabs: [{ z0: 0, z1: floor, loops: outer }, rim] };
    const lines = this.clean(this.sub(this.grow(plan.board, -0.1), this.union(plan.pieces.map((p) => this.grow(p, -(0.5 - s.gap / 2))))), 0.1);
    return {
      outer,
      slabs: [{ z0: 0, z1: floor - groove, loops: outer }, { z0: floor - groove, z1: floor, loops: [...outer, ...this.loops(lines, H).map(turn)] }, rim],
    };
  }

  /** 表示用の立体。色ごとに分かれている */
  build(doc: Doc): BuildResult {
    try {
      const plan = this.getPlan(doc), H = plan.layout.height;
      const pieces = this.getCuts(doc, plan).map((c, i): PieceModel => model(mergeParts(c.parts, (q) => this.mesh(q)), plan.layout.pieces[i], H));
      let tray: PieceModel | null = null;
      if (doc.settings.tray) {
        const t = this.trayCut(doc, plan);
        tray = model([{ color: -1, pos: soup([this.mesh(t.slabs)]) }], t.outer, 0, true);
      }
      return { pieces, tray, width: plan.layout.width, height: H, top: Math.max(...plan.tiers.map((t) => t.top)) };
    } finally { this.sweep(); }
  }

  /** 印刷用の立体。1ピースが1つのつながった形になる */
  private getSolids(doc: Doc) {
    const plan = this.getPlan(doc);
    if (this.solids) return this.solids;
    const cuts = this.getCuts(doc, plan);
    const pieces = cuts.map((c) => this.mesh(c.solid));
    const tray = doc.settings.tray ? this.mesh(this.trayCut(doc, plan).slabs) : null;
    const audits = [...pieces, ...(tray ? [tray] : [])].map((m, i, all) => {
      this.progress('データを検査しています', i / all.length);
      return auditStl(stl([{ mesh: m, dx: 0, dy: 0 }]));
    });
    this.solids = { pieces, tray, volumes: pieces.map(meshVolume), trayVolume: tray ? meshVolume(tray) : 0, audits };
    return this.solids;
  }

  /** ピースとトレイを印刷台に並べる */
  private arrange(doc: Doc, plan: Plan) {
    const s = doc.settings, H = plan.layout.height;
    const boxes = plan.layout.pieces.map((p): Box => {
      const b = bounds(p);
      return [b[0], H - b[3], b[2], H - b[1]];
    });
    const r = pack(boxes.map((b) => [b[2] - b[0], b[3] - b[1]]), s.bedW, s.bedD, 3);
    return { ...r, offset: r.slots.map((q, i) => ({ plate: q.plate, dx: q.x - boxes[i][0], dy: q.y - boxes[i][1] })) };
  }

  /** 並べた状態の置き場所（表示用） */
  plates(doc: Doc): { plate: number; dx: number; dy: number }[] {
    try { return this.arrange(doc, this.getPlan(doc)).offset; } finally { this.sweep(); }
  }

  /** できあがりの立体と元の絵を色ごとに比べ、近くに同じ色が残っていない部分を求める */
  private vanished(doc: Doc, plan: Plan): CS {
    const { nozzle, gap } = doc.settings, H = plan.layout.height, { scale, ox, oy } = plan.layout, cuts = this.getCuts(doc, plan);
    const { before } = this.colorRegions(doc, plan.layout), inside = this.join(plan.pieces.map((p) => this.simple(p, 0.005))), out: Ring[] = [];
    for (const [id, c] of before) {
      const left = this.cs(cuts.flatMap((q) => q.parts.filter((p) => p.color === id).flatMap((p) => p.slabs[0].loops)).map((r) => r.map((v, i) => (i % 2 ? H - v : v))));
      // 細い線や点は少しの途切れでも目につくので細かく調べる。広い形は、ふちがわずかに削れるだけなら数えない
      const near = this.grow(this.simple(left, 0.01), gap / 2 + nozzle), far = this.grow(near, nozzle * 0.7);
      const solid = this.grow(this.simple(this.grow(c, -HAIR, 'Miter'), 0.005), HAIR, 'Miter');
      const lost = this.grow(this.simple(this.grow(this.sub(this.and(solid, inside), near), -0.02, 'Miter'), 0.005), 0.02, 'Miter');
      if (lost.isEmpty()) continue;
      const own = this.simple(this.union(doc.shapes.filter((q) => q.color === id).map((q) => this.cs(q.rings.map((o) => o.map((v, i) => v * scale + (i % 2 ? oy : ox)))))), 0.02);
      const deep = this.sub(lost, far), slim = this.sub(lost, this.grow(this.simple(this.grow(own, -nozzle * 1.25), 0.01), nozzle * 1.25 + 0.03));
      for (const r of this.rings(lost)) {
        const b = bounds([r]), a = Math.abs(area(r)), long = Math.hypot(b[2] - b[0], b[3] - b[1]);
        if (a < 0.03 && long < 0.4) continue;
        const me = this.cs([r]);
        // もとの図形そのものが細いときだけ数える。形の重なりのずれから細くのぞいた部分は、描いた線ではない
        if ((a < long * 0.12 || this.and(me, deep).area() < 0.3) && this.and(me, slim).area() < a * 0.5) continue;
        out.push(r);
      }
    }
    return this.grow(this.cs(out), gap + 0.05);
  }

  /** 幅が1.2mmより細い所のある、折れやすいピース */
  private weakPieces(pieces: CS[]): number[] {
    return pieces.flatMap((p, i) => {
      const parts = this.grow(p, -0.6).decompose(), n = parts.filter((q) => q.area() > 0.3).length;
      for (const q of parts) q.delete();
      return n > 1 ? [i] : [];
    });
  }

  /** どのとなりとも引っかからないピース。となりから離す向きに少し動かしてみて、ぶつからない向きがあれば外れるとみなす */
  private loosePieces(plan: Plan): number[] {
    const list = plan.pieces.map((p) => this.simple(p, 0.02)), boxes = list.map(box), held = new Uint8Array(list.length);
    if (list.length < 2) return [];
    list.forEach((p, i) => {
      this.progress('ピースのかみ合いを調べています', i / list.length);
      const start = this.trash.length;
      for (let j = 0; j < list.length; j++) {
        if (j === i || (held[i] && held[j]) || !hitBox(boxes[i], boxes[j], 1)) continue;
        let free = false;
        for (let a = 0; a < 16 && !free; a++) {
          const moved = this.t(p.translate([1.6 * Math.cos((a * Math.PI) / 8), 1.6 * Math.sin((a * Math.PI) / 8)]));
          free = this.and(moved, list[j]).area() < 0.04;
        }
        if (!free) held[i] = held[j] = 1;
      }
      for (const o of this.trash.splice(start)) o.delete();
    });
    return [...held].flatMap((v, i) => (v ? [] : [i]));
  }

  inspect(doc: Doc): Inspection {
    try {
      const plan = this.getPlan(doc), s = doc.settings, solid = this.getSolids(doc);
      const checks: Check[] = [];
      const add = (level: Check['level'], title: string, detail: string, pieces?: number[]) => checks.push({ level, title, detail, pieces });

      const broken = solid.audits.flatMap((a, i) => (a.open || a.flat || a.empty || a.shells !== 1 ? [i] : []));
      if (broken.length) add('bad', '立体に破れがあります', '「形と分け方」に戻って「ちがう分け方にする」を押すか、ピースの数を減らしてください。', broken.filter((i) => i < solid.pieces.length));
      else add('ok', '立体に穴や破れはありません', `書き出すデータを読み直し、${solid.pieces.length}ピース${solid.tray ? 'とトレイ' : ''}がそれぞれ1つの閉じた形で、すべての辺がちょうど2枚の面でつながっていることを確かめました。`);
      if (Math.abs(plan.cutArea - 1) > 0.002 || plan.overlap > 0.05) add('bad', 'ピースに欠けや重なりがあります', '「形と分け方」に戻って「ちがう分け方にする」を押してください。');
      if (s.tab === 'wave') add('warn', 'ピースどうしは引っかかりません', '「なみ」のつなぎ目は、横に引くと外れます。並べて遊ぶ、またはトレイに入れて使う形です。持ち上げても外れにくくするには「まる」か「かくかく」を選んでください。');
      else {
        const loose = this.loosePieces(plan);
        if (loose.length) add('warn', `となりと引っかからないピースが${loose.length}個あります`, '持ち上げると外れます。トレイに入れて使うか、ピースの数を減らしてください。', loose);
      }
      const dims = plan.layout.pieces.map((p) => { const b = bounds(p); return Math.min(b[2] - b[0], b[3] - b[1]); });
      const minPiece = Math.min(...dims);
      const tiny = dims.flatMap((d, i) => (d < 8 ? [i] : []));
      if (tiny.length) add('warn', `小さすぎるピースが${tiny.length}個あります`, '8mm未満のピースは、なくしたり折れたりしやすくなります。ピースの数を減らすか、サイズを大きくしてください。', tiny);

      const neck = this.weakPieces(plan.pieces);
      if (neck.length) add('warn', `折れやすいピースが${neck.length}個あります`, '幅1.2mmより細い部分があります。ピースの数を減らすか、分け方を変えてください。', neck);
      else add('ok', 'ピースに折れやすい部分はありません', '細いところでも1.2mm以上の幅があります。');

      if (s.gap < 0.1) add('warn', 'すき間が狭すぎます', '多くのプリンターでは、はまらなくなります。0.15〜0.3mmがおすすめです。');
      else if (s.gap > 0.45) add('warn', 'すき間が広めです', 'ピースがゆるくなり、持ち上げると外れます。0.15〜0.3mmがおすすめです。');
      else add('ok', `ピースのすき間は${s.gap.toFixed(2)}mmです`, 'ちょうどよい値はプリンターによって変わります。先に「はめ合いテスト」を印刷すると確実です。');

      const lost = [...plan.lost].filter(([, v]) => v > 0.2).map(([id]) => doc.colors.find((c) => c.id === id)?.hex).filter(Boolean);
      const smash = plan.pieces.flatMap((p, i) => (hitBox(box(p), box(plan.crushed)) && this.and(p, plan.crushed).area() > 0.35 ? [i] : []));
      if (smash.length) add('warn', `細かい部分がつぶれるピースが${smash.length}個あります`, `線と線の間や小さな文字が、ノズルの太さ（${s.nozzle}mm）より細かいため、となりとくっつきます。パズルを大きくするか、絵を単純にしてください。`, smash);
      else if (lost.length && s.thicken) add('ok', '細い線を太らせました', `ノズルの太さ（${s.nozzle}mm）より細い線を、印刷できる太さに直しています。`);
      if (lost.length && !s.thicken) add('warn', '細すぎて印刷できない線があります', `ノズルの太さ（${s.nozzle}mm）より細い線は消えます。「細かい印刷設定」の「細い線を太らせる」を入れてください。`);

      const gone = s.thicken ? this.vanished(doc, plan) : this.empty();
      const cut = plan.pieces.flatMap((p, i) => (!smash.includes(i) && hitBox(box(p), box(gone)) && this.and(p, gone).area() > 0.02 ? [i] : []));
      if (cut.length) add('warn', `細かい線や形が途切れるピースが${cut.length}個あります`, '細い線がピースの切れ目と重なるなどして、消えたり、となりの色に変わったりするところがあります。「形と分け方」で「ちがう分け方にする」を押すか、パズルを大きくしてください。', cut);

      const low = plan.tiers[0].top;
      if (low < 1.6) add('warn', `いちばん薄いところが${low.toFixed(1)}mmです`, '反ったり折れたりしやすくなります。土台を厚くするか、彫り込みを浅くしてください。');
      const off = plan.tiers.filter((t) => Math.abs(t.top / s.layer - Math.round(t.top / s.layer)) > 0.02);
      if (off.length) {
        add('warn', '高さが積層の厚みで割り切れません', `1層${s.layer}mmの倍数でない高さは、印刷時に丸められます。`);
        checks.at(-1)!.fixes = [{ label: '高さを合わせる', kind: 'snap' }];
      }

      const arr = this.arrange(doc, plan);
      if (arr.over.length) add('bad', '印刷台に載らないピースがあります', `印刷台（${s.bedW}×${s.bedD}mm）より大きいピースです。数を増やすか、サイズを小さくしてください。`, arr.over);
      else add('ok', `ピースは印刷台${arr.plates}枚に収まります`, `${s.bedW}×${s.bedD}mmの印刷台に、3mmずつ離して並べます。`);
      if (s.tray) {
        const b = bounds(this.trayCut(doc, plan).outer), w = b[2] - b[0], h = b[3] - b[1];
        const need = (W: number, D: number) => Math.min(W / w, D / h);
        const best = Math.max(need(s.bedW, s.bedD), need(s.bedD, s.bedW));
        if (best < 1) {
          add('bad', 'トレイが印刷台に載りません', `トレイは${w.toFixed(0)}×${h.toFixed(0)}mm、印刷台は${s.bedW}×${s.bedD}mmです。全体を縮めるか、ピースだけを印刷する場合はトレイを外してください。`);
          const extra = 2 * s.trayWall + 1;
          checks.at(-1)!.fixes = [{ label: '載る大きさに縮める', kind: 'shrink', scale: Math.max(
            Math.min((s.bedW - extra) / (w - extra), (s.bedD - extra) / (h - extra)), Math.min((s.bedD - extra) / (w - extra), (s.bedW - extra) / (h - extra))) }, { label: 'トレイを外す', kind: 'no-tray' }];
        }
      }

      const grams = (m: Mesh, p: Ring[], v: number) => {
        // 外側の壁2周と上下の面は詰まっていて、中だけが15%になるとして見積もる
        const a = p.reduce((q, r) => q + Math.abs(area(r)), 0), len = p.reduce((q, r) => q + perimeter(r), 0);
        const core = Math.max(0, a - len * 0.9) * Math.max(0, v / a - 9 * s.layer);
        return m.tris.length ? ((v - 0.85 * core) / 1000) * 1.24 : 0;
      };
      const swaps = this.swapSteps(doc, plan);
      return {
        grams: solid.pieces.reduce((q, m, i) => q + grams(m, plan.layout.pieces[i], solid.volumes[i]), 0),
        // 底の1.6mmとふちは、ほぼ全部が壁と面なので詰まっているとみなす
        trayGrams: (solid.trayVolume / 1000) * 1.24 * 0.92,
        checks, pieceCount: plan.pieces.length, plates: arr.plates,
        volume: solid.volumes.reduce((a, b) => a + b, 0), trayVolume: solid.trayVolume,
        size: [plan.layout.width, plan.layout.height, plan.tiers.at(-1)!.top], minPiece, swaps,
        colors: new Set([s.baseHex, ...plan.tiers.flatMap((t) => t.colors.filter((c) => c.id !== -1 && c.section.area() > 0.05).map((c) => doc.colors.find((q) => q.id === c.id)?.hex ?? s.baseHex))].map((q) => q.toLowerCase())).size,
      };
    } finally { this.sweep(); }
  }

  /** 1色のプリンターで、途中のフィラメント交換だけで色分けする手順。できない高さの組み合わせなら null */
  private swapSteps(doc: Doc, plan: Plan): Inspection['swaps'] {
    const s = doc.settings;
    const seen = plan.tiers.map((t) => ({ top: t.top, colors: t.colors.filter((c) => c.section.area() > 1) })).filter((t) => t.colors.length);
    if (!seen.length || seen.some((t) => t.colors.length > 1)) return null;
    const hexOf = (id: number) => doc.colors.find((c) => c.id === id)?.hex ?? s.baseHex;
    const steps: NonNullable<Inspection['swaps']>['steps'] = [];
    const first = seen[0];
    let z = 0, hex = s.baseHex;
    const change = (to: string, at: number) => {
      if (to === hex) return;
      steps.push({ z: at, layer: Math.round(at / s.layer) + 1, hex: to });
      hex = to;
    };
    for (const t of seen) {
      const id = t.colors[0].id;
      // 絵が板を全部覆うときは、土台の上面で、いちばん低い色に替える
      const at = t === first ? Math.min(s.base, t.top - SKIN) : z;
      if (id !== -1 || t !== first) change(hexOf(id), at);
      z = t.top;
    }
    return { start: s.baseHex, steps };
  }

  async export(doc: Doc, kind: ExportKind): Promise<ExportFile> {
    const name = doc.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 60) || 'puzzle';
    const STL = 'model/stl', ZIP = 'application/zip';
    try {
      if (kind === 'stl-fit') return { name: 'はめ合いテスト.stl', data: this.fitTest(doc.settings), mime: STL };
      const plan = this.getPlan(doc), s = doc.settings;
      if (kind === '3mf-prusa' || kind === '3mf-bambu' || kind === 'stl-colors') return await this.exportColors(doc, plan, kind, name);
      const solid = this.getSolids(doc);
      const still = (m: Mesh): Placed => ({ mesh: m, dx: 0, dy: 0 });
      const n3 = (i: number) => String(i + 1).padStart(3, '0');
      const tray = solid.tray ? [{ name: `${name}_トレイ.stl`, data: stl([{ mesh: solid.tray, dx: s.trayWall + 5, dy: s.trayWall + 5 }]) }] : [];
      if (kind === 'stl-tray') {
        if (!tray.length) throw new Error('トレイを作る設定になっていません');
        return { ...tray[0], mime: STL };
      }
      if (kind === 'stl-assembled') return { name: `${name}_組み立てた形.stl`, data: stl(solid.pieces.map(still)), mime: STL };
      if (kind === 'stl-pieces') {
        const files = solid.pieces.map((m, i) => ({ name: `${name}_ピース${n3(i)}.stl`, data: stl([still(m)]) }));
        return { name: `${name}_ピース別.zip`, data: await zip([...files, ...tray]), mime: ZIP };
      }
      const arr = this.arrange(doc, plan);
      const files = Array.from({ length: arr.plates }, (_, p) => ({
        name: `${name}_ピース${arr.plates > 1 ? `_${p + 1}枚目` : ''}.stl`,
        data: stl(solid.pieces.flatMap((m, i) => (arr.offset[i].plate === p ? [{ mesh: m, dx: arr.offset[i].dx, dy: arr.offset[i].dy }] : []))),
      }));
      files.push(...tray);
      if (files.length === 1) return { ...files[0], mime: STL };
      return { name: `${name}_印刷用STL.zip`, data: await zip(files), mime: ZIP };
    } finally { this.sweep(); }
  }

  private async exportColors(doc: Doc, plan: Plan, kind: '3mf-prusa' | '3mf-bambu' | 'stl-colors', name: string): Promise<ExportFile> {
    const s = doc.settings, arr = this.arrange(doc, plan), cuts = this.getCuts(doc, plan);
    // 実際に使う色だけに、1から順に番号を付ける。同じ色は1つにまとめ、プリンターの色の枠を無駄にしない
    const used = new Set(cuts.flatMap((c) => c.parts.map((q) => q.color)));
    const colors: { name: string; hex: string }[] = [], at = new Map<number, number>();
    for (const c of [{ id: -1, name: '土台', hex: s.baseHex }, ...doc.colors.map((q, i) => ({ id: q.id, name: `色${i + 1}`, hex: q.hex }))]) {
      if (c.id !== -1 && !used.has(c.id)) continue;
      let k = colors.findIndex((q) => q.hex.toLowerCase() === c.hex.toLowerCase());
      if (k < 0) k = colors.push(c) - 1;
      at.set(c.id, k);
    }
    const items: ColoredItem[] = cuts.map((cut, i) => {
      const by = new Map<number, Mesh[]>();
      for (const q of cut.parts) by.set(at.get(q.color)!, [...(by.get(at.get(q.color)!) ?? []), this.mesh(q.slabs)]);
      return { name: `ピース${i + 1}`, parts: [...by].map(([color, list]) => ({ color, mesh: join(list) })), dx: arr.offset[i].dx, dy: arr.offset[i].dy };
    });
    const onPlate = (p: number) => items.filter((_, i) => arr.offset[i].plate === p);
    if (kind !== 'stl-colors') {
      const flavor = kind === '3mf-prusa' ? 'prusa' : 'bambu', tail = `${flavor === 'prusa' ? 'PrusaSlicer' : 'BambuStudio'}用`;
      // 印刷台の外に置かれるものが出ないよう、印刷台ごとに1つのファイルにする
      const files: { name: string; data: Uint8Array<ArrayBuffer> }[] = [];
      for (let p = 0; p < arr.plates; p++) {
        files.push({ name: `${name}_${arr.plates > 1 ? `${p + 1}枚目_` : ''}${tail}.3mf`, data: await threeMF(onPlate(p), colors, doc.name, flavor) });
      }
      const { tray } = this.getSolids(doc);
      if (tray) {
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (let i = 0; i < tray.verts.length; i += 3) {
          x0 = Math.min(x0, tray.verts[i]); x1 = Math.max(x1, tray.verts[i]);
          y0 = Math.min(y0, tray.verts[i + 1]); y1 = Math.max(y1, tray.verts[i + 1]);
        }
        // 印刷台の中央に置く。そのままでは載らず、90度回せば載るときは回す
        const turn = (x1 - x0 > s.bedW || y1 - y0 > s.bedD) && x1 - x0 <= s.bedD && y1 - y0 <= s.bedW;
        const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
        const place = turn ? { turn, dx: s.bedW / 2 + cy, dy: s.bedD / 2 - cx } : { dx: s.bedW / 2 - cx, dy: s.bedD / 2 - cy };
        files.push({ name: `${name}_トレイ_${tail}.3mf`, data: await threeMF([{ name: 'トレイ', parts: [{ color: 0, mesh: tray }], ...place }], colors, `${doc.name} トレイ`, flavor) });
      }
      if (files.length === 1) return { ...files[0], mime: 'model/3mf' };
      return { name: `${name}_${tail}3MF.zip`, data: await zip(files), mime: 'application/zip' };
    }
    const files = [];
    for (let p = 0; p < arr.plates; p++) for (const [k, c] of colors.entries()) {
      const placed = onPlate(p).flatMap((it) => it.parts.filter((q) => q.color === k).map((q) => ({ mesh: q.mesh, dx: it.dx, dy: it.dy })));
      if (placed.length) files.push({ name: `${arr.plates > 1 ? `${p + 1}枚目/` : ''}${name}_${c.name}_${c.hex.slice(1)}.stl`, data: stl(placed) });
    }
    return { name: `${name}_色別STL.zip`, data: await zip(files), mime: 'application/zip' };
  }

  /** すき間を変えた小さな組を並べた、試し印刷用のデータ */
  fitTest(s: Settings): Uint8Array<ArrayBuffer> {
    const items: Placed[] = [];
    const cell = Math.sqrt((s.width * s.height) / s.count);
    const L = Math.max(16, Math.min(40, cell));
    [0.1, 0.15, 0.2, 0.25, 0.3, 0.4].forEach((gap, k) => {
      const cells = this.pair(L, s, gap);
      const label = this.loops(this.cs(digitRings(String(gap), Math.min(6, L * 0.3), 0.8).map((r) => r.map((v, i) => (i % 2 ? L * 0.84 - v : v + L * 0.42)))), L).map(turn);
      cells.forEach((c, j) => {
        const p = this.grow(this.grow(this.cs([c]), -gap / 2 - TINY, 'Miter'), TINY);
        const loops = this.loops(p, L), top = s.base - 0.4, slabs: Slab[] = [];
        if (s.foot) slabs.push({ z0: 0, z1: s.layer, loops: this.loops(this.clean(p, s.foot + TINY, s.foot), L) });
        slabs.push({ z0: s.foot ? s.layer : 0, z1: j ? s.base : top, loops });
        if (!j) slabs.push({ z0: top, z1: s.base, loops: [...loops, ...label] });
        items.push({ mesh: this.mesh(slabs), dx: 5 + (k % 3) * (2 * L + 6) + j * 5, dy: 5 + Math.floor(k / 3) * (L + 8) });
      });
    });
    return stl(items);
  }

  private pair(L: number, s: Settings, gap: number): Ring[] {
    const board: Ring[] = [[0, 0, 2 * L, 0, 2 * L, L, 0, L]];
    const cells = makeCells(2 * L, L, board, { layout: 'grid', tab: s.tab, count: 2, seed: 1, tabSize: s.tabSize, jitter: 0, gap }).cells;
    return cells.map((c) => this.rings(this.and(this.cs([c]), this.cs(board)))[0]);
  }
}

const perimeter = (r: Ring) => {
  let s = 0;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) s += Math.hypot(r[i] - r[j], r[i + 1] - r[j + 1]);
  return s;
};
const boxes = new WeakMap<object, Box>();
const box = (c: CS): Box => {
  let b = boxes.get(c);
  if (!b) {
    if (c.isEmpty()) b = EMPTY_BOX;
    else { const r = c.bounds(); b = [r.min[0], r.min[1], r.max[0], r.max[1]]; }
    boxes.set(c, b);
  }
  return b;
};

const turn = (r: Ring): Ring => {
  const o: Ring = [];
  for (let i = r.length - 2; i >= 0; i -= 2) o.push(r[i], r[i + 1]);
  return o;
};
const byColor = (parts: PieceCut['parts']): [number, Slab[][]][] => {
  const m = new Map<number, Slab[][]>();
  for (const p of parts) m.set(p.color, [...(m.get(p.color) ?? []), p.slabs]);
  return [...m];
};
const join = (list: Mesh[]): Mesh => {
  const verts = new Float32Array(list.reduce((s, m) => s + m.verts.length, 0)), tris = new Uint32Array(list.reduce((s, m) => s + m.tris.length, 0));
  let v = 0, t = 0;
  for (const m of list) {
    verts.set(m.verts, v);
    m.tris.forEach((q, i) => { tris[t + i] = q + v / 3; });
    v += m.verts.length;
    t += m.tris.length;
  }
  return { verts, tris };
};
const soup = (list: Mesh[]): Float32Array => {
  const o = new Float32Array(list.reduce((s, m) => s + m.tris.length * 3, 0));
  let k = 0;
  for (const m of list) for (const v of m.tris) for (let c = 0; c < 3; c++) o[k++] = m.verts[3 * v + c];
  return o;
};
const mergeParts = (parts: PieceCut['parts'], mesh: (s: Slab[]) => Mesh): Part[] =>
  byColor(parts).map(([color, list]) => ({ color, pos: soup(list.map(mesh)) }));
const model = (parts: Part[], rings: Ring[], h: number, up = false): PieceModel => {
  const b = bounds(rings);
  const bx: Box = up ? b : [b[0], h - b[3], b[2], h - b[1]];
  return { parts, box: bx, cx: (bx[0] + bx[2]) / 2, cy: (bx[1] + bx[3]) / 2 };
};
