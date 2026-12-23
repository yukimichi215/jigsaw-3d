import { area, bounds, ellipseRing, inRing, strokeRings, thin, type Mat, applyMat } from '../core/geom.ts';
import { boardRing } from '../core/board.ts';
import type { Doc, LayoutResult, Ring, Shape } from '../core/types.ts';
import { h, s, toast, icon } from './dom.ts';
import { makeText, shiftShape } from './edit.ts';
import { quick } from './engine.ts';
import { nextId, store } from './store.ts';

const cache = new WeakMap<Ring[], string>();
export const pathOf = (rings: Ring[]) => {
  let d = cache.get(rings);
  if (d === undefined) {
    d = rings.map((r) => { let t = ''; for (let i = 0; i < r.length; i += 2) t += `${i ? 'L' : 'M'}${+r[i].toFixed(3)} ${+r[i + 1].toFixed(3)}`; return t + 'Z'; }).join('');
    cache.set(rings, d);
  }
  return d;
};

/** 図形のうち、点を含むひとつながりの部分だけを取り出す。[その部分, 残り] */
const splitPart = (rings: Ring[], x: number, y: number): [Ring[], Ring[]] => {
  const outer = rings.filter((r) => area(r) > 0);
  const hit = outer.filter((r) => inRing(r, x, y)).sort((a, b) => area(a) - area(b))[0];
  if (!hit || outer.length === 1) return [rings, []];
  const part = [hit], rest: Ring[] = [];
  for (const r of rings) {
    if (r === hit) continue;
    if (area(r) > 0) { rest.push(r); continue; }
    // 穴は、それを囲むいちばん内側の外周に属する
    const owner = outer.filter((o) => inRing(o, r[0], r[1]) && area(o) > -area(r)).sort((a, b) => area(a) - area(b))[0];
    (owner === hit ? part : rest).push(r);
  }
  return [part, rest];
};

export class Stage2D {
  readonly el: HTMLElement;
  private svg = s('svg', { class: 'canvas2d', tabindex: 0, role: 'application', 'aria-label': '絵を編集する場所' });
  private world = s('g');
  private boardPath = s('path', { class: 'board' });
  private clip = s('path');
  private art = s('g');
  private shapesG = s('g');
  private live = s('path', { 'pointer-events': 'none' });
  private cuts = s('path', { class: 'cuts', 'pointer-events': 'none' });
  private over = s('g');
  private dims = s('g', { class: 'dims', 'pointer-events': 'none' });
  private cursor = s('circle', { class: 'cursor', 'pointer-events': 'none' });
  private z = 1; private px = 0; private py = 0;
  private fitted = false;
  private paths = new Map<number, SVGPathElement>();
  private pointers = new Map<number, [number, number]>();
  private drag: { kind: string; start: [number, number]; pts: Ring; mat: Mat; id: number; hit: number | null } | null = null;
  private pinch: { d: number; cx: number; cy: number } | null = null;
  private space = false;
  private hero = h('div', { class: 'hero' }, h('img', { src: 'hero.svg', alt: '' }), h('p', {}, 'SVGの絵を、3Dプリンターで作れるジグソーパズルに'));
  highlight: number[] = [];
  /** 上に重なる道具の設定欄の下端。絵が隠れないように空ける */
  topInset: () => number = () => 0;
  /** 自動で全体表示にしている間は、まわりの部品の大きさが変わったら合わせ直す */
  private auto = true;
  private inset = 0;

