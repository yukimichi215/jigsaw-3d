import type { CrossSection, Manifold, ManifoldToplevel } from '../../vendor/manifold/manifold.d.ts';
import { boardRing } from './board.ts';
import { closestPair } from './color.ts';
import { makeCells } from './cut.ts';
import { digitRings } from './digits.ts';
import { auditStl, stl, threeMF, type ColoredItem, type Mesh, type Placed } from './formats.ts';
import { area, bounds, hitBox, inRings, joinBox, ringsDist, thin, EMPTY_BOX, type Box } from './geom.ts';
import { pack } from './pack.ts';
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
}

/** 色の付いた部分の最小の厚み(mm)。土台と同じ高さや彫り込みの色も、この厚みの色層を持つ */
const SKIN = 0.6;

export class Engine {
  private trash: { delete(): void }[] = [];
  private kept: { delete(): void }[] = [];
  private planKey: unknown[] = [];
  private plan: Plan | null = null;
  private solids: { pieces: Mesh[]; tray: Mesh | null; volumes: number[]; trayVolume: number; status: boolean[] } | null = null;
  private regionKey: unknown[] = [];
  private regions: { map: Map<number, CS>; lost: Map<number, number> } | null = null;
  private regionKept: { delete(): void }[] = [];
  private wasm: ManifoldToplevel;

  constructor(wasm: ManifoldToplevel) { this.wasm = wasm; }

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
  private add(a: CS, b: CS) { return this.t(a.add(b)); }
  private sub(a: CS, b: CS) { return this.t(a.subtract(b)); }
  private and(a: CS, b: CS) { return this.t(a.intersect(b)); }
  private grow(a: CS, d: number, join: 'Round' | 'Miter' = 'Round') {
    return this.t(a.offset(d, join, 2, Math.max(16, Math.min(64, Math.ceil(Math.abs(d) * 16) * 4))));
  }
  private simple(a: CS, e: number) { return this.t(a.simplify(e)); }

  /** 取り込んだ図形や描いた線を、重なりのない輪郭に整える */
  normalize(shapes: Shape[], frame: Box | null): Shape[] {
    const out: Shape[] = [];
    try {
      const clip = frame && this.cs([[frame[0], frame[1], frame[2], frame[1], frame[2], frame[3], frame[0], frame[3]]]);
      for (const s of shapes) {
        const start = this.trash.length;
        let c = this.cs(s.rings, s.rule === 'evenodd' ? 'EvenOdd' : 'NonZero');
        for (const k of s.clips ?? []) c = this.and(c, this.cs(k.rings, k.rule === 'evenodd' ? 'EvenOdd' : 'NonZero'));
        if (clip) c = this.and(c, clip);
        const b = bounds(s.rings);
        c = this.simple(c, Math.max(b[2] - b[0], b[3] - b[1], 1e-6) * 2e-5);
        const rings = this.rings(c).filter((r) => Math.abs(area(r)) > 1e-9);
        if (rings.length) out.push({ id: s.id, rings, rule: 'nonzero', color: s.color });
        for (const o of this.trash.splice(start)) o.delete();
      }
      return out;
    } finally { this.sweep(); }
  }

