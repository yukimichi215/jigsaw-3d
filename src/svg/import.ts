import { toHex, type RGB } from '../core/color.ts';
import { applyMat, bounds, dash, ellipseRing, IDENT, mul, roundRect, strokeRings, type Box, type Cap, type Join, type Mat } from '../core/geom.ts';
import { flattenPath, matScale, type SubPath } from '../core/path.ts';
import type { Doubt, FillRule, Ring } from '../core/types.ts';
import { traceAlpha } from './trace.ts';

export interface RawShape { rings: Ring[]; rule: FillRule; hex: string; clips?: { rings: Ring[]; rule: FillRule }[] }
export interface Imported { shapes: RawShape[]; frame: Box; notes: string[]; doubt?: Doubt }

export class ImportError extends Error {}

const NS = 'http://www.w3.org/2000/svg';
const DROP = 'script,foreignObject,iframe,audio,video,canvas,object,embed,animate,animateMotion,animateTransform,set,handler,listener';
const SKIP = new Set(['defs', 'clippath', 'mask', 'pattern', 'marker', 'symbol', 'title', 'desc', 'metadata', 'style', 'lineargradient', 'radialgradient', 'filter', 'view']);
const MAX_SHAPES = 6000;

/** プログラムや外部への参照を取り除く */
const sanitize = (root: Element) => {
  root.querySelectorAll(DROP).forEach((e) => e.remove());
  for (const e of [root, ...root.querySelectorAll('*')]) {
    for (const a of [...e.attributes]) {
      const n = a.localName.toLowerCase();
      if (n.startsWith('on')) e.removeAttributeNode(a);
      else if (n === 'href' && !a.value.trim().startsWith('#') && !(e.localName === 'image')) e.removeAttributeNode(a);
      else if (/url\(\s*['"]?\s*(?!['"]?#)/i.test(a.value)) e.removeAttributeNode(a);
    }
    if (e.localName === 'style') {
      e.textContent = (e.textContent ?? '').replace(/@import[^;]*;?/gi, '').replace(/url\(\s*['"]?\s*(?!#)[^)]*\)/gi, 'none');
    }
  }
};

const ref = (root: Element, v: string | null) => {
  const m = /#([^'")]+)/.exec(v ?? '');
  return m ? root.querySelector(`[id="${CSS.escape(m[1])}"]`) ?? null : null;
};

/** use を、参照先の中身に置き換える */
const expandUses = (root: Element) => {
  for (let depth = 0; depth < 8; depth++) {
    const uses = [...root.querySelectorAll('use')];
    if (!uses.length) return;
    for (const u of uses) {
      const src = ref(root, u.getAttribute('href') ?? u.getAttributeNS('http://www.w3.org/1999/xlink', 'href'));
      if (!src || src.contains(u) || root.querySelectorAll('*').length > 60000) { u.remove(); continue; }
      const g = document.createElementNS(NS, 'g');
      for (const a of [...u.attributes]) if (!['x', 'y', 'width', 'height', 'href'].includes(a.localName)) g.setAttribute(a.name, a.value);
      const shift = document.createElementNS(NS, 'g');
      shift.setAttribute('transform', `translate(${parseFloat(u.getAttribute('x') ?? '0') || 0} ${parseFloat(u.getAttribute('y') ?? '0') || 0})`);
      let body = src.cloneNode(true) as Element;
      if (src.localName === 'symbol') {
        const s = document.createElementNS(NS, 'svg');
        for (const a of [...body.attributes]) s.setAttribute(a.name, a.value);
        s.setAttribute('width', u.getAttribute('width') ?? '100%');
        s.setAttribute('height', u.getAttribute('height') ?? '100%');
        s.append(...body.childNodes);
        body = s;
      }
      body.removeAttribute('id');
      shift.append(body);
      g.append(shift);
      u.replaceWith(g);
    }
  }
  root.querySelectorAll('use').forEach((u) => u.remove());
};

let probe: CanvasRenderingContext2D | null = null;
/** CSSの色を [r,g,b,a] にする */
const rgba = (v: string): [number, number, number, number] => {
  const m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(v);
  if (m) return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
  probe ??= Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })!;
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = '#000';
  probe.fillStyle = v;
  probe.fillRect(0, 0, 1, 1);
  const d = probe.getImageData(0, 0, 1, 1).data;
  return [d[0], d[1], d[2], d[3] / 255];
};

const toMat = (m: DOMMatrix | SVGMatrix | null): Mat => (m ? [m.a, m.b, m.c, m.d, m.e, m.f] : IDENT);

export const importSvg = async (text: string): Promise<Imported> => {
  const parsed = new DOMParser().parseFromString(text.replace(/<!DOCTYPE[^>[]*(\[[\s\S]*?\])?[^>]*>/i, (d) => {
    // Illustratorの書き出しに含まれる名前空間の短縮表記だけは生かす
    return /<!ENTITY\s+\w+\s+"https?:\/\/[^"<&]*"/.test(d) && !/SYSTEM|&/.test(d.replace(/^<!DOCTYPE[^[]*/, '')) ? d.replace(/PUBLIC\s+"[^"]*"\s+"[^"]*"|SYSTEM\s+"[^"]*"/, '') : '';
  }), 'image/svg+xml');
  if (parsed.querySelector('parsererror') || parsed.documentElement.localName !== 'svg') {
    throw new ImportError('SVGとして読めないファイルです。画像ファイルの名前だけをsvgに変えたものは使えません。別のSVGを選んでください。');
  }
  const root = document.importNode(parsed.documentElement, true) as unknown as SVGSVGElement;
  sanitize(root);
  expandUses(root);

  const notes = new Set<string>();
  const px = (n: string) => {
    const v = root.getAttribute(n);
    return v && !v.includes('%') ? root[n as 'width'].baseVal : null;
  };
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-20000px;top:0;width:1000px;height:1000px;overflow:hidden;opacity:1;color:#000;';
  host.setAttribute('aria-hidden', 'true');
  document.body.append(host);
  host.attachShadow({ mode: 'open' }).append(root);
  try {
    let vb = root.viewBox.baseVal;
    let frame: Box | null = root.hasAttribute('viewBox') && vb && vb.width > 0 && vb.height > 0
      ? [vb.x, vb.y, vb.x + vb.width, vb.y + vb.height] : null;
    if (!frame) {
      const w = px('width')?.value, h = px('height')?.value;
      if (w && h) frame = [0, 0, w, h];
      else {
        const b = root.getBBox();
        if (b.width > 0 && b.height > 0) frame = [b.x, b.y, b.x + b.width, b.y + b.height];
      }
    }
    if (!frame) throw new ImportError('絵が入っていないSVGです。別のファイルを選んでください。');
    const fw = frame[2] - frame[0], fh = frame[3] - frame[1];
    root.setAttribute('viewBox', `${frame[0]} ${frame[1]} ${fw} ${fh}`);
    root.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    root.setAttribute('width', '1000');
    root.setAttribute('height', '1000');
    root.style.cssText += ';display:block!important;transform:none!important;width:1000px!important;height:1000px!important;';
    const tol = Math.hypot(fw, fh) / 5000;
    const base = root.getScreenCTM()!.inverse();
    const shapes: RawShape[] = [];

    const local = (e: Element, t: number): SubPath[] => {
      const n = (k: string) => (e as unknown as Record<string, SVGAnimatedLength>)[k].baseVal.value;
      switch (e.localName) {
        case 'path': {
          const css = /^path\(["']([^"']+)["']\)$/.exec(getComputedStyle(e).getPropertyValue('d'));
          return flattenPath(css?.[1] ?? e.getAttribute('d') ?? '', t);
        }
        case 'rect': {
          const w = n('width'), h = n('height');
          if (!(w > 0 && h > 0)) return [];
          const rx = e.hasAttribute('rx') ? n('rx') : n('ry'), ry = e.hasAttribute('ry') ? n('ry') : rx;
          if (rx > 0 && ry > 0) {
            // 角の丸みが縦横でちがう場合は、縦を伸び縮みさせて合わせる
            const k = Math.min(ry, h / 2) / Math.min(rx, w / 2);
            const r = roundRect(0, 0, w / t * 0.05, (h / k) / t * 0.05, Math.min(rx, w / 2) / t * 0.05);
            return [{ pts: r.map((v, i) => (i % 2 ? n('y') + v * k * t * 20 : n('x') + v * t * 20)), closed: true }];
          }
          return [{ pts: roundRect(n('x'), n('y'), w, h, 0), closed: true }];
        }
        case 'circle': case 'ellipse': {
          const c = e.localName === 'circle';
          const rx = n(c ? 'r' : 'rx'), ry = n(c ? 'r' : 'ry');
          if (!(rx > 0 && ry > 0)) return [];
          const k = Math.ceil(Math.PI / Math.acos(Math.max(0, 1 - t / Math.max(rx, ry, t * 1.01))));
          return [{ pts: ellipseRing(n('cx'), n('cy'), rx, ry, Math.max(16, Math.min(400, k))), closed: true }];
        }
        case 'line': return [{ pts: [n('x1'), n('y1'), n('x2'), n('y2')], closed: false }];
        case 'polyline': case 'polygon': {
          const p = [...(e as SVGPolygonElement).points].flatMap((q) => [q.x, q.y]);
          return p.length >= 4 ? [{ pts: p, closed: e.localName === 'polygon' }] : [];
        }
      }
      return [];
    };

    const clipOf = (c: Element, user: Mat, target: Element): { rings: Ring[]; rule: FillRule } => {
      let m = user;
      if (c.getAttribute('clipPathUnits') === 'objectBoundingBox') {
        const b = (target as SVGGraphicsElement).getBBox();
        m = mul(m, [b.width, 0, 0, b.height, b.x, b.y]);
      }
      const own = (e: Element): Mat => toMat((e as SVGGraphicsElement).transform?.baseVal.consolidate()?.matrix ?? null);
      m = mul(m, own(c));
      const rings: Ring[] = [];
      let rule: FillRule = 'nonzero';
      const walk = (e: Element, mm: Mat) => {
        const k = mul(mm, own(e));
        if (e.localName === 'g') { for (const q of e.children) walk(q, k); return; }
        if (e.localName === 'text') notes.add('文字の形での切り抜きは再現できないため、切り抜かずに取り込みました。');
        if (getComputedStyle(e).clipRule === 'evenodd') rule = 'evenodd';
        rings.push(...local(e, tol / matScale(k)).map((s) => applyMat(k, s.pts)));
      };
      for (const e of c.children) walk(e, m);
      return { rings, rule };
    };

    const paint = (v: string, opacity: number): string | null => {
      if (v === 'none' || opacity < 0.04) return null;
      let c: [number, number, number, number];
      if (v.startsWith('url(')) {
        const p = ref(root, v);
        if (p?.localName.endsWith('Gradient')) {
          notes.add('グラデーションは、平均した1色に置き換えました。');
          let s: Element | null = p;
          for (let i = 0; s && i < 6 && !s.querySelector('stop'); i++) s = ref(root, s.getAttribute('href') ?? s.getAttributeNS('http://www.w3.org/1999/xlink', 'href'));
          const stops = [...(s?.querySelectorAll('stop') ?? [])].map((q) => {
            const cs = getComputedStyle(q), k = rgba(cs.stopColor);
            return [k[0], k[1], k[2], k[3] * parseFloat(cs.stopOpacity || '1')] as const;
          });
          if (!stops.length) return null;
          const w = stops.reduce((q, k) => q + k[3], 0) || 1;
          c = [0, 1, 2].map((i) => stops.reduce((q, k) => q + k[i] * k[3], 0) / w).concat(w / stops.length) as typeof c;
        } else {
          notes.add('模様の塗りつぶしは、灰色に置き換えました。');
          c = [160, 160, 160, 1];
        }
      } else c = rgba(v);
      const a = c[3] * opacity;
      if (a < 0.04) return null;
      if (a < 0.98) notes.add('半透明の色は、白い紙に重ねたときの色に置き換えました。');
      return toHex([0, 1, 2].map((i) => c[i] * a + 255 * (1 - a)) as RGB);
    };

    const texts: { el: SVGGraphicsElement; at: number; hex: string; clips: RawShape['clips'] }[] = [];
    const visit = (e: Element, alpha: number, clips: NonNullable<RawShape['clips']>) => {
      if (shapes.length > MAX_SHAPES) throw new ImportError(`図形が多すぎます（${MAX_SHAPES}個まで）。描画ソフトで絵を単純にしてから書き出してください。`);
      const name = e.localName.toLowerCase();
      if (e.namespaceURI !== NS || SKIP.has(name)) return;
      const cs = getComputedStyle(e);
      if (cs.display === 'none') return;
      const op = alpha * parseFloat(cs.opacity || '1');
      const m = mul(toMat(base), toMat((e as SVGGraphicsElement).getScreenCTM?.() ?? null));
      if (cs.clipPath && cs.clipPath !== 'none') {
        const c = ref(root, cs.clipPath);
        if (c?.localName === 'clipPath') clips = [...clips, clipOf(c, m, e)];
      }
      if (cs.mask && cs.mask !== 'none' && ref(root, cs.mask)) notes.add('マスク（ぼかしながらの切り抜き）は再現できないため、省きました。');
      if (name === 'image') { notes.add('SVGに埋め込まれた写真は使えないため、省きました。'); return; }
      if (name === 'text') {
        if (cs.visibility === 'visible') {
          const hex = paint(cs.fill, op * parseFloat(cs.fillOpacity || '1')) ?? paint(cs.stroke, op);
          if (hex) texts.push({ el: e as SVGGraphicsElement, at: shapes.length, hex, clips });
        }
        return;
      }
      if (['svg', 'g', 'a', 'switch'].includes(name)) {
        for (const c of e.children) { visit(c, op, clips); if (name === 'switch') break; }
        return;
      }
      if (cs.visibility !== 'visible') return;
      const k = matScale(m);
      if (!(k > 1e-9)) return;
      const subs = local(e, tol / k);
      if (!subs.length) return;
      const extra = clips.length ? { clips } : {};
      const fill = () => {
        const hex = paint(cs.fill, op * parseFloat(cs.fillOpacity || '1'));
        const rings = subs.filter((s) => s.pts.length >= 6).map((s) => applyMat(m, s.pts));
        if (hex && rings.length) shapes.push({ rings, rule: cs.fillRule === 'evenodd' ? 'evenodd' : 'nonzero', hex, ...extra });
      };
      const stroke = () => {
        const w = parseFloat(cs.strokeWidth) * (cs.getPropertyValue('vector-effect') === 'non-scaling-stroke' ? 1 / k : 1);
        const hex = w > 0 ? paint(cs.stroke, op * parseFloat(cs.strokeOpacity || '1')) : null;
        if (!hex) return;
        const pat = cs.strokeDasharray === 'none' ? [] : cs.strokeDasharray.split(/[\s,]+/).map(parseFloat).filter((v) => v >= 0);
        if (pat.length % 2) pat.push(...pat);
        const rings = subs.flatMap((s) => {
          const list = pat.length ? dash(s.pts, s.closed, pat, parseFloat(cs.strokeDashoffset) || 0).map((p) => ({ pts: p, closed: false })) : [s];
          return list.flatMap((p) => strokeRings(p.pts, p.closed, w, cs.strokeLinecap as Cap, cs.strokeLinejoin as Join, parseFloat(cs.strokeMiterlimit) || 4, tol / k));
        }).map((r) => applyMat(m, r));
        if (rings.length) shapes.push({ rings, rule: 'nonzero', hex, ...extra });
      };
      if (/^stroke/.test(cs.getPropertyValue('paint-order'))) { stroke(); fill(); } else { fill(); stroke(); }
    };
    visit(root, 1, []);

    // 文字は、いちど画像として描いてから輪郭をなぞる
    let added = 0;
    for (const t of texts) {
      const rings = await traceText(root, t.el, frame).catch(() => []);
      if (!rings.length) { notes.add('一部の文字を取り込めませんでした。描画ソフトで「アウトライン化」してから書き出すと確実です。'); continue; }
      shapes.splice(t.at + added++, 0, { rings, rule: 'evenodd', hex: t.hex, ...(t.clips?.length ? { clips: t.clips } : {}) });
      notes.add('文字は、このパソコンにある書体で図形にしました。元と書体がちがうときは、描画ソフトで「アウトライン化」してから書き出してください。');
    }
    if (!shapes.length) throw new ImportError(notes.size ? `取り込める図形がありませんでした。${[...notes].join('')}` : '絵が入っていないSVGです。別のファイルを選んでください。');
    // 描かれた範囲が枠よりずっと小さいときは、絵のある範囲に切り詰める
    const b = bounds(shapes.flatMap((s) => s.rings));
    const crop: Box = [Math.max(frame[0], b[0]), Math.max(frame[1], b[1]), Math.min(frame[2], b[2]), Math.min(frame[3], b[3])];
    if (crop[2] <= crop[0] || crop[3] <= crop[1]) throw new ImportError('絵が枠の外にあります。描画ソフトで絵を用紙の中に置いてから書き出してください。');
    return { shapes, frame: crop, notes: [...notes] };
  } finally {
    host.remove();
  }
};

const traceText = async (root: SVGSVGElement, el: SVGGraphicsElement, frame: Box): Promise<Ring[]> => {
  const b = el.getBBox();
  if (!(b.width > 0 && b.height > 0)) return [];
  const m = mul(toMat(root.getScreenCTM()!.inverse()), toMat(el.getScreenCTM()));
  const pad = b.height * 0.25;
  const q = bounds([applyMat(m, [b.x - pad, b.y - pad, b.x + b.width + pad, b.y - pad, b.x + b.width + pad, b.y + b.height + pad, b.x - pad, b.y + b.height + pad])]);
  const x0 = Math.max(q[0], frame[0]), y0 = Math.max(q[1], frame[1]), w = Math.min(q[2], frame[2]) - x0, h = Math.min(q[3], frame[3]) - y0;
  if (!(w > 0 && h > 0)) return [];
  el.setAttribute('data-trace', '');
  const copy = root.cloneNode(true) as SVGSVGElement;
  el.removeAttribute('data-trace');
  const style = document.createElementNS(NS, 'style');
  style.textContent = '*{visibility:hidden!important;opacity:1!important}[data-trace],[data-trace] *{visibility:visible!important;fill:#000!important;fill-opacity:1!important}';
  copy.append(style);
  return rasterTrace(copy, x0, y0, w, h);
};

const rasterTrace = async (svg: SVGSVGElement, x0: number, y0: number, w: number, h: number): Promise<Ring[]> => {
  const k = Math.min(2400 / w, 2400 / h), W = Math.max(1, Math.round(w * k)), H = Math.max(1, Math.round(h * k));
  svg.setAttribute('viewBox', `${x0} ${y0} ${w} ${h}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.removeAttribute('style');
  svg.setAttribute('width', String(W));
  svg.setAttribute('height', String(H));
  svg.setAttribute('xmlns', NS);
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = Object.assign(document.createElement('canvas'), { width: W, height: H }).getContext('2d', { willReadFrequently: true })!;
    c.drawImage(img, 0, 0, W, H);
    return traceAlpha(c.getImageData(0, 0, W, H)).map((r) => r.map((v, i) => (i % 2 ? y0 + (v * h) / H : x0 + (v * w) / W)));
  } finally { URL.revokeObjectURL(url); }
};

export const FONTS: { id: string; name: string; css: string }[] = [
  { id: 'gothic', name: 'ゴシック', css: '"Hiragino Sans","BIZ UDPGothic","Yu Gothic","Noto Sans CJK JP","Noto Sans JP",sans-serif' },
  { id: 'round', name: '丸ゴシック', css: '"Hiragino Maru Gothic ProN","Zen Maru Gothic","Kosugi Maru","BIZ UDPGothic",sans-serif' },
  { id: 'mincho', name: '明朝', css: '"Hiragino Mincho ProN","BIZ UDPMincho","Yu Mincho","Noto Serif CJK JP",serif' },
];

/** 入力した文字を、中心が原点の図形にする。打ち直しても大きさが変わらないよう、書体の枠の高さを基準にする */
export const textShape = async (text: string, font: string, bold: boolean): Promise<Ring[]> => {
  const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  const css = `${bold ? 700 : 400} 200px ${FONTS.find((f) => f.id === font)?.css ?? 'sans-serif'}`;
  const lines = text.split('\n').slice(0, 4);
  c.font = css;
  const w = Math.max(...lines.map((l) => c.measureText(l).width));
  const k = Math.min(1, 4000 / (w + 80));
  c.canvas.width = Math.ceil((w + 80) * k);
  c.canvas.height = Math.ceil((lines.length * 240 + 80) * k);
  c.scale(k, k);
  c.font = css;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  lines.forEach((l, i) => c.fillText(l, w / 2 + 40, 160 + i * 240));
  const rings = traceAlpha(c.getImageData(0, 0, c.canvas.width, c.canvas.height));
  if (!rings.length) return [];
  const b = bounds(rings), s = 1 / (180 * k);
  return rings.map((r) => r.map((v, i) => (v - (i % 2 ? (b[1] + b[3]) / 2 : (b[0] + b[2]) / 2)) * s));
};