  constructor() {
    const defs = s('defs', {}, s('clipPath', { id: 'board-clip' }, this.clip));
    this.art.append(this.shapesG, this.live);
    this.world.append(this.boardPath, s('g', { 'clip-path': 'url(#board-clip)' }, this.art), this.cuts, this.dims, this.over, this.cursor);
    this.svg.append(defs, this.world);
    this.el = h('div', { class: 'stage2d' }, this.svg, this.hero,
      h('div', { class: 'zoom' },
        h('button', { type: 'button', title: '小さく表示', 'aria-label': '小さく表示', onclick: () => this.zoom(1 / 1.3) }, icon('minus')),
        h('button', { type: 'button', title: '全体を表示', 'aria-label': '全体を表示', onclick: () => this.fit() }, icon('fit')),
        h('button', { type: 'button', title: '大きく表示', 'aria-label': '大きく表示', onclick: () => this.zoom(1.3) }, icon('plus'))));
    new ResizeObserver(() => { if (this.svg.clientWidth) this.fit(); }).observe(this.el);
    this.svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoom(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)), this.at(e));
    }, { passive: false });
    this.svg.addEventListener('pointerdown', (e) => this.down(e));
    this.svg.addEventListener('pointermove', (e) => this.move(e));
    this.svg.addEventListener('pointerup', (e) => this.up(e));
    this.svg.addEventListener('pointercancel', (e) => this.up(e, true));
    this.svg.addEventListener('pointerleave', () => this.cursor.setAttribute('r', '0'));
    this.svg.addEventListener('contextmenu', (e) => e.preventDefault());
    addEventListener('keydown', (e) => { if (e.code === 'Space' && e.target === this.svg) { this.space = true; e.preventDefault(); this.look(); } });
    addEventListener('keyup', (e) => { if (e.code === 'Space') { this.space = false; this.look(); } });
  }

  private at(e: MouseEvent): [number, number] {
    const r = this.svg.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }
  private toMm(p: [number, number]): [number, number] { return [(p[0] - this.px) / this.z, (p[1] - this.py) / this.z]; }

  /** 計算結果が届く前でも表示できるよう、置き場所を自分でも求める */
  private lay(d: Doc): LayoutResult {
    if (store.layout) return store.layout;
    const st = d.settings, ring = boardRing(st.board === 'silhouette' ? 'round' : st.board, st.width, st.height);
    const m = st.margin, w = st.width - 2 * m, ht = st.height - 2 * m, k = Math.min(w / d.artW, ht / d.artH);
    return { board: [ring], pieces: [], scale: k, ox: m + (w - d.artW * k) / 2, oy: m + (ht - d.artH * k) / 2, width: st.width, height: st.height };
  }
  private toArt(p: [number, number]): [number, number] {
    const l = this.lay(store.doc!), [x, y] = this.toMm(p);
    return [(x - l.ox) / l.scale, (y - l.oy) / l.scale];
  }

  /** まわりの部品の並び。変わったら、絵を収め直す */
  private around() { return this.topInset() + (store.ui.drawing && store.ui.step === 2 ? 1e4 : 0); }
  fit() {
    if (!store.doc) return;
    const l = this.lay(store.doc), w = this.svg.clientWidth, ht = this.svg.clientHeight;
    if (!w || !ht) return;
    const small = matchMedia('(max-width: 760px)').matches;
    this.inset = this.around();
    this.auto = true;
    const left = small ? 14 : store.ui.drawing && store.ui.step === 2 ? 82 : 40, pad = 40, top = Math.max(small ? 50 : 58, this.topInset() + 12), bottom = small ? (store.tool === 'look' ? 44 : 88) : 62;
    this.z = Math.min((w - left - pad) / l.width, Math.max(40, ht - top - bottom) / l.height);
    this.px = left + (w - left - pad - l.width * this.z) / 2;
    this.py = top + (ht - top - bottom - l.height * this.z) / 2;
    this.fitted = true;
    this.view();
  }
  private zoom(f: number, p: [number, number] = [this.svg.clientWidth / 2, this.svg.clientHeight / 2]) {
    const z = Math.min(200, Math.max(0.4, this.z * f)), k = z / this.z;
    this.px = p[0] - (p[0] - this.px) * k;
    this.py = p[1] - (p[1] - this.py) * k;
    this.z = z;
    this.auto = false;
    this.view();
  }
  private view() {
    this.world.setAttribute('transform', `translate(${this.px} ${this.py}) scale(${this.z})`);
    const g = this.z * 10;
    this.svg.style.backgroundSize = `${g * 5}px ${g * 5}px, ${g * 5}px ${g * 5}px, ${g}px ${g}px, ${g}px ${g}px`;
    this.svg.style.backgroundPosition = `${this.px}px ${this.py}px`;
    this.drawDims();
    this.drawSelection();
    this.look();
  }

  private size = '';
  update() {
    const d = store.doc;
    this.hero.hidden = !!d;
    this.world.toggleAttribute('hidden', !d);
    if (!d) { this.look(); return; }
    const l = this.lay(d);
    const size = `${l.width.toFixed(1)},${l.height.toFixed(1)}`;
    if (size !== this.size || !this.fitted || (this.auto && !this.drag && this.around() !== this.inset)) { this.size = size; this.fit(); }
    const bd = pathOf(l.board);
    this.boardPath.setAttribute('d', bd);
    this.boardPath.setAttribute('fill', d.settings.baseHex);
    this.clip.setAttribute('d', bd);
    this.art.setAttribute('transform', `translate(${l.ox} ${l.oy}) scale(${l.scale})`);
    const hex = new Map(d.colors.map((c) => [c.id, c.hex]));
    const keep = new Set<number>();
    let prev: SVGPathElement | null = null;
    for (const q of d.shapes) {
      keep.add(q.id);
      let p = this.paths.get(q.id);
      if (!p) { p = s('path', { 'data-id': q.id }); this.paths.set(q.id, p); }
      const dd = pathOf(q.rings);
      if (p.getAttribute('d') !== dd) p.setAttribute('d', dd);
      const f = q.color === null ? d.settings.baseHex : hex.get(q.color) ?? '#888888';
      if (p.getAttribute('fill') !== f) p.setAttribute('fill', f);
      const want: ChildNode | null = prev ? prev.nextSibling : this.shapesG.firstChild;
      if (want !== p) this.shapesG.insertBefore(p, want);
      prev = p;
    }
    for (const [id, p] of this.paths) if (!keep.has(id)) { p.remove(); this.paths.delete(id); }
    this.cuts.setAttribute('d', store.ui.step > 1 ? l.pieces.map(pathOf).join('') : '');
    this.cuts.classList.toggle('faint', store.ui.step === 2);
    this.drawDims();
    this.drawSelection();
    this.look();
  }

  private look() {
    this.svg.dataset.tool = this.space ? 'pan' : store.tool;
    // 手順2では、道具を出していないあいだ、拡大のボタンも出さない。動かしたあとは、戻せるように出す
    (this.el.lastElementChild as HTMLElement).hidden = !store.doc || (store.tool === 'look' && this.auto);
  }

  private drawDims() {
    const d = store.doc;
    if (!d) return;
    const l = this.lay(d), k = 1 / this.z, o = 14 * k;
    const line = (a: number[]) => s('path', { d: `M${a[0]} ${a[1]}L${a[2]} ${a[3]}`, 'stroke-width': k });
    const label = (x: number, y: number, t: string, rot = 0) => {
      const e = s('text', { x, y, 'font-size': 12 * k, 'text-anchor': 'middle', transform: rot ? `rotate(${rot} ${x} ${y})` : null });
      e.textContent = t;
      return e;
    };
    const w = l.width, ht = l.height;
    this.dims.replaceChildren(
      line([0, ht + o, w, ht + o]), line([0, ht + o - 4 * k, 0, ht + o + 4 * k]), line([w, ht + o - 4 * k, w, ht + o + 4 * k]),
      label(w / 2, ht + o + 15 * k, `${+w.toFixed(1)} mm`),
      line([w + o, 0, w + o, ht]), line([w + o - 4 * k, 0, w + o + 4 * k, 0]), line([w + o - 4 * k, ht, w + o + 4 * k, ht]),
      label(w + o + 14 * k, ht / 2, `${+ht.toFixed(1)} mm`, 90),
      ...this.highlight.filter((i) => l.pieces[i]).map((i) => s('path', { d: pathOf(l.pieces[i]), class: 'hot', 'stroke-width': 3 * k })),
    );
  }

  private selBox(): [number, number, number, number] | null {
    const d = store.doc;
    const sel = d?.shapes.filter((q) => store.ui.selection.includes(q.id)) ?? [];
    return sel.length ? bounds(sel.flatMap((q) => q.rings)) : null;
  }
  private drawSelection() {
    const b = store.tool === 'select' ? this.selBox() : null;
    if (!b || !store.doc) { this.over.replaceChildren(); return; }
    const l = this.lay(store.doc), k = 1 / this.z;
    const m: Mat = [l.scale, 0, 0, l.scale, l.ox, l.oy];
    const c = applyMat(m, applyMat(this.drag?.mat ?? [1, 0, 0, 1, 0, 0], [b[0], b[1], b[2], b[1], b[2], b[3], b[0], b[3]]));
    const top = [(c[0] + c[2]) / 2, (c[1] + c[3]) / 2], n = [c[0] - c[6], c[1] - c[7]], nl = Math.hypot(n[0], n[1]) || 1;
    const rot = [top[0] + (n[0] / nl) * 24 * k, top[1] + (n[1] / nl) * 24 * k];
    const dot = (x: number, y: number, kind: string) => s('g', { 'data-handle': kind },
      s('circle', { cx: x, cy: y, r: 16 * k, fill: 'transparent' }), s('circle', { cx: x, cy: y, r: 6 * k, class: 'handle', 'stroke-width': 2 * k }));
    this.over.replaceChildren(
      s('path', { d: `M${c.join(' ')}Z`, class: 'selbox', 'stroke-width': 1.5 * k, 'pointer-events': 'none' }),
      s('path', { d: `M${top.join(' ')}L${rot.join(' ')}`, class: 'selbox', 'stroke-width': 1.5 * k, 'pointer-events': 'none' }),
      dot(rot[0], rot[1], 'rotate'), ...[0, 1, 2, 3].map((i) => dot(c[2 * i], c[2 * i + 1], 'scale')),
    );
  }

  private down(e: PointerEvent) {
    const d = store.doc;
    if (!d) return;
    this.svg.focus({ preventScroll: true });
    try { this.svg.setPointerCapture(e.pointerId); } catch { /* 離した直後に届いた場合 */ }
    const p = this.at(e);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size === 2) {
      // 2本目の指が触れたら、描きかけをやめて拡大と移動に切り替える
      this.cancel();
      const [a, b] = [...this.pointers.values()];
      this.pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2 };
      return;
    }
    if (this.pointers.size > 2) return;
    const el = e.target as Element, tool = store.tool;
    const hit = el.getAttribute('data-id'), handle = el.closest('[data-handle]')?.getAttribute('data-handle');
    const start = this.toArt(p);
    let kind: string = tool;
    if (e.button === 1 || e.button === 2 || this.space || tool === 'none') kind = 'pan';
    else if (tool === 'select') kind = handle ?? (hit && store.ui.selection.includes(+hit) && !e.shiftKey ? 'move' : 'pick');
    this.drag = { kind, start, pts: [...start], mat: [1, 0, 0, 1, 0, 0], id: e.pointerId, hit: hit ? +hit : null };
    if (kind === 'brush' || kind === 'erase') this.drawLive();
  }

  private move(e: PointerEvent) {
    const p = this.at(e), was = this.pointers.get(e.pointerId);
    if (was) this.pointers.set(e.pointerId, p);
    this.hover(p, e.pointerType);
    if (this.pinch && this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      const n = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2 };
      this.px += n.cx - this.pinch.cx; this.py += n.cy - this.pinch.cy;
      this.zoom(n.d / (this.pinch.d || 1), [n.cx, n.cy]);
      this.pinch = n;
      return;
    }
    const g = this.drag;
    if (!g || g.id !== e.pointerId || !was) return;
    const q = this.toArt(p);
    if (['pan', 'pick', 'look'].includes(g.kind)) {
      const o = this.toMm(p), st = this.lay(store.doc!), s0 = [g.start[0] * st.scale + st.ox, g.start[1] * st.scale + st.oy];
      if (g.kind !== 'pan' && Math.hypot(o[0] - s0[0], o[1] - s0[1]) * this.z < 6) return;
      g.kind = 'pan';
      this.px += p[0] - was[0]; this.py += p[1] - was[1];
      this.auto = false;
      this.view();
      return;
    }
    if (g.kind === 'brush' || g.kind === 'erase') {
      for (const ev of e.getCoalescedEvents?.() ?? [e]) g.pts.push(...this.toArt(this.at(ev)));
      this.drawLive();
    } else if (g.kind === 'rect' || g.kind === 'ellipse') {
      let [x, y] = q;
      if (e.shiftKey) {
        const m = Math.max(Math.abs(x - g.start[0]), Math.abs(y - g.start[1]));
        x = g.start[0] + Math.sign(x - g.start[0]) * m; y = g.start[1] + Math.sign(y - g.start[1]) * m;
      }
      g.pts = [...g.start, x, y];
      this.drawLive();
    } else if (['move', 'scale', 'rotate'].includes(g.kind)) {
      const b = this.selBox();
      if (!b) return;
      const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
      if (g.kind === 'move') g.mat = [1, 0, 0, 1, q[0] - g.start[0], q[1] - g.start[1]];
      if (g.kind === 'scale') {
        const k = Math.max(0.03, Math.hypot(q[0] - cx, q[1] - cy) / Math.hypot(g.start[0] - cx, g.start[1] - cy));
        g.mat = [k, 0, 0, k, cx - k * cx, cy - k * cy];
      }
      if (g.kind === 'rotate') {
        let a = Math.atan2(q[1] - cy, q[0] - cx) + Math.PI / 2;
        const step = Math.PI / 12;
        if (e.shiftKey || Math.abs(a - Math.round(a / step) * step) < 0.03) a = Math.round(a / step) * step;
        const c = Math.cos(a), sn = Math.sin(a);
        g.mat = [c, sn, -sn, c, cx - c * cx + sn * cy, cy - sn * cx - c * cy];
      }
      for (const id of store.ui.selection) this.paths.get(id)?.setAttribute('transform', `matrix(${g.mat.join(' ')})`);
      this.drawSelection();
    }
  }

  private hover(p: [number, number], type: string) {
    const t = store.tool, on = (t === 'brush' || t === 'erase') && type !== 'touch' && !this.space;
    const [x, y] = this.toMm(p);
    this.cursor.setAttribute('cx', String(x));
    this.cursor.setAttribute('cy', String(y));
    this.cursor.setAttribute('r', on ? String(store.ui.brush / 2) : '0');
    this.cursor.setAttribute('stroke-width', String(1.5 / this.z));
  }

  private drawLive() {
    const g = this.drag!, d = store.doc!, l = this.lay(d);
    const hex = g.kind === 'erase' ? d.settings.baseHex : d.colors.find((c) => c.id === store.ui.color)?.hex ?? d.settings.baseHex;
    const box = g.kind === 'rect' || g.kind === 'ellipse';
    this.live.setAttribute('d', box ? pathOf([this.boxRing(g.kind, g.pts)]) : `M${g.pts.join(' ')}${g.pts.length === 2 ? 'h0.001' : ''}`);
    this.live.setAttribute('fill', box ? hex : 'none');
    this.live.setAttribute('stroke', box ? 'none' : hex);
    this.live.setAttribute('stroke-width', String(store.ui.brush / l.scale));
    this.live.setAttribute('stroke-linecap', 'round');
    this.live.setAttribute('stroke-linejoin', 'round');
  }
  private boxRing(kind: string, p: Ring): Ring {
    const x0 = Math.min(p[0], p[2] ?? p[0]), x1 = Math.max(p[0], p[2] ?? p[0]), y0 = Math.min(p[1], p[3] ?? p[1]), y1 = Math.max(p[1], p[3] ?? p[1]);
    return kind === 'rect' ? [x0, y0, x1, y0, x1, y1, x0, y1] : ellipseRing((x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2);
  }

  private cancel() {
    if (this.drag) for (const id of store.ui.selection) this.paths.get(id)?.removeAttribute('transform');
    this.drag = null;
    this.live.removeAttribute('d');
    this.drawSelection();
  }

  private async up(e: PointerEvent, abort = false) {
    this.pointers.delete(e.pointerId);
    if (this.pinch) { if (!this.pointers.size) this.pinch = null; return; }
    const g = this.drag, d = store.doc;
    if (!g || g.id !== e.pointerId || !d) return;
    if (abort) { this.cancel(); return; }
    const q = this.toArt(this.at(e));
    switch (g.kind) {
      case 'pick': {
        const cur = store.ui.selection;
        store.setUi({ selection: g.hit === null ? [] : e.shiftKey ? (cur.includes(g.hit) ? cur.filter((i) => i !== g.hit) : [...cur, g.hit]) : [g.hit] });
        break;
      }
      case 'look': store.setUi({ color: d.shapes.find((x) => x.id === g.hit)?.color ?? null }); break;
      case 'fill': this.fill(g.hit, q); break;
      case 'text': void this.placeText(q); break;
      case 'move': case 'scale': case 'rotate': {
        if (g.mat.every((v, i) => v === [1, 0, 0, 1, 0, 0][i])) break;
        this.drag = null;
        const m = g.mat;
        for (const id of store.ui.selection) this.paths.get(id)?.removeAttribute('transform');
        store.commit({ ...d, shapes: d.shapes.map((x) => (store.ui.selection.includes(x.id) ? shiftShape(x, m) : x)) });
        break;
      }
      case 'brush': case 'erase': case 'rect': case 'ellipse': {
        const color = g.kind === 'erase' ? null : store.ui.color;
        const k = this.lay(d).scale;
        const box = g.kind === 'rect' || g.kind === 'ellipse';
        if (box && (g.pts.length < 4 || Math.min(Math.abs(g.pts[2] - g.pts[0]), Math.abs(g.pts[3] - g.pts[1])) * k < 0.5)) break;
        const rings = box ? [this.boxRing(g.kind, g.pts)] : strokeRings(thin(g.pts, 0.06 / k), false, store.ui.brush / k, 'round', 'round', 4, 0.03 / k);
        this.drag = null;
        await this.addShape(rings, color);
        break;
      }
    }
    this.drag = null;
    if (!this.pointers.size) this.live.removeAttribute('d');
  }

  private async addShape(rings: Ring[], color: number | null): Promise<number | null> {
    const [c] = await quick.normalize([{ id: 1, rings, rule: 'nonzero', color }], null);
    const d = store.doc;
    if (!d || !c) return null;
    const id = nextId(d.shapes);
    store.commit({ ...d, shapes: [...d.shapes, { ...c, id }] });
    return id;
  }

  private fill(hit: number | null, p: [number, number]) {
    const d = store.doc!, color = store.ui.color;
    const i = d.shapes.findIndex((q) => q.id === hit);
    if (i < 0) { toast('ここは土台です。一覧の「土台」で色を変えられます。'); return; }
    const sh = d.shapes[i];
    if (sh.color === color) return;
    let shapes: Shape[];
    if (store.ui.fillScope === 'color') shapes = d.shapes.map((q) => (q.color === sh.color ? { ...q, color } : q));
    else {
      const [part, rest] = store.ui.fillScope === 'part' ? splitPart(sh.rings, p[0], p[1]) : [sh.rings, []];
      const id = nextId(d.shapes);
      shapes = d.shapes.flatMap((q) => (q !== sh ? [q] : rest.length
        ? [{ ...q, rings: rest, text: undefined }, { ...q, id, rings: part, color, text: undefined }] : [{ ...q, color }]));
    }
    store.commit({ ...d, shapes });
  }

  private async placeText(p: [number, number]) {
    const t = store.ui.text.trim();
    if (!t) { toast('先に、入れる文字を書いてください。'); return; }
    const k = store.ui.textSize / this.lay(store.doc!).scale;
    const c = await makeText({ value: t, font: store.ui.font, bold: store.ui.bold, mat: [k, 0, 0, k, p[0], p[1]] }, store.ui.color);
    if (!c) { toast('この文字は図形にできませんでした。別の文字を試してください。'); return; }
    const d = store.doc;
    if (!d) return;
    const id = nextId(d.shapes);
    store.commit({ ...d, shapes: [...d.shapes, { ...c, id }] });
    store.setUi({ tool: 'select', selection: [id] });
  }
}
