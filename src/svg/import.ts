import { toHex, type RGB } from '../core/color.ts';
import { applyMat, bounds, cropRing, dash, ellipseRing, IDENT, invert, mul, roundRect, strokeRings, type Box, type Cap, type Join, type Mat } from '../core/geom.ts';
import { flattenPath, matScale, type SubPath } from '../core/path.ts';
import type { Doubt, FillRule, Ring } from '../core/types.ts';
import { canMix, flatten } from './blend.ts';
import { averageInk, compareArt, countSeen, drawSvg, NS } from './raster.ts';
import { traceAlpha } from './trace.ts';

export interface RawShape { rings: Ring[]; rule: FillRule; hex: string; clips?: { rings: Ring[]; rule: FillRule }[]; /** 透ける色を重ねて作った図形 */ mixed?: boolean }
/** told は、再現できずに置き換えたり省いたりしたこと。picture は、取り込む前の絵の画像 */
export interface Imported { shapes: RawShape[]; frame: Box; notes: string[]; doubt?: Doubt; told?: string[]; picture?: string }

export class ImportError extends Error {}

const DROP = 'script,foreignObject,iframe,audio,video,canvas,object,embed,animate,animateMotion,animateTransform,set,handler,listener';
const SKIP = new Set(['defs', 'clippath', 'mask', 'pattern', 'marker', 'symbol', 'title', 'desc', 'metadata', 'style', 'lineargradient', 'radialgradient', 'filter', 'view']);
const MAX_SHAPES = 6000;

const hrefOf = (e: Element) => e.getAttribute('href') ?? e.getAttributeNS('http://www.w3.org/1999/xlink', 'href');

/** CSSの中で \72 のように番号で書かれた英字を、ふつうの字に戻す。外部への参照を見落とさないため */
const plainCss = (t: string) => t.replace(/\\([0-9a-f]{1,6})\s?/gi, (m, h: string) => { const c = parseInt(h, 16); return (c > 64 && c < 91) || (c > 96 && c < 123) ? String.fromCharCode(c) : m; }).replace(/\\([g-z])/gi, '$1');
const FAR = '別のファイルにある色や模様は読めないため、省きました。';