  /** 似た色をまとめて、指定の数まで減らす。戻り値は「元の色 → まとめ先」 */
  reduce(doc: Pick<Doc, 'shapes' | 'colors'>, max: number): Map<number, number> {
    const weight = new Map<number, number>();
    let total = 0;
    for (const s of doc.shapes) {
      if (s.color === null) continue;
      const a = Math.abs(s.rings.reduce((q, r) => q + area(r), 0));
      weight.set(s.color, (weight.get(s.color) ?? 0) + a);
      total += a;
    }
    for (const [k, v] of weight) weight.set(k, v / (total || 1));
    const map = new Map(doc.colors.map((c) => [c.id, c.id]));
    let left = doc.colors.map((c) => ({ id: c.id, hex: c.hex }));
    while (left.length > max) {
      const p = closestPair(left, weight);
      if (!p) break;
      const [keep, drop] = p;
      weight.set(keep, (weight.get(keep) ?? 0) + (weight.get(drop) ?? 0));
      for (const [k, v] of map) if (v === drop) map.set(k, keep);
      left = left.filter((c) => c.id !== drop);
    }
    return map;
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

  private findRegions(doc: Doc, pos: { scale: number; ox: number; oy: number }, key: unknown[]) {
    const s = doc.settings;

    // 手前から順に、同じ色で順番を入れ替えても見た目が変わらないものをまとめる
    interface Batch { color: number | null; rings: Ring[]; boxes: Box[]; box: Box }
    const batches: Batch[] = [];
    const map = (r: Ring) => r.map((v, i) => v * pos.scale + (i % 2 ? pos.oy : pos.ox));
    for (let i = doc.shapes.length - 1; i >= 0; i--) {
      const sh = doc.shapes[i], rings = sh.rings.map(map), box = bounds(rings);
      let to: Batch | null = null;
      for (let k = batches.length - 1; k >= 0; k--) {
        const b = batches[k];
        if (b.color === sh.color) { to = b; break; }
        if (hitBox(b.box, box) && b.boxes.some((q) => hitBox(q, box))) break;
      }
      if (!to) batches.push(to = { color: sh.color, rings: [], boxes: [], box: [...EMPTY_BOX] });
      // 図形はすでに整っているが、図形どうしは重なるので向きを活かしたnonzeroで合わせる
      to.rings.push(...rings);
      to.boxes.push(box);
      to.box = joinBox(to.box, box);
    }
    let covered = this.cs([]);
    const by = new Map<number, CS[]>();
    for (const b of batches) {
      // 間引きはここで1度だけ行う。色ごとに間引くと、境目に細かいすき間ができる
      const all = this.simple(this.cs(b.rings, 'NonZero'), 0.015);
      if (b.color !== null) {
        const seen = this.sub(all, covered);
        if (!seen.isEmpty()) by.set(b.color, [...(by.get(b.color) ?? []), seen]);
      }
      covered = this.add(covered, all);
    }
    const out = new Map<number, CS>(), lost = new Map<number, number>();
    const half = s.nozzle / 2;
    const extra: { id: number; section: CS }[] = [];
    for (const [id, list] of by) {
      const c = this.union(list);
      const wide = this.grow(this.grow(c, -half * 0.95), half * 0.95);
      const narrow = this.sub(c, this.grow(wide, 0.03));
      // 色どうしの境目にできる、ごく細いくずは数えない
      const real = this.grow(this.grow(narrow, -0.04), 0.04);
      const a = c.area();
      if (a > 0) lost.set(id, real.area() / a);
      if (s.thicken && !real.isEmpty()) extra.push({ id, section: this.grow(real, half * 0.8) });
      out.set(id, c);
    }
    for (const e of extra) for (const [id, c] of out) out.set(id, id === e.id ? this.add(c, e.section) : this.sub(c, e.section));
    this.regionKept = this.sweep(new Set(out.values()));
    this.regionKey = key;
    this.regions = { map: out, lost };
    return this.regions;
  }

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
    const colored = this.union([...heights.values()].flat().map((c) => c.section));
    const bare = this.sub(board, colored);
    const bareTop = top(0);
    heights.set(bareTop, [...(heights.get(bareTop) ?? []), { id: -1, section: bare }]);
    const order = [...heights].sort((a, b) => b[0] - a[0]);
    // 上の段から順に「この高さ以上の範囲」を作る。細い溝は埋める
    const above: { top: number; section: CS; list: { id: number; section: CS }[] }[] = [];
    let acc = this.cs([]);
    order.forEach(([z, list], i) => {
      let sec: CS;
      if (i === order.length - 1) sec = board;
      else {
        // 印刷できない細かなくずを落とす。角は丸めずに残す
        const own = list.map((l) => this.and(l.section, this.grow(this.grow(l.section, -0.1), 0.16)));
        const raw = this.union([acc, ...own]);
        const gaps = this.sub(this.grow(this.grow(raw, e), -e), this.grow(raw, 0.01)).decompose().filter((g) => (this.t(g), g.area() > 0.03));
        sec = gaps.length ? this.and(this.union([raw, ...gaps.map((g) => this.grow(g, 0.02))]), board) : raw;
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
    const key = [doc.shapes, JSON.stringify([doc.colors.map((c) => [c.id, c.height]), s, doc.artW, doc.artH])];
    if (this.plan && key.every((k, i) => k === this.planKey[i])) return this.plan;
    for (const o of this.kept) o.delete();
    this.kept = [];
    this.plan = null;
    this.solids = null;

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
    const { map, lost } = this.colorRegions(doc, pos);
    const boardRings = this.rings(board);
    const cells = makeCells(W, H, boardRings.map((r) => thin([...r, r[0], r[1]], 0.08).slice(0, -2)), {
      layout: s.layout, tab: s.tab, count: s.count, seed: s.seed, tabSize: s.tabSize, jitter: s.jitter, gap: s.gap,
    });
    const frags = this.fragments(cells, board, s);
    const cutArea = frags.reduce((q, f) => q + f.area(), 0) / board.area();
    const pieces = frags
      .map((f) => this.simple(this.grow(f, -s.gap / 2, 'Miter'), 0.015))
      .filter((f) => f.area() > 1)
      .map((c) => ({ c, b: c.bounds() }))
      .sort((a, b) => {
        // 左上から右下へ番号を振る
        const rowH = Math.sqrt((W * H) / s.count);
        const ra = Math.round((a.b.min[1] + a.b.max[1]) / 2 / rowH), rb = Math.round((b.b.min[1] + b.b.max[1]) / 2 / rowH);
        return ra - rb || a.b.min[0] - b.b.min[0];
      }).map((p) => p.c);
    const tiers = this.makeTiers(doc, board, map);
    const layout: LayoutResult = {
      board: boardRings, pieces: pieces.map((p) => this.rings(p)), ...pos, width: W, height: H,
    };
    this.kept = this.sweep(new Set<unknown>([board, ...pieces, ...tiers.flatMap((t) => [t.section, ...t.colors.map((c) => c.section)])]));
    this.plan = { board, pieces, tiers, lost, layout, cutArea };
    this.planKey = key;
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

  private flipY(c: CS, h: number): CS {
    return this.t(c.transform([1, 0, 0, 0, -1, 0, 0, h, 1] as never));
  }
  private slab(c: CS, z0: number, z1: number): Manifold {
    const e = this.t(c.extrude(z1 - z0));
    return z0 ? this.t(e.translate([0, 0, z0])) : e;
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
      const o = r.map((v, i) => (i % 2 ? v + by : bx - v));
      return o;
    });
  }

  /** ピースの底の段。ふちを引っ込め、必要なら番号を彫る */
  private bottom(p: CS, s: Settings, index: number, flat: number): { z: number; section: CS } | null {
    if (!s.foot && !s.numbers) return null;
    const z = s.numbers ? Math.max(2 * s.layer, 0.4) : s.layer;
    if (z >= flat - 0.2) return null;
    let c = s.foot ? this.grow(p, -s.foot, 'Miter') : p;
    if (s.numbers) {
      const n = this.numberAt(this.rings(c), String(index + 1));
      if (n.length) c = this.sub(c, this.cs(n));
    }
    return { z, section: c };
  }

  private trayParts(doc: Doc, plan: Plan): { sections: { z0: number; z1: number; c: CS }[] } {
    const s = doc.settings;
    const slack = Math.max(0.3, s.gap * 1.5);
    const hole = this.grow(plan.board, slack - s.gap / 2), outer = this.grow(plan.board, slack - s.gap / 2 + s.trayWall);
    const floor = 1.6, groove = 0.4, wall = floor + s.base;
    const rim = this.sub(outer, hole);
    if (!s.trayGuide) return { sections: [{ z0: 0, z1: floor, c: outer }, { z0: floor, z1: wall, c: rim }] };
    const lines = this.sub(plan.board, this.union(plan.pieces.map((p) => this.grow(p, -(0.5 - s.gap / 2)))));
    return {
      sections: [
        { z0: 0, z1: floor - groove, c: outer },
        { z0: floor - groove, z1: floor, c: this.sub(outer, lines) },
        { z0: floor, z1: wall, c: rim },
      ],
    };
  }

  /** 表示用の立体。色ごとに分かれている */
  build(doc: Doc): BuildResult {
    try {
      const plan = this.getPlan(doc), s = doc.settings, H = plan.layout.height;
      const pieces = plan.pieces.map((_, i): PieceModel => {
        const parts = this.colorParts(doc, plan, i).map((q): Part => ({ color: q.color, pos: soup(q.slabs) }));
        return model(parts, plan.layout.pieces[i], H);
      });
      let tray: PieceModel | null = null;
      if (s.tray) {
        const secs = this.trayParts(doc, plan).sections;
        const ms = secs.map((q) => this.slab(this.flipY(q.c, H), q.z0, q.z1));
        tray = model([{ color: -1, pos: soup(ms) }], this.rings(secs[0].c), H);
      }
      return { pieces, tray, width: plan.layout.width, height: H, top: Math.max(...plan.tiers.map((t) => t.top)) };
    } finally { this.sweep(); }
  }

  /** ピースを、土台の部品と色ごとの部品に分ける */
  private colorParts(doc: Doc, plan: Plan, index: number): { color: number; slabs: Manifold[] }[] {
    const s = doc.settings, H = plan.layout.height, p = plan.pieces[index], pb = box(p);
    const floorOf = (top: number) => Math.min(s.base, top - SKIN);
    const caps: { color: number; c: CS; z0: number; z1: number }[] = [];
    for (const t of plan.tiers) for (const c of t.colors) {
      if (c.id === -1 || !hitBox(pb, box(c.section))) continue;
      const x = this.and(p, c.section);
      if (x.area() > 1e-3) caps.push({ color: c.id, c: x, z0: floorOf(t.top), z1: t.top });
    }
    const low = Math.min(s.base, ...caps.map((c) => c.z0));
    const base: Manifold[] = [];
    const bot = this.bottom(p, s, index, low);
    let z = 0;
    if (bot) { base.push(this.slab(this.flipY(bot.section, H), 0, bot.z)); z = bot.z; }
    // 土台は、上に乗る色の厚みのぶんだけ低くなる
    const floors = [...new Set([s.base, ...caps.map((c) => c.z0)])].filter((v) => v > z).sort((a, b) => a - b);
    for (const f of floors) {
      const cut = caps.filter((c) => c.z0 < f - 1e-6).map((c) => c.c);
      const sec = cut.length ? this.sub(p, this.union(cut)) : p;
      if (sec.area() > 1e-3) base.push(this.slab(this.flipY(sec, H), z, f));
      z = f;
    }
    const out = [{ color: -1, slabs: base }];
    const by = new Map<number, Manifold[]>();
    for (const c of caps) by.set(c.color, [...(by.get(c.color) ?? []), this.slab(this.flipY(c.c, H), c.z0, c.z1)]);
    for (const [color, list] of by) out.push({ color, slabs: list });
    return out;
  }

  private merge(list: Manifold[]): Manifold {
    return list.length === 1 ? list[0] : this.t(this.wasm.Manifold.union(list));
  }

  /** 印刷用の立体。1ピースが1つのつながった形になる */
  private getSolids(doc: Doc) {
    const plan = this.getPlan(doc);
    if (this.solids) return this.solids;
    const s = doc.settings, H = plan.layout.height;
    const volumes: number[] = [], status: boolean[] = [];
    const finish = (list: Manifold[]) => {
      const m = this.t(this.merge(list).simplify(0.004));
      volumes.push(m.volume());
      const parts = m.decompose();
      status.push(m.status() === 'NoError' && m.volume() > 0 && parts.length === 1);
      for (const q of parts) q.delete();
      return toMesh(m);
    };
    const pieces = plan.pieces.map((p, i) => {
      const slabs: Manifold[] = [];
      let z = 0;
      const pb = box(p);
      const bot = this.bottom(p, s, i, plan.tiers[0].top);
      if (bot) { slabs.push(this.slab(this.flipY(bot.section, H), 0, bot.z)); z = bot.z; }
      for (const t of plan.tiers) {
        if (!hitBox(pb, box(t.section))) break;
        const c = this.and(p, t.section);
        if (c.area() < 1e-3) break;
        slabs.push(this.slab(this.flipY(c, H), z, t.top));
        z = t.top;
      }
      return finish(slabs);
    });
    let tray: Mesh | null = null, trayVolume = 0;
    if (s.tray) {
      tray = finish(this.trayParts(doc, plan).sections.map((q) => this.slab(this.flipY(q.c, H), q.z0, q.z1)));
      trayVolume = volumes.pop()!;
    }
    this.solids = { pieces, tray, volumes, trayVolume, status };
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

  inspect(doc: Doc): Inspection {
    try {
      const plan = this.getPlan(doc), s = doc.settings, solid = this.getSolids(doc);
      const checks: Check[] = [];
      const add = (level: Check['level'], title: string, detail: string, pieces?: number[]) => checks.push({ level, title, detail, pieces });

      const audits = [...solid.pieces, ...(solid.tray ? [solid.tray] : [])].map((m) => auditStl(stl([{ mesh: m, dx: 0, dy: 0 }])));
      const broken = audits.map((a, i) => (a.open || !solid.status[i] ? i : -1)).filter((i) => i >= 0);
      if (broken.length) add('bad', '立体に破れがあります', '「ちがう分け方にする」を押すか、ピースの数を減らしてください。', broken.filter((i) => i < solid.pieces.length));
      else add('ok', '立体に穴や破れはありません', `書き出すデータを読み直して、${solid.pieces.length}ピース${solid.tray ? 'とトレイ' : ''}がすべて閉じた形であることを確かめました。`);
      if (Math.abs(plan.cutArea - 1) > 0.002) add('bad', 'ピースに欠けや重なりがあります', '「ちがう分け方にする」を押してください。');

      const dims = plan.layout.pieces.map((p) => { const b = bounds(p); return Math.min(b[2] - b[0], b[3] - b[1]); });
      const minPiece = Math.min(...dims);
      const tiny = dims.flatMap((d, i) => (d < 8 ? [i] : []));
      if (tiny.length) add('warn', `小さすぎるピースが${tiny.length}個あります`, '8mm未満のピースは、なくしたり折れたりしやすくなります。ピースの数を減らすか、サイズを大きくしてください。', tiny);

      const neck: number[] = [];
      plan.pieces.forEach((p, i) => {
        const e = this.grow(p, -0.6), parts = e.decompose();
        if (parts.filter((q) => q.area() > 0.3).length > 1) neck.push(i);
        for (const q of parts) q.delete();
      });
      if (neck.length) add('warn', `折れやすいピースが${neck.length}個あります`, '幅1.2mmより細い部分があります。ピースの数を減らすか、分け方を変えてください。', neck);
      else add('ok', 'ピースに折れやすい部分はありません', '細いところでも1.2mm以上の幅があります。');

      if (s.gap < 0.1) add('warn', 'すき間が狭すぎます', '多くのプリンターでは、はまらなくなります。0.15〜0.3mmがおすすめです。');
      else if (s.gap > 0.45) add('warn', 'すき間が広めです', 'ピースがゆるくなり、持ち上げると外れます。0.15〜0.3mmがおすすめです。');
      else add('ok', `ピースのすき間は${s.gap.toFixed(2)}mmです`, 'ちょうどよい値はプリンターによって変わります。先に「はめ合いテスト」を印刷すると確実です。');

      const lost = [...plan.lost].filter(([, v]) => v > 0.03).map(([id]) => doc.colors.find((c) => c.id === id)?.hex).filter(Boolean);
      if (lost.length && s.thicken) add('ok', '細い線を太らせました', `ノズルの太さ（${s.nozzle}mm）より細い線を、印刷できる太さに直しています。`);
      else if (lost.length) add('warn', '細すぎて印刷できない線があります', `ノズルの太さ（${s.nozzle}mm）より細い線は消えます。「細い線を太らせる」を入れてください。`);

      const low = plan.tiers[0].top;
      if (low < 1.6) add('warn', `いちばん薄いところが${low.toFixed(1)}mmです`, '反ったり折れたりしやすくなります。土台を厚くするか、彫り込みを浅くしてください。');
      const off = plan.tiers.filter((t) => Math.abs(t.top / s.layer - Math.round(t.top / s.layer)) > 0.02);
      if (off.length) add('warn', '高さが積層の厚みで割り切れません', `1層${s.layer}mmの倍数でない高さは、印刷時に丸められます。`);

      const arr = this.arrange(doc, plan);
      if (arr.over.length) add('bad', '印刷台に載らないピースがあります', `印刷台（${s.bedW}×${s.bedD}mm）より大きいピースです。数を増やすか、サイズを小さくしてください。`, arr.over);
      else add('ok', `ピースは印刷台${arr.plates}枚に収まります`, `${s.bedW}×${s.bedD}mmの印刷台に、3mmずつ離して並べます。`);
      if (s.tray) {
        const b = bounds(this.rings(this.trayParts(doc, plan).sections[0].c)), w = b[2] - b[0], h = b[3] - b[1];
        const fits = (w <= s.bedW && h <= s.bedD) || (h <= s.bedW && w <= s.bedD);
        if (!fits) add('warn', 'トレイが印刷台に載りません', `トレイは${w.toFixed(0)}×${h.toFixed(0)}mmです。パズルを小さくするか、トレイを外してください。`);
      }

      const swapOk = plan.tiers.every((t) => t.colors.length <= 1) && plan.tiers.length > 1 && plan.tiers[0].top >= s.base - 1e-6;
      const used = plan.tiers.filter((t) => t.colors.length);
      const swaps = swapOk ? used.slice(1).map((t, i) => {
        const z = used[i].top;
        return { z, layer: Math.round(z / s.layer) + 1, hex: doc.colors.find((c) => c.id === t.colors[0].id)?.hex ?? s.baseHex };
      }) : null;
      return {
        checks, pieceCount: plan.pieces.length, plates: arr.plates,
        volume: solid.volumes.reduce((a, b) => a + b, 0), trayVolume: solid.trayVolume,
        size: [plan.layout.width, plan.layout.height, plan.tiers.at(-1)!.top], minPiece, swaps,
      };
    } finally { this.sweep(); }
  }

  async export(doc: Doc, kind: ExportKind): Promise<ExportFile> {
    const name = doc.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 60) || 'puzzle';
    const STL = 'model/stl', ZIP = 'application/zip';
    try {
      if (kind === 'stl-fit') return { name: 'はめ合いテスト.stl', data: this.fitTest(doc.settings), mime: STL };
      const plan = this.getPlan(doc), s = doc.settings;
      if (kind === '3mf' || kind === 'stl-colors') return await this.exportColors(doc, plan, kind, name);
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

  private async exportColors(doc: Doc, plan: Plan, kind: '3mf' | 'stl-colors', name: string): Promise<ExportFile> {
    const colors = [{ id: -1, name: '土台', hex: doc.settings.baseHex }, ...doc.colors.map((c, i) => ({ id: c.id, name: `色${i + 1}`, hex: c.hex }))];
    const at = new Map(colors.map((c, i) => [c.id, i]));
    const arr = this.arrange(doc, plan);
    // 印刷台が複数になるときは、横に並べて置く
    const gapX = doc.settings.bedW + 30;
    const items: ColoredItem[] = plan.pieces.map((_, i) => ({
      name: `ピース${i + 1}`,
      parts: this.colorParts(doc, plan, i).map((q) => ({ color: at.get(q.color)!, mesh: toMesh(this.t(this.merge(q.slabs).simplify(0.002))) })),
      dx: arr.offset[i].dx + arr.offset[i].plate * gapX, dy: arr.offset[i].dy,
    }));
    if (kind === '3mf') {
      const solid = this.getSolids(doc);
      if (solid.tray) items.push({ name: 'トレイ', parts: [{ color: 0, mesh: solid.tray }], dx: arr.plates * gapX + 10, dy: 10 });
      return { name: `${name}.3mf`, data: await threeMF(items, colors, doc.name), mime: 'model/3mf' };
    }
    const files = [];
    for (let p = 0; p < arr.plates; p++) for (const [k, c] of colors.entries()) {
      const placed = items.flatMap((it, i) => (arr.offset[i].plate !== p ? [] :
        it.parts.filter((q) => q.color === k).map((q) => ({ mesh: q.mesh, dx: arr.offset[i].dx, dy: arr.offset[i].dy }))));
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
      const label = this.cs(digitRings(String(gap), Math.min(6, L * 0.3), 0.8).map((r) => r.map((v, i) => v + (i % 2 ? L * 0.16 : L * 0.42))));
      cells.forEach((c, j) => {
        const p = this.grow(this.cs([c]), -gap / 2, 'Miter');
        const slabs: Manifold[] = [];
        const foot = s.foot ? this.grow(p, -s.foot, 'Miter') : p;
        slabs.push(this.slab(foot, 0, s.layer), this.slab(p, s.layer, s.base - 0.4));
        slabs.push(this.slab(j ? p : this.sub(p, label), s.base - 0.4, s.base));
        items.push({ mesh: toMesh(this.t(this.merge(slabs).simplify(0.004))), dx: 5 + (k % 3) * (2 * L + 6) + j * 5, dy: 5 + Math.floor(k / 3) * (L + 8) });
      });
    });
    return stl(items);
  }

  private pair(L: number, s: Settings, gap: number): Ring[] {
    const board: Ring[] = [[0, 0, 2 * L, 0, 2 * L, L, 0, L]];
    const cells = makeCells(2 * L, L, board, { layout: 'grid', tab: s.tab, count: 2, seed: 1, tabSize: s.tabSize, jitter: 0, gap });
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

/** 書き出しの精度（単精度）で同じ位置になる頂点を1つにまとめ、つぶれた三角形を除く */
const toMesh = (m: Manifold): Mesh => {
  const g = m.getMesh(), n = g.numProp, p = g.vertProperties, count = p.length / n;
  const verts: number[] = [], remap = new Uint32Array(count), seen = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const x = p[n * i], y = p[n * i + 1], z = p[n * i + 2], k = `${x},${y},${z}`;
    let id = seen.get(k);
    if (id === undefined) { seen.set(k, (id = seen.size)); verts.push(x, y, z); }
    remap[i] = id;
  }
  const tris: number[] = [];
  for (let i = 0; i < g.triVerts.length; i += 3) {
    const a = remap[g.triVerts[i]], b = remap[g.triVerts[i + 1]], c = remap[g.triVerts[i + 2]];
    if (a !== b && b !== c && a !== c) tris.push(a, b, c);
  }
  return { verts: Float32Array.from(verts), tris: Uint32Array.from(tris) };
};
/** 表示用。重なりの計算を省くため、段ごとの立体をそのまま並べる */
const soup = (list: Manifold[]): Float32Array => {
  const all = list.map((m) => m.getMesh());
  const o = new Float32Array(all.reduce((s, g) => s + g.triVerts.length * 3, 0));
  let k = 0;
  for (const g of all) for (const v of g.triVerts) for (let c = 0; c < 3; c++) o[k++] = g.vertProperties[v * g.numProp + c];
  return o;
};
const model = (parts: Part[], rings: Ring[], h: number): PieceModel => {
  const b = bounds(rings);
  const bx: Box = [b[0], h - b[3], b[2], h - b[1]];
  return { parts, box: bx, cx: (bx[0] + bx[2]) / 2, cy: (bx[1] + bx[3]) / 2 };
};