/** プログラムや外部への参照を取り除く。絵が欠けるものは lose で知らせる */
const sanitize = (root: Element, lose: (why: string) => void) => {
  // 描画ソフトが自分用に残した控え（requiredExtensions 付き）は、もともと表示されない
  if ([...root.querySelectorAll('foreignObject')].some((e) => !e.getAttribute('requiredExtensions') && e.textContent?.trim())) {
    lose('ウェブページ用の形で書かれた文字は読めないため、省きました。描画ソフトで文字を「アウトライン化」してから書き出すと取り込めます。');
  }
  if ([...root.querySelectorAll('use')].some((e) => !(hrefOf(e) ?? '#').trim().startsWith('#'))) lose('別のファイルにある部品は読めないため、省きました。');
  root.querySelectorAll(DROP).forEach((e) => e.remove());
  // 描画ソフトの控えや、ウェブページ用の部品は、もともとSVGの絵としては表示されない
  root.querySelectorAll('*').forEach((e) => { if (e.namespaceURI !== NS) e.remove(); });
  for (const e of [root, ...root.querySelectorAll('*')]) {
    for (const a of [...e.attributes]) {
      const n = a.localName.toLowerCase();
      if (n.startsWith('on')) e.removeAttributeNode(a);
      else if (n === 'href' && !a.value.trim().startsWith('#') && !(e.localName === 'image')) {
        if (/gradient|pattern/i.test(e.localName)) lose(FAR);
        e.removeAttributeNode(a);
      } else if (/url\([\s'"]*(?![\s'"#])|image-set\(/i.test(plainCss(a.value))) { lose(FAR); e.removeAttributeNode(a); }
    }
    if (e.localName === 'style') {
      e.textContent = plainCss(e.textContent ?? '').replace(/@import[^;]*;?/gi, '')
        .replace(/@font-face[^}]*\}|(?:url|image-set)\([\s'"]*(?![\s'"#]|data:(?:font|application)\/)[^)]*\)/gi, (m) => {
          // 書体が別の場所にあるときは、文字の取り込みで、このパソコンの書体を使ったことを知らせる
          if (/^@font-face/i.test(m)) return m.replace(/(?:url|image-set)\([\s'"]*(?![\s'"#]|data:(?:font|application)\/)[^)]*\)/gi, 'local("")');
          lose(FAR);
          return 'none';
        }).replace(/:root\b/g, 'svg[data-root]');
    }
  }
  root.setAttribute('data-root', '');
};

const ref = (root: Element, v: string | null) => {
  const m = /#([^'")]+)/.exec(v ?? '');
  return m ? root.querySelector(`[id="${CSS.escape(m[1])}"]`) ?? null : null;
};

/** use を、参照先の中身に置き換える */
const expandUses = (root: Element) => {
  let total = root.querySelectorAll('*').length;
  for (let depth = 0; depth < 8; depth++) {
    const uses = [...root.querySelectorAll('use')];
    if (!uses.length) return;
    for (const u of uses) {
      const src = ref(root, hrefOf(u));
      if (!src || src.contains(u)) { u.remove(); continue; }
      total += src.querySelectorAll('*').length + 2;
      if (total > 60000) throw new ImportError('同じ部品をくり返し使う回数が多すぎて、読めないSVGです。描画ソフトで絵を単純にしてから書き出してください。');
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
      if (src.localName === 'svg') for (const n of ['width', 'height']) if (u.hasAttribute(n)) body.setAttribute(n, u.getAttribute(n)!);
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

/** 見た目に関わる指定。別の場所へ写した図形が、写した先の指定を受け継がないように書き込んでおく */
const LOOK = ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset', 'fill-opacity', 'stroke-opacity',
  'fill-rule', 'clip-rule', 'color', 'visibility', 'paint-order', 'font-family', 'font-size', 'font-weight', 'font-style', 'letter-spacing', 'text-anchor'];
const OWN = ['opacity', 'mix-blend-mode', 'vector-effect', 'overflow'];
/** from の中身を、見た目ごと写したグループを作る。swap は、値の読み替え（矢印の色を線に合わせる指定など） */
const copyLook = (from: Element, swap: (v: string) => string = (v) => v): SVGGElement => {
  const g = document.createElementNS(NS, 'g');
  const put = (a: Element, b: Element, list: string[]) => {
    const cs = getComputedStyle(a), st = (b as SVGElement).style;
    for (const k of list) { const v = cs.getPropertyValue(k); if (v) st.setProperty(k, swap(v)); }
  };
  put(from, g, [...LOOK, 'opacity', 'mix-blend-mode']);
  for (const c of from.children) {
    const d = c.cloneNode(true) as Element, a = [c, ...c.querySelectorAll('*')], b = [d, ...d.querySelectorAll('*')];
    a.forEach((e, i) => put(e, b[i], [...LOOK, ...OWN]));
    g.append(d);
  }
  return g;
};

/** viewBox を、幅 w 高さ h の枠に収める変換 */
const fitBox = (vb: SVGRect | DOMRect | null, w: number, h: number, how: string): Mat => {
  if (!vb || !(vb.width > 0 && vb.height > 0)) return IDENT;
  let sx = w / vb.width, sy = h / vb.height;
  const none = /none/.test(how);
  if (!none) sx = sy = /slice/.test(how) ? Math.max(sx, sy) : Math.min(sx, sy);
  const at = (k: string, rest: number) => (none || new RegExp(`${k}Min`).test(how) ? 0 : new RegExp(`${k}Max`).test(how) ? rest : rest / 2);
  return [sx, 0, 0, sy, at('x', w - vb.width * sx) - vb.x * sx, at('Y', h - vb.height * sy) - vb.y * sy];
};
const box = (x: number, y: number, w: number, h: number): Ring => [x, y, x + w, y, x + w, y + h, x, y + h];
const say = (m: Mat) => `matrix(${m.join(' ')})`;

const toMat = (m: DOMMatrix | SVGMatrix | null): Mat => (m ? [m.a, m.b, m.c, m.d, m.e, m.f] : IDENT);

/** 最初にある DOCTYPE の宣言だけを、make の結果に置き換える */
const swapDoctype = (t: string, make: (d: string) => string): string => {
  const from = t.search(/<!DOCTYPE/i);
  if (from < 0) return t;
  let to = t.indexOf('>', from);
  const open = t.indexOf('[', from);
  if (open >= 0 && open < to) { const shut = t.indexOf(']', open); to = shut < 0 ? -1 : t.indexOf('>', shut); }
  if (to < 0) return t;
  const d = t.slice(from, to + 1);
  return t.slice(0, from) + (d.length < 20000 ? make(d) : '') + t.slice(to + 1);
};

export const importSvg = async (text: string): Promise<Imported> => {
  const parsed = new DOMParser().parseFromString(swapDoctype(text, (d) => {
    // Illustratorの書き出しに含まれる名前空間の短縮表記だけは生かす
    return /<!ENTITY\s+\w+\s+"https?:\/\/[^"<&]*"/.test(d) && !/SYSTEM|&/.test(d.replace(/^<!DOCTYPE[^[]*/, '')) ? d.replace(/PUBLIC\s+"[^"]*"\s+"[^"]*"|SYSTEM\s+"[^"]*"/, '') : '';
  }), 'image/svg+xml');
  if (parsed.querySelector('parsererror') || parsed.documentElement.localName !== 'svg') {
    throw new ImportError('SVGとして読めないファイルです。画像ファイルの名前だけをsvgに変えたものは使えません。別のSVGを選んでください。');
  }
  const root = document.importNode(parsed.documentElement, true) as unknown as SVGSVGElement;
  const notes = new Set<string>(), told = new Set<string>();
  const lose = (why: string) => { notes.add(why); told.add(why); };
  sanitize(root, lose);
  if (/<\?xml-stylesheet/i.test(text)) lose('色や形の指定が別のファイルにあるため、読めませんでした。描画ソフトで1つのファイルにまとめて書き出してください。');
  const original = root.cloneNode(true) as SVGSVGElement;
  expandUses(root);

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
    let shapes: RawShape[] = [];
    const paper = getComputedStyle(root).backgroundColor;

    const local = (e: Element, t: number): SubPath[] => {
      const cs = getComputedStyle(e);
      // 大きさや位置は、属性のほかにスタイルでも指定できる
      const n = (k: string) => { const v = /^(-?[\d.e+-]+)px$/.exec(cs.getPropertyValue(k)); return v ? +v[1] : (e as unknown as Record<string, SVGAnimatedLength>)[k].baseVal.value; };
      switch (e.localName) {
        case 'path': {
          const css = /^path\(["']([^"']+)["']\)$/.exec(cs.getPropertyValue('d'));
          return flattenPath(css?.[1] ?? e.getAttribute('d') ?? '', t);
        }
        case 'rect': {
          const w = n('width'), h = n('height');
          if (!(w > 0 && h > 0)) return [];
          const [ax, ay] = ['rx', 'ry'].map((q) => e.hasAttribute(q) || /px$/.test(cs.getPropertyValue(q))), rx = ax ? n('rx') : ay ? n('ry') : 0, ry = ay ? n('ry') : rx;
          if (rx > 0 && ry > 0) {
            // 角の丸みが縦横でちがう場合は、縦を伸び縮みさせて合わせる
            const k = Math.min(ry, h / 2) / Math.min(rx, w / 2);
            const r = roundRect(0, 0, w / t * 0.05, (h / k) / t * 0.05, Math.min(rx, w / 2) / t * 0.05);
            // 点線の始まりがそろうよう、上の辺の左端から始める
            return [{ pts: [...r.slice(-2), ...r.slice(0, -2)].map((v, i) => (i % 2 ? n('y') + v * k * t * 20 : n('x') + v * t * 20)), closed: true }];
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

    /** 切り抜きの形 */
    type Clip = NonNullable<RawShape['clips']>[number];
    const bbox = (e: Element): Box => { const b = (e as SVGGraphicsElement).getBBox(); return [b.x, b.y, b.width, b.height]; };
    /** 要素に付いた変形。スタイルで書かれたものも読む */
    const own = (e: Element): Mat => {
      const cs = getComputedStyle(e), v = /^matrix\(([^)]+)\)$/.exec(cs.transform);
      if (!v) return toMat((e as SVGGraphicsElement).transform?.baseVal.consolidate()?.matrix ?? null);
      const [x, y] = cs.transformOrigin.split(' ').map((q) => parseFloat(q) || 0);
      return mul(mul([1, 0, 0, 1, x, y], v[1].split(',').map(Number) as Mat), [1, 0, 0, 1, -x, -y]);
    };
    /** 図形として読めない切り抜き（マスクや、文字の形での切り抜き）は、いちど画像に描いて輪郭をなぞる */
    const cutout = async (c: Element, kind: 'mask' | 'clip-path', user: Mat, target: Element): Promise<Clip> => {
      const b = bbox(target), back = invert(user);
      if (!back) return { rings: [], rule: 'evenodd' };
      let area = bounds([applyMat(back, box(frame![0], frame![1], fw, fh))]);
      const m = c.cloneNode(true) as SVGElement, id = `cut-${Math.random().toString(36).slice(2)}`;
      m.id = id;
      const fit = say([b[2], 0, 0, b[3], b[0], b[1]]);
      if (kind === 'mask') {
        const q = c as SVGMaskElement, len = (k: 'x' | 'y' | 'width' | 'height') => q[k].baseVal, rel = q.maskUnits.baseVal !== 1;
        const part = (k: 'x' | 'y' | 'width' | 'height') => (len(k).unitType === 2 ? len(k).valueInSpecifiedUnits / 100 : len(k).value);
        const [x, y, w, h] = rel ? [b[0] + part('x') * b[2], b[1] + part('y') * b[3], part('width') * b[2], part('height') * b[3]] : [len('x').value, len('y').value, len('width').value, len('height').value];
        area = [Math.max(area[0], x), Math.max(area[1], y), Math.min(area[2], x + w), Math.min(area[3], y + h)];
        m.setAttribute('maskUnits', 'userSpaceOnUse');
        for (const [k, v] of [['x', x], ['y', y], ['width', w], ['height', h]] as const) m.setAttribute(k, String(v));
        if (q.maskContentUnits.baseVal === 2) {
          const g = document.createElementNS(NS, 'g');
          g.setAttribute('transform', fit);
          g.append(...m.childNodes);
          m.append(g);
          m.setAttribute('maskContentUnits', 'userSpaceOnUse');
        }
      } else if (c.getAttribute('clipPathUnits') === 'objectBoundingBox') {
        m.setAttribute('clipPathUnits', 'userSpaceOnUse');
        for (const e of m.children) e.setAttribute('transform', `${fit} ${e.getAttribute('transform') ?? ''}`);
      }
      if (!(area[2] > area[0] && area[3] > area[1])) return { rings: [], rule: 'evenodd' };
      const all = applyMat(user, box(area[0], area[1], area[2] - area[0], area[3] - area[1])), q = bounds([all]);
      const r = document.createElementNS(NS, 'rect');
      for (const [k, v] of [['x', area[0]], ['y', area[1]], ['width', area[2] - area[0]], ['height', area[3] - area[1]]] as const) r.setAttribute(k, String(v));
      r.setAttribute('transform', say(user));
      r.setAttribute('data-trace', '');
      r.setAttribute('style', `${kind}:url(#${id})`);
      c.after(m);
      const copy = root.cloneNode(true) as SVGSVGElement;
      m.remove();
      copy.append(r);
      const cut = await trace(copy, frame!, [Math.max(q[0], frame![0]), Math.max(q[1], frame![1]), Math.min(q[2], frame![2]), Math.min(q[3], frame![3])], '');
      if (cut.soft) lose('ぼかしながらの切り抜き（マスク）は再現できないため、はっきりした境目に置き換えました。薄い部分は、消えることがあります。');
      return { rings: cut.rings, rule: 'evenodd' };
    };
    /** スタイルに circle(…) のように書かれた切り抜き。同じ大きさの四角形に同じ切り抜きをかけて描き、輪郭をなぞる */
    const outline = async (cs: CSSStyleDeclaration, user: Mat, target: Element): Promise<Clip> => {
      const b = bbox(target), r = document.createElementNS(NS, 'rect'), line = cs.stroke === 'none' ? 0 : width(cs);
      for (const [k, v] of [['x', b[0]], ['y', b[1]], ['width', b[2]], ['height', b[3]], ['stroke-width', line]] as const) r.setAttribute(k, String(v));
      r.setAttribute('stroke', line ? '#000' : 'none');
      r.setAttribute('transform', say(user));
      r.setAttribute('data-trace', '');
      r.style.clipPath = cs.clipPath;
      const copy = root.cloneNode(true) as SVGSVGElement;
      copy.append(r);
      return { rings: (await trace(copy, frame!, frame!, '')).rings, rule: 'evenodd' };
    };
    const cutting = new Set<Element>();
    const clipOf = async (c: Element, user: Mat, target: Element): Promise<Clip[]> => {
      // 切り抜きどうしが輪になって参照し合うときは、終わらないので切り抜かない
      if (cutting.has(c)) return [];
      cutting.add(c);
      try { return await clipIn(c, user, target); } finally { cutting.delete(c); }
    };
    const clipIn = async (c: Element, user: Mat, target: Element): Promise<Clip[]> => {
      const kids = [...c.querySelectorAll('*')];
      if (kids.some((e) => e.localName === 'text' || getComputedStyle(e).clipPath !== 'none')) return [await cutout(c, 'clip-path', user, target)];
      let m = user;
      if (c.getAttribute('clipPathUnits') === 'objectBoundingBox') { const b = bbox(target); m = mul(m, [b[2], 0, 0, b[3], b[0], b[1]]); }
      m = mul(m, own(c));
      const rings: Ring[] = [];
      let rule: FillRule = 'nonzero';
      const walk = (e: Element, mm: Mat) => {
        const cs = getComputedStyle(e);
        if (cs.display === 'none' || (e.localName !== 'g' && cs.visibility !== 'visible')) return;
        const k = mul(mm, own(e));
        if (e.localName === 'g') { for (const q of e.children) walk(q, k); return; }
        if (cs.clipRule === 'evenodd') rule = 'evenodd';
        rings.push(...local(e, tol / matScale(k)).map((s) => applyMat(k, s.pts)));
      };
      for (const e of c.children) walk(e, m);
      const outer = ref(root, getComputedStyle(c).clipPath);
      return [{ rings, rule }, ...(outer?.localName === 'clipPath' && outer !== c ? await clipOf(outer, user, target) : [])];
    };

    type Stop = { c: number[]; a: number; at: number };
    const alike = (p: Stop, q: Stop) => p.a === q.a && p.c.every((v, i) => Math.abs(v - q.c[i]) <= 6);
    const stopsOf = (p: Element): Stop[] => {
      let s: Element | null = p;
      for (let i = 0; s && i < 6 && !s.querySelector('stop'); i++) s = ref(root, hrefOf(s));
      let last = 0;
      return [...(s?.querySelectorAll('stop') ?? [])].map((q) => {
        const cs = getComputedStyle(q), k = rgba(cs.stopColor);
        last = Math.max(last, Math.min(1, (q as SVGStopElement).offset.baseVal));
        return { c: [k[0], k[1], k[2]], a: k[3] * parseFloat(cs.stopOpacity || '1'), at: last };
      });
    };
    /** 色がくっきり切り替わるだけのグラデーションを、色ごとの範囲に分ける。先に塗る順に返す。なめらかに変わるところがあれば null */
    const bands = (v: string, target: Element, m: Mat, rings: Ring[]): { hex: string; on: Clip }[] | null => {
      const chain: Element[] = [];
      for (let e = v.startsWith('url(') ? ref(root, v) : null; e?.localName.endsWith('Gradient') && chain.length < 6 && !chain.includes(e); e = ref(root, hrefOf(e))) chain.push(e);
      if (!chain.length || !rings.length) return null;
      const stops = stopsOf(chain[0]), cuts: { at: number; c: number[] }[] = [];
      if (stops.some((q) => q.a < 0.98)) return null;
      for (const [i, q] of stops.entries()) {
        const next = stops[i + 1];
        if (!next || alike(q, next)) continue;
        if (next.at - q.at > 0.002) return null;
        cuts.push({ at: q.at, c: q.c });
      }
      const own = (k: string) => chain.find((e) => e.hasAttribute(k)), linear = chain[0].localName === 'linearGradient';
      const spread = own('spreadMethod')?.getAttribute('spreadMethod');
      if (!cuts.length || chain.some((e) => e.localName !== chain[0].localName)) return null;
      const rel = own('gradientUnits')?.getAttribute('gradientUnits') !== 'userSpaceOnUse', b = bbox(target);
      const len = (k: string, none: number) => {
        const e = own(k) as unknown as Record<string, SVGAnimatedLength> | undefined, q = e?.[k].baseVal;
        const [n, pct] = q ? (q.unitType === 2 ? [q.valueInSpecifiedUnits / 100, true] : [q.value, false]) : [none, true];
        return rel || !pct ? n : n * (k === 'r' ? Math.hypot(fw, fh) / Math.SQRT2 : k.includes('x') ? fw : fh);
      };
      const turn = toMat((own('gradientTransform') as SVGGradientElement | undefined)?.gradientTransform.baseVal.consolidate()?.matrix ?? null);
      const g = mul(rel ? mul(m, [b[2], 0, 0, b[3], b[0], b[1]]) : m, turn), back = invert(g);
      if (!back) return null;
      const f = bounds(rings), far = applyMat(back, box(f[0] - 1, f[1] - 1, f[2] - f[0] + 2, f[3] - f[1] + 2));
      // 位置 from から at までの範囲。絵がある所は、start から end まで
      let area: (from: number, at: number) => Ring[], start = 0, end = 0;
      if (linear) {
        const x = len('x1', 0), y = len('y1', 0), dx = len('x2', 1) - x, dy = len('y2', 0) - y, d = dx * dx + dy * dy;
        if (!(d > 1e-12)) return null;
        // 向きに沿った位置 t と、それに直角な位置 u で考える
        const t: number[] = [], u: number[] = [];
        for (let i = 0; i < far.length; i += 2) { const p = far[i] - x, q = far[i + 1] - y; t.push((p * dx + q * dy) / d); u.push((q * dx - p * dy) / d); }
        const t0 = Math.min(...t), t1 = Math.max(...t), u0 = Math.min(...u), u1 = Math.max(...u), spot = (p: number, q: number) => [x + p * dx - q * dy, y + p * dy + q * dx];
        [start, end] = [t0, t1];
        area = (from, at) => { const p = Math.max(from, t0), q = Math.min(at, t1); return q > p ? [[...spot(p, u0), ...spot(q, u0), ...spot(q, u1), ...spot(p, u1)]] : []; };
      } else {
        const x = len('cx', 0.5), y = len('cy', 0.5), rad = len('r', 0.5);
        if (!(rad > 0) || own('fr') || (own('fx') && Math.abs(len('fx', 0.5) - x) > rad * 0.002) || (own('fy') && Math.abs(len('fy', 0.5) - y) > rad * 0.002)) return null;
        let edge = 0;
        for (let i = 0; i < far.length; i += 2) edge = Math.max(edge, Math.hypot(far[i] - x, far[i + 1] - y) / rad);
        end = edge;
        area = (from, at) => { const q = Math.min(at, edge * 1.01); return q > Math.max(from, 0) ? [q, from].filter((v) => v > 0).map((v) => ellipseRing(x, y, rad * v, rad * v, 240)) : []; };
      }
      const hex = (c: number[]) => toHex(c.map(Math.round) as RGB);
      // すき間ができないよう、少しだけ重ねて、手前の色を上に塗る
      let list = [...cuts, { at: Infinity, c: stops.at(-1)!.c }];
      if (spread === 'repeat' || spread === 'reflect') {
        const turns = [Math.floor(start), Math.ceil(end)], one = [...cuts, { at: 1, c: stops.at(-1)!.c }];
        if ((turns[1] - turns[0]) * one.length > 300) return null;
        list = [];
        for (let n = turns[0]; n < turns[1]; n++) {
          if (spread === 'reflect' && n % 2) for (let i = one.length - 1; i >= 0; i--) list.push({ at: n + 1 - (i ? one[i - 1].at : 0), c: one[i].c });
          else for (const q of one) list.push({ at: n + q.at, c: q.c });
        }
      }
      return list.map((q, i) => ({ hex: hex(q.c), on: { rings: area(i ? list[i - 1].at - 0.01 : -Infinity, q.at).map((r) => applyMat(g, r)), rule: 'evenodd' as FillRule } }))
        .filter((q) => q.on.rings.length).reverse();
    };
    /** 色かグラデーションで塗る */
    const cover = (rings: Ring[], rule: FillRule, v: string, a: number, target: Element, m: Mat, clips: Clip[], crops: Ring[]) => {
      const parts = a > 0.98 ? bands(v, target, m, rings) : null;
      if (parts) for (const q of parts) emit(rings, rule, { hex: q.hex, a: 1 }, [...clips, q.on], crops);
      else emit(rings, rule, paint(v, a), clips, crops);
    };

    const paint = (v: string, opacity: number): { hex: string; a: number } | null => {
      if (v === 'none' || opacity < 0.04) return null;
      let c: [number, number, number, number];
      if (v.startsWith('url(')) {
        const p = ref(root, v);
        if (p?.localName.endsWith('Gradient')) {
          const stops = stopsOf(p);
          if (!stops.length) return null;
          // となりの色との間隔が広い色ほど、多く混ぜる
          const share = stops.map((q, i) => ((stops[i + 1]?.at ?? 1) - q.at) * (stops[i + 1] ? 0.5 : 1) + (q.at - (stops[i - 1]?.at ?? 0)) * (i ? 0.5 : 1));
          const w = stops.reduce((q, k, i) => q + k.a * share[i], 0);
          if (stops.some((q) => !alike(q, stops[0]))) lose('グラデーションは、平均した1色に置き換えました。');
          if (!(w > 0)) return null;
          c = [0, 1, 2].map((i) => stops.reduce((q, k, j) => q + k.c[i] * k.a * share[j], 0) / w).concat(w) as typeof c;
        } else {
          // 参照先がないときは、続けて書かれた予備の色を使う
          const spare = v.replace(/^url\((?:"[^"]*"|'[^']*'|[^)]*)\)\s*/, '');
          if (!spare || spare === 'none') return null;
          c = rgba(spare);
        }
      } else c = rgba(v);
      const a = c[3] * opacity;
      return a < 0.04 ? null : { hex: toHex([c[0], c[1], c[2]].map(Math.round) as RGB), a: a > 0.98 ? 1 : a };
    };

    /** 線の太さ。％は、枠の対角線をもとにした大きさ */
    const width = (cs: CSSStyleDeclaration) => parseFloat(cs.strokeWidth) * (cs.strokeWidth.endsWith('%') ? Math.hypot(fw, fh) / Math.SQRT2 / 100 : 1);
    // 違いがこの数の画素を超えたら知らせる
    let mixed = false, steady = false, bar = 12, slack = 1;
    // 拡大しても太さの変わらない線は、書かれた大きさで表示したときの太さにする
    const [nw, nh] = ['width', 'height'].map((k) => { const v = /^\s*([\d.]+)(px)?\s*$/.exec(original.getAttribute(k) ?? ''); return v ? +v[1] : 0; });
    const unit = nw > 0 ? fw / nw : 1, stretch = nw > 0 && nh > 0 && /none/.test(original.getAttribute('preserveAspectRatio') ?? '') ? (nh / nw) / (fh / fw) : 1;
    /** from 番目より後の図形を1枚の透ける絵とみなし、それより下の絵に重ねる */
    const melt = (from: number, alpha: number, mode: string) => {
      if (alpha >= 0.98 && mode === 'normal' || shapes.length === from) return;
      if (!canMix(mode)) lose('特別な重ね方（描画モード）の色は再現できないため、ふつうに重ねた色に置き換えました。');
      const top = shapes.splice(from), out = alpha < 0.04 ? [] : flatten(top, shapes, alpha, mode);
      if (!out) lose('透ける色の重なりが多すぎるため、白い紙に重ねたときの色に置き換えました。');
      else if (alpha < 0.98) notes.add('透ける色は、下の絵と混ざって見える色に置き換えました。');
      for (const s of out ?? flatten(top, [], alpha, 'normal')!) shapes.push(s);
      mixed = true;
    };

    /** 図形を1つ加える。crops は、はみ出しを切り落とす四角い枠 */
    const emit = (rings: Ring[], rule: FillRule, p: { hex: string; a: number } | null, clips: Clip[], crops: Ring[]) => {
      if (!p) return;
      for (const by of crops) rings = rings.map((r) => cropRing(r, by)).filter((r) => r.length);
      if (!rings.length) return;
      const at = shapes.length;
      shapes.push({ rings, rule, hex: p.hex, ...(clips.length ? { clips } : {}) });
      melt(at, p.a, 'normal');
    };

    /** 模様で塗る。1枚分を読み取り、ずらしながら並べる。細かすぎるときは、平均した1色にする */
    const laying = new Set<Element>();
    const tile = async (pat: Element, target: Element, m: Mat, on: Clip, a: number, clips: Clip[], crops: Ring[]): Promise<void> => {
      const chain: Element[] = [];
      for (let e: Element | null = pat; e && chain.length < 6 && !chain.includes(e); e = ref(root, hrefOf(e))) chain.push(e);
      const attr = (k: string) => chain.find((e) => e.hasAttribute(k)), body = chain.find((e) => e.children.length) as SVGPatternElement | undefined;
      // 模様の中で同じ模様を使っているときは、くり返しが終わらないので塗らない
      if (!body || laying.has(body)) return;
      const b = bbox(target), rel = attr('patternUnits')?.getAttribute('patternUnits') !== 'userSpaceOnUse';
      const len = (k: 'x' | 'y' | 'width' | 'height') => {
        const e = attr(k) as SVGPatternElement | undefined;
        if (!e) return 0;
        const v = e[k].baseVal, i = k === 'x' || k === 'width' ? 0 : 1;
        return rel ? (v.unitType === 2 ? v.valueInSpecifiedUnits / 100 : v.value) * b[2 + i] : v.unitType === 2 ? (v.valueInSpecifiedUnits / 100) * (i ? fh : fw) : v.value;
      };
      const w = len('width'), h = len('height'), x = len('x') + (rel ? b[0] : 0), y = len('y') + (rel ? b[1] : 0);
      if (!(w > 0 && h > 0)) return;
      const p = mul(m, toMat((attr('patternTransform') as SVGPatternElement | undefined)?.patternTransform.baseVal.consolidate()?.matrix ?? null)), back = invert(p);
      if (!back) return;
      const f = bounds(on.rings), q: Box = [Math.max(f[0], frame![0]), Math.max(f[1], frame![1]), Math.min(f[2], frame![2]), Math.min(f[3], frame![3])];
      if (!(q[2] > q[0] && q[3] > q[1])) return;
      const r = bounds([applyMat(back, box(q[0], q[1], q[2] - q[0], q[3] - q[1]))]);
      const i0 = Math.floor((r[0] - x) / w + 1e-6), i1 = Math.ceil((r[2] - x) / w - 1e-6), j0 = Math.floor((r[1] - y) / h + 1e-6), j1 = Math.ceil((r[3] - y) / h - 1e-6), n = (i1 - i0) * (j1 - j0);
      const vb = attr('viewBox') as SVGPatternElement | undefined;
      const inner = vb ? fitBox(vb.viewBox.baseVal, w, h, attr('preserveAspectRatio')?.getAttribute('preserveAspectRatio') ?? '')
        : attr('patternContentUnits')?.getAttribute('patternContentUnits') === 'objectBoundingBox' ? [b[2], 0, 0, b[3], 0, 0] as Mat : IDENT;
      const g = copyLook(body), keep = shapes;
      g.setAttribute('transform', say(mul(mul(p, [1, 0, 0, 1, x, y]), inner)));
      shapes = [];
      root.append(g);
      laying.add(body);
      const cell = applyMat(p, box(x, y, w, h));
      try { await visit(g, [], [cell]); } finally { g.remove(); laying.delete(body); }
      const one = shapes;
      shapes = keep;
      if (one.reduce((s, k) => s + k.rings.reduce((t, c) => t + c.length, 0), 0) * n > 600000 || n > 20000) {
        lose('細かすぎる模様は再現できないため、平均した1色に置き換えました。');
        const mean = averageInk(one, bounds([cell]));
        if (mean.a > 0.04) emit(on.rings, on.rule, { hex: toHex(mean.c.map(Math.round) as RGB), a: mean.a * a }, clips, crops);
        return;
      }
      const at = shapes.length, lay = (rings: Ring[]) => {
        const out: Ring[] = [];
        for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) {
          const dx = p[0] * i * w + p[2] * j * h, dy = p[1] * i * w + p[3] * j * h;
          for (const c of rings) out.push(c.map((v, k) => v + (k % 2 ? dy : dx)));
        }
        return out;
      };
      const cs = [on, ...clips];
      for (const k of one) emit(lay(k.rings), k.rule, { hex: k.hex, a: 1 }, [...(k.clips ?? []).map((c) => ({ rings: lay(c.rings.map((t) => cropRing(t, cell)).filter((t) => t.length)), rule: c.rule })), ...cs], crops);
      melt(at, a, 'normal');
    };

    let heads = 0;
    /** 線の端や折れ目に付ける矢印など */
    const markers = async (e: Element, cs: CSSStyleDeclaration, m: Mat, subs: SubPath[], clips: Clip[], crops: Ring[]) => {
      const defs = (['marker-start', 'marker-mid', 'marker-end'] as const).map((k) => { const v = cs.getPropertyValue(k), q = v && v !== 'none' ? ref(root, v) : null; return q?.localName === 'marker' ? q as SVGMarkerElement : null; });
      if (!defs.some(Boolean)) return;
      // 頂点ごとに、入ってくる向きと出ていく向きを調べる
      const spots: { x: number; y: number; to: [number, number] | null; from: [number, number] | null }[] = [];
      for (const s of subs) {
        const p = s.pts, n = p.length / 2, at = s.at ?? [...Array(n).keys()];
        const look = (i: number, d: number): [number, number] | null => {
          for (let k = 1, j = i; k < n; k++) {
            j += d;
            if (s.closed) j = (j + n) % n; else if (j < 0 || j >= n) return null;
            const dx = (p[2 * j] - p[2 * i]) * d, dy = (p[2 * j + 1] - p[2 * i + 1]) * d;
            if (Math.hypot(dx, dy) > 1e-9) return [dx, dy];
          }
          return null;
        };
        const list = s.closed && (p[2 * at.at(-1)!] !== p[0] || p[2 * at.at(-1)! + 1] !== p[1]) ? [...at, 0] : at;
        for (const i of list) spots.push({ x: p[2 * i], y: p[2 * i + 1], from: look(i, -1), to: look(i, 1) });
      }
      const sw = width(cs);
      for (const [i, q] of spots.entries()) {
        const kind = i === 0 ? 0 : i === spots.length - 1 ? 2 : 1;
        for (const k of i === 0 && spots.length === 1 ? [0, 2] : [kind]) {
          const d = defs[k];
          if (!d) continue;
          if (heads++ > 3000) { lose('矢印や点の飾りが多すぎるため、一部を省きました。'); return; }
          const [u, v] = [q.from ?? q.to, q.to ?? q.from], unit = (t: [number, number] | null) => (t ? [t[0] / Math.hypot(...t), t[1] / Math.hypot(...t)] : [1, 0]), a = unit(u), b = unit(v);
          const how = d.getAttribute('orient') ?? '0';
          let turn = /auto/.test(how) ? Math.atan2(a[1] + b[1], a[0] + b[0]) : d.orientAngle.baseVal.value * Math.PI / 180;
          if (/reverse/.test(how) && k === 0) turn += Math.PI;
          const w = d.markerWidth.baseVal.value, h = d.markerHeight.baseVal.value, z = d.getAttribute('markerUnits') === 'userSpaceOnUse' ? 1 : sw;
          if (!(w > 0 && h > 0 && z > 0)) continue;
          const vb = d.hasAttribute('viewBox') ? d.viewBox.baseVal : null, fit = fitBox(vb, w, h, d.getAttribute('preserveAspectRatio') ?? '');
          const spot = (name: 'refX' | 'refY') => { const t = d.getAttribute(name) ?? '', o = name === 'refX' ? 0 : 1, size = vb ? (o ? vb.height : vb.width) : o ? h : w, from = vb ? (o ? vb.y : vb.x) : 0; return /center/.test(t) ? from + size / 2 : /right|bottom/.test(t) ? from + size : /left|top/.test(t) ? from : d[name].baseVal.value; };
          const r = applyMat(fit, [spot('refX'), spot('refY')]), c = Math.cos(turn) * z, s = Math.sin(turn) * z;
          const put = mul(mul(m, [c, s, -s, c, q.x, q.y]), [1, 0, 0, 1, -r[0], -r[1]]);
          const g = copyLook(d, (t) => (t === 'context-stroke' ? cs.stroke : t === 'context-fill' ? cs.fill : t));
          g.setAttribute('transform', say(mul(put, fit)));
          root.append(g);
          try { await visit(g, clips, getComputedStyle(d).overflow === 'visible' ? crops : [...crops, applyMat(put, box(0, 0, w, h))]); } finally { g.remove(); }
        }
      }
    };

    const embedded = [...root.querySelectorAll('style')].some((e) => /@font-face[^}]*url\(\s*['"]?data:/i.test(e.textContent ?? ''));
    /** 文字を取り込む。色やふちの指定が同じ部分ごとに、塗りとふちを別々になぞる */
    const letters = async (el: SVGGraphicsElement, clips: Clip[], crops: Ring[]) => {
      const runs: { els: Element[]; cs: CSSStyleDeclaration; key: string }[] = [];
      for (const e of [el, ...el.querySelectorAll('tspan,textPath,a')]) {
        if (![...e.childNodes].some((n) => n.nodeType === 3 && n.nodeValue!.trim())) continue;
        const cs = getComputedStyle(e);
        if (cs.display === 'none' || cs.visibility !== 'visible') continue;
        const key = [cs.fill, cs.fillOpacity, cs.stroke, cs.strokeOpacity, cs.strokeWidth, cs.getPropertyValue('paint-order')].join('|'), last = runs.at(-1);
        if (last?.key === key) last.els.push(e); else runs.push({ els: [e], cs, key });
      }
      if (!runs.length) return;
      if (/\p{Emoji_Presentation}/u.test(el.textContent ?? '')) lose('絵文字は、形だけを1色で取り込みました。');
      if (!embedded) notes.add('文字は、このパソコンにある書体で図形にしました。元と書体がちがうときは、描画ソフトで「アウトライン化」してから書き出してください。');
      const b = el.getBBox(), m = mul(toMat(base), toMat(el.getScreenCTM()));
      for (const { els, cs } of runs) {
        // 模様で塗った文字は、色のかわりに模様を持つ
        const ink = (v: string, a: number): { pat: Element; a: number } | { v: string; a: number } | null => { const p = v.startsWith('url(') ? ref(root, v) : null; return p?.localName === 'pattern' ? { pat: p, a } : v === 'none' || a < 0.04 ? null : { v, a }; };
        const sw = width(cs), line = sw > 0 ? ink(cs.stroke, parseFloat(cs.strokeOpacity || '1')) : null;
        const fill = ink(cs.fill, parseFloat(cs.fillOpacity || '1')), pad = b.height * 0.25 + (line ? sw * 2 : 0);
        const put = async (rings: Ring[], rule: FillRule, p: ReturnType<typeof ink>) => { if (p && rings.length) await ('pat' in p ? tile(p.pat, el, m, { rings, rule }, p.a, clips, crops) : cover(rings, rule, p.v, p.a, el, m, clips, crops)); };
        const q = bounds([applyMat(m, box(b.x - pad, b.y - pad, b.width + 2 * pad, b.height + 2 * pad))]);
        let range: Box = [Math.max(q[0], frame![0]), Math.max(q[1], frame![1]), Math.min(q[2], frame![2]), Math.min(q[3], frame![3])];
        if (!(range[2] > range[0] && range[3] > range[1])) continue;
        const draw = (style: string) => {
          els.forEach((e) => e.setAttribute('data-trace', ''));
          const copy = root.cloneNode(true) as SVGSVGElement;
          els.forEach((e) => e.removeAttribute('data-trace'));
          return trace(copy, frame!, range, style).then((t) => t.rings, () => null);
        };
        const plain = 'fill:#000!important;fill-opacity:1!important;stroke:none!important';
        if (embedded) {
          // 書体がSVGに入っているときは、描いてみるまで文字の幅がわからない。広く描いて場所を確かめる
          range = frame!;
          const c = bounds(await draw(plain) ?? []), z = (c[3] - c[1]) * 0.1 + pad;
          if (c[2] > c[0]) range = [Math.max(c[0] - z, frame![0]), Math.max(c[1] - z, frame![1]), Math.min(c[2] + z, frame![2]), Math.min(c[3] + z, frame![3])];
        }
        const body = await draw(plain);
        // 書体の輪郭には、部品の重なりなどの余計な角が隠れていて、とがった角のふちを付けるとトゲになる。
        // 丸い角のふちをなぞり、角のとがりは、1つの形になった文字の輪郭から作って足す
        const rim = line && await draw('fill:none!important;stroke:#000!important;stroke-opacity:1!important' + (cs.strokeDasharray === 'none' ? ';stroke-linejoin:round!important' : ''));
        const back = invert(m), tips = back && rim && body && cs.strokeLinejoin !== 'round' && cs.strokeDasharray === 'none'
          ? body.flatMap((r) => strokeRings(applyMat(back, r), true, sw + Math.max(range[2] - range[0], range[3] - range[1]) / 2400 / matScale(m), 'butt', cs.strokeLinejoin as Join, parseFloat(cs.strokeMiterlimit) || 4, tol / matScale(m)).map((q) => applyMat(m, q))) : [];
        if (!body || (line && !rim)) lose('一部の文字を取り込めませんでした。描画ソフトで「アウトライン化」してから書き出すと確実です。');
        // 文字の輪郭は、描く大きさによって1画素ほど動く。ふちを付けると目立つので、比べるときの幅を広げる
        if (rim) { slack = 2; bar = Math.max(bar, 100); }
        // とがった角のふちは、角の先の形がわずかに変わることがある
        if (tips.length) bar = 250;
        const passes = [async () => { if (body) await put(body, 'evenodd', fill); }, async () => { if (rim) await put(rim, 'evenodd', line); await put(tips, 'nonzero', line); }];
        for (const run of /^stroke/.test(cs.getPropertyValue('paint-order')) ? passes.reverse() : passes) await run();
      }
    };

    const visit = async (e: Element, clips: Clip[], crops: Ring[]): Promise<void> => {
      if (shapes.length > MAX_SHAPES) throw new ImportError(`図形が多すぎます（${MAX_SHAPES}個まで）。描画ソフトで絵を単純にしてから書き出してください。`);
      const name = e.localName.toLowerCase();
      if (e.namespaceURI !== NS || SKIP.has(name)) return;
      const cs = getComputedStyle(e);
      if (cs.display === 'none') return;
      const m = mul(toMat(base), toMat((e as SVGGraphicsElement).getScreenCTM?.() ?? null)), start = shapes.length;
      if (cs.clipPath && cs.clipPath !== 'none') {
        const c = ref(root, cs.clipPath);
        if (c?.localName === 'clipPath') clips = [...clips, ...await clipOf(c, m, e)];
        else if (/^(circle|ellipse|inset|polygon|path|rect|xywh)\(/.test(cs.clipPath)) clips = [...clips, await outline(cs, m, e)];
        else if (!cs.clipPath.startsWith('url(')) lose('スタイルで書かれた切り抜きは再現できないため、切り抜かずに取り込みました。');
      }
      const veil = cs.getPropertyValue('mask-image') || cs.mask, k0 = veil && veil !== 'none' ? ref(root, veil) : null;
      if (k0?.localName === 'mask') clips = [...clips, await cutout(k0, 'mask', m, e)];
      if (cs.filter && cs.filter !== 'none') lose('影やぼかしなどの効果は再現できないため、省きました。');
      if (name === 'image') lose('SVGに埋め込まれた写真は使えないため、省きました。');
      else if (name === 'text') { if (e.textContent?.trim()) await letters(e as SVGGraphicsElement, clips, crops); }
      else if (name === 'switch') {
        const c = [...e.children].find((q) => {
          const need = q.getAttribute('requiredExtensions'), say = q.getAttribute('systemLanguage');
          return !need && (say === null || say.split(',').some((v) => navigator.languages.some((l) => l.toLowerCase().startsWith(v.trim().toLowerCase().split('-')[0]))));
        });
        if (c) await visit(c, clips, crops);
      } else if (['svg', 'g', 'a'].includes(name)) {
        if (name === 'svg' && e !== root && cs.overflow !== 'visible') {
          const q = e as SVGSVGElement, up = mul(toMat(base), toMat((e.parentElement as unknown as SVGGraphicsElement).getScreenCTM()));
          const frameOf = applyMat(up, box(q.x.baseVal.value, q.y.baseVal.value, q.width.baseVal.value, q.height.baseVal.value));
          crops = [...crops, frameOf];
        }
        for (const c of [...e.children]) await visit(c, clips, crops);
      } else if (cs.visibility === 'visible') await shape(e, cs, m, clips, crops);
      melt(start, parseFloat(cs.opacity || '1'), cs.mixBlendMode || 'normal');
    };

    const shape = async (e: Element, cs: CSSStyleDeclaration, m: Mat, clips: Clip[], crops: Ring[]) => {
      const k = matScale(m);
      if (!(k > 1e-9)) return;
      const subs = local(e, tol / k);
      if (!subs.length) return;
      const put = async (rings: Ring[], rule: FillRule, v: string, a: number) => {
        if (!rings.length || v === 'none' || a < 0.04) return;
        const p = v.startsWith('url(') ? ref(root, v) : null;
        if (p?.localName === 'pattern') return tile(p, e, m, { rings, rule }, a, clips, crops);
        cover(rings, rule, v, a, e, m, clips, crops);
      };
      const fill = () => put(subs.filter((s) => s.pts.length >= 6).map((s) => applyMat(m, s.pts)), cs.fillRule === 'evenodd' ? 'evenodd' : 'nonzero', cs.fill, parseFloat(cs.fillOpacity || '1'));
      const stroke = async () => {
        const fixed = cs.getPropertyValue('vector-effect') === 'non-scaling-stroke', w = width(cs) * (fixed ? unit : 1), on = fixed ? m : IDENT, z = fixed ? 1 : k;
        if (fixed) steady = true;
        if (!(w > 0) || cs.stroke === 'none') return;
        let pat = cs.strokeDasharray === 'none' ? [] : cs.strokeDasharray.split(/[\s,]+/).map(parseFloat).filter((v) => v >= 0), shift = parseFloat(cs.strokeDashoffset) || 0;
        if (pat.length % 2) pat.push(...pat);
        const nominal = parseFloat(e.getAttribute('pathLength') ?? '');
        if (pat.length && nominal > 0) { const z = (e as SVGGeometryElement).getTotalLength() / nominal; pat = pat.map((v) => v * z); shift *= z; }
        const rings = subs.flatMap((q) => {
          const s = { ...q, pts: applyMat(on, q.pts) };
          const list = pat.length ? dash(s.pts, s.closed, pat, shift).map((p) => ({ pts: p, closed: false })) : [s];
          return list.flatMap((p) => strokeRings(p.pts, p.closed, w, cs.strokeLinecap as Cap, cs.strokeLinejoin as Join, parseFloat(cs.strokeMiterlimit) || 4, tol / z));
        }).map((r) => (fixed ? r : applyMat(m, r)));
        await put(rings, 'nonzero', cs.stroke, parseFloat(cs.strokeOpacity || '1'));
      };
      const marks = async () => { if (['path', 'line', 'polyline', 'polygon'].includes(e.localName)) await markers(e, cs, m, subs, clips, crops); };
      const order = cs.getPropertyValue('paint-order').split(' ').filter((q) => q !== 'normal');
      for (const q of new Set([...order, 'fill', 'stroke', 'markers'])) await (q === 'fill' ? fill() : q === 'stroke' ? stroke() : marks());
    };
    const sheet = rgba(paper);
    if (sheet[3] > 0.04 && sheet.slice(0, 3).some((v) => v < 250)) emit([box(frame[0], frame[1], fw, fh)], 'nonzero', paint(paper, 1), [], []);
    await visit(root, [], []);
    if (mixed) shapes = visible(shapes, frame);

    if (!shapes.length) throw new ImportError(notes.size ? `取り込める図形がありませんでした。${[...notes].join('')}` : '絵が入っていないSVGです。別のファイルを選んでください。');
    // 描かれた範囲が枠よりずっと小さいときは、絵のある範囲に切り詰める
    const b = bounds(shapes.flatMap((s) => s.rings));
    const crop: Box = [Math.max(frame[0], b[0]), Math.max(frame[1], b[1]), Math.min(frame[2], b[2]), Math.min(frame[3], b[3])];
    if (crop[2] <= crop[0] || crop[3] <= crop[1]) throw new ImportError('絵が枠の外にあります。描画ソフトで絵を用紙の中に置いてから書き出してください。');
    // 読み取り方に見落としがあっても気づけるように、できあがりを元のSVGの表示と比べる
    const seen = await compareArt(original, shapes, frame, crop, stretch, paper, slack).catch(() => null);
    // 太さの変わらない線は、描く大きさで見た目が変わるので、比べる目安にならない
    if (!told.size && !steady && (seen?.odd ?? 0) >= bar) { lose('元の絵と違って見えるところがあります。描画ソフトで文字や線を「アウトライン化」してから書き出すと、直ることがあります。'); }
    if (Math.abs(stretch - 1) > 0.005) {
      const tall = (r: Ring) => r.map((v, i) => (i % 2 ? v * stretch : v));
      shapes = shapes.map((s) => ({ ...s, rings: s.rings.map(tall), ...(s.clips ? { clips: s.clips.map((c) => ({ ...c, rings: c.rings.map(tall) })) } : {}) }));
      crop[1] *= stretch; crop[3] *= stretch;
    }
    return { shapes, frame: crop, notes: [...notes], ...(told.size ? { doubt: 'swap' as const, told: [...told], ...(seen ? { picture: seen.picture } : {}) } : {}) };
  } finally {
    host.remove();
  }
};

/** 画像からなぞった輪郭は、角がわずかに切り落とされる。長い辺にはさまれたごく短い辺を、両どなりの辺を伸ばした交点に置き換える */
const sharpen = (r: Ring): Ring => {
  const n = r.length / 2, o: Ring = [];
  const at = (i: number) => { const k = ((i % n) + n) % n; return [r[2 * k], r[2 * k + 1]]; };
  const len = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let skip = 0;
  for (let i = 0; i < n; i++) {
    if (skip) { skip--; continue; }
    const a = at(i - 1), b = at(i), ux = b[0] - a[0], uy = b[1] - a[1], from = len(a, b);
    let p: number[] | null = null;
    // 切り落とされた所は、短い辺が1〜3本続く
    for (let k = 1, l = 0; k <= 3 && !p && i + k < n; k++) {
      const c = at(i + k), d = at(i + k + 1), to = len(c, d);
      l += len(at(i + k - 1), c);
      if (l > 4.5 || from < 6) break;
      if (Math.min(from, to) < 2 * l + 3) continue;
      const vx = c[0] - d[0], vy = c[1] - d[1], x = ux * vy - uy * vx;
      if (Math.abs(x) < 0.17 * from * to) continue;
      const t = ((c[0] - b[0]) * vy - (c[1] - b[1]) * vx) / x, q = [b[0] + ux * t, b[1] + uy * t];
      if (t > 0 && (q[0] - c[0]) * vx + (q[1] - c[1]) * vy > 0 && len(q, b) < 7 && len(q, c) < 7) { p = q; skip = k; }
    }
    o.push(...(p ?? b));
  }
  return o;
};

/** data-trace を付けた要素だけを描き、輪郭をなぞる。soft は、ふちのほかに半分透けた所があるか */
const trace = async (svg: SVGSVGElement, art: Box, [x0, y0, x1, y1]: Box, look: string): Promise<{ rings: Ring[]; soft: boolean }> => {
  const w = x1 - x0, h = y1 - y0;
  if (!(w > 0 && h > 0)) return { rings: [], soft: false };
  const style = document.createElementNS(NS, 'style');
  // 切り抜きやマスクの中身は、隠すと切り抜き自体が効かなくなるので触らない
  style.textContent = `clipPath,mask,pattern{visibility:visible!important}*:not(clipPath,mask,pattern,clipPath *,mask *,pattern *){visibility:hidden!important;opacity:1!important;filter:none!important;mix-blend-mode:normal!important;background:none!important}[data-trace][data-trace]{visibility:visible!important;${look}}`;
  svg.append(style);
  const k = Math.min(2400 / w, 2400 / h), W = Math.max(1, Math.round(w * k)), H = Math.max(1, Math.round(h * k));
  const img = (await drawSvg(svg, art, [x0, y0, w, h], W, H)).getImageData(0, 0, W, H);
  let half = 0;
  const mid = (i: number) => img.data[i * 4 + 3] > 40 && img.data[i * 4 + 3] < 215;
  for (let y = 2; y < H; y++) for (let x = 2; x < W; x++) { const i = y * W + x; if (mid(i) && mid(i - 2) && mid(i - 2 * W) && mid(i - 2 * W - 2)) half++; }
  return { rings: traceAlpha(img).map((r) => sharpen(r).map((v, i) => (i % 2 ? y0 + (v * h) / H : x0 + (v * w) / W))), soft: half > W * H * 0.002 };
};

/** 透ける色を重ねた図形のうち、ほかの図形にすっかり隠れて見えないものを外す */
const visible = (shapes: RawShape[], frame: Box): RawShape[] => {
  const seen = countSeen(shapes, frame);
  return shapes.filter((s, i) => !s.mixed || seen.has(i));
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
