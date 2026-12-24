import type { Box } from '../core/geom.ts';
import type { RawShape } from './import.ts';

export const NS = 'http://www.w3.org/2000/svg';

/** SVGの、枠 x0,y0,w,h の範囲を W×H の画像に描く。art は、SVG全体の枠 */
export const drawSvg = async (svg: SVGSVGElement, art: Box, [x0, y0, w, h]: [number, number, number, number], W: number, H: number, paper = ''): Promise<CanvasRenderingContext2D> => {
  const view = document.createElementNS(NS, 'svg');
  view.setAttribute('viewBox', `${x0} ${y0} ${w} ${h}`);
  view.setAttribute('preserveAspectRatio', 'none');
  view.setAttribute('width', String(W));
  view.setAttribute('height', String(H));
  // 「幅の50%」のような指定が変わらないよう、もとのSVGの枠はそのまま残して入れ子にする。根に書かれた書体や色の指定も残す
  const aw = art[2] - art[0], ah = art[3] - art[1];
  svg.setAttribute('viewBox', `${art[0]} ${art[1]} ${aw} ${ah}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('x', String(art[0]));
  svg.setAttribute('y', String(art[1]));
  svg.setAttribute('width', String(aw));
  svg.setAttribute('height', String(ah));
  svg.style.cssText += `;width:${aw}px!important;height:${ah}px!important;transform:none!important;display:block!important;`;
  view.append(svg);
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(view)], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = Object.assign(document.createElement('canvas'), { width: W, height: H }).getContext('2d', { willReadFrequently: true })!;
    for (const p of paper.split('|')) if (p) { c.fillStyle = p; c.fillRect(0, 0, W, H); }
    c.drawImage(img, 0, 0, W, H);
    return c;
  } finally { URL.revokeObjectURL(url); }
};

/** 取り込んだ図形を描く */
const drawShapes = (shapes: RawShape[], frame: Box, W: number, H: number, ink = (s: RawShape, _: number) => s.hex) => {
  const c = Object.assign(document.createElement('canvas'), { width: W, height: H }).getContext('2d', { willReadFrequently: true })!;
  c.fillStyle = '#fff';
  c.fillRect(0, 0, W, H);
  c.setTransform(W / (frame[2] - frame[0]), 0, 0, H / (frame[3] - frame[1]), (-frame[0] * W) / (frame[2] - frame[0]), (-frame[1] * H) / (frame[3] - frame[1]));
  const path = (rings: RawShape['rings']) => {
    const p = new Path2D();
    for (const r of rings) { for (let i = 0; i < r.length; i += 2) p[i ? 'lineTo' : 'moveTo'](r[i], r[i + 1]); p.closePath(); }
    return p;
  };
  for (const [i, s] of shapes.entries()) {
    c.save();
    for (const k of s.clips ?? []) c.clip(path(k.rings), k.rule);
    c.fillStyle = ink(s, i);
    c.fill(path(s.rings), s.rule);
    c.restore();
  }
  return c;
};

/** 元のSVGを描いた画像と、取り込んだ図形を描いた画像を比べる。odd は、色のはっきり違う画素の数。picture は crop の範囲の絵で、縦を stretch 倍にしたもの */
export const compareArt = async (svg: SVGSVGElement, shapes: RawShape[], frame: Box, crop: Box, stretch: number, paper: string, slack = 1): Promise<{ odd: number; picture: string }> => {
  const w = frame[2] - frame[0], h = frame[3] - frame[1], k = Math.min(2400 / Math.max(w, h), 1000 / Math.max(crop[2] - crop[0], crop[3] - crop[1])), W = Math.max(8, Math.round(w * k)), H = Math.max(8, Math.round(h * k));
  const src = await drawSvg(svg, frame, [frame[0], frame[1], w, h], W, H, `#fff|${paper}`);
  const a = src.getImageData(0, 0, W, H).data, b = drawShapes(shapes, frame, W, H).getImageData(0, 0, W, H).data;
  // ふちのにじみや slack 画素までのずれは数えない。まわりの画素の色の幅から、はっきり外れた画素が、縦にも横にも続くところだけを数える
  const bad = new Uint8Array(W * H);
  for (const [p, q] of [[a, b], [b, a]]) for (let j = 0; j < 3; j++) {
    const lo = new Uint8Array(W * H), hi = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, x0 = Math.max(0, x - slack), x1 = Math.min(W - 1, x + slack);
      let u = 255, v = 0;
      for (let k = y * W + x0; k <= y * W + x1; k++) { const c = q[4 * k + j]; if (c < u) u = c; if (c > v) v = c; }
      lo[i] = u; hi[i] = v;
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, c = p[4 * i + j], y1 = Math.min(H - 1, y + slack);
      let u = 255, v = 0;
      for (let k = Math.max(0, y - slack) * W + x; k <= y1 * W + x; k += W) { if (lo[k] < u) u = lo[k]; if (hi[k] > v) v = hi[k]; }
      if (c < u - 24 || c > v + 24) bad[i] = 1;
    }
  }
  let odd = 0;
  for (let y = 1; y < H; y++) for (let x = 1; x < W; x++) { const i = y * W + x; if (bad[i] && bad[i - 1] && bad[i - W] && bad[i - W - 1]) odd++; }
  const cw = (crop[2] - crop[0]) * k, ch = (crop[3] - crop[1]) * k, z = Math.min(1, 1000 / (ch * stretch));
  const out = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(cw * z)), height: Math.max(1, Math.round(ch * stretch * z)) }), g = out.getContext('2d')!;
  g.imageSmoothingQuality = 'high';
  g.drawImage(src.canvas, (crop[0] - frame[0]) * k, (crop[1] - frame[1]) * k, cw, ch, 0, 0, out.width, out.height);
  return { odd, picture: out.toDataURL('image/jpeg', 0.88) };
};

/** 図形の集まりを、範囲 range の中で平均した色。a は、塗られている割合 */
export const averageInk = (shapes: RawShape[], range: Box): { c: number[]; a: number } => {
  const n = 160, on = (white: boolean) => drawShapes([{ rings: [[range[0], range[1], range[2], range[1], range[2], range[3], range[0], range[3]]], rule: 'nonzero', hex: white ? '#ffffff' : '#000000' }, ...shapes], range, n, n).getImageData(0, 0, n, n).data;
  // 白い紙と黒い紙に描いた差から、すき間の割合を求める
  const w = on(true), b = on(false), c = [0, 0, 0];
  let gap = 0;
  for (let i = 0; i < w.length; i += 4) { gap += (w[i] - b[i]) / 255; for (let j = 0; j < 3; j++) c[j] += b[i + j]; }
  const a = 1 - gap / (n * n);
  return { c: c.map((v) => (a > 0 ? v / (n * n) / a : 0)), a };
};

/** 重ねたときに少しでも見えている図形の番号 */
export const countSeen = (shapes: RawShape[], frame: Box): Set<number> => {
  const w = frame[2] - frame[0], h = frame[3] - frame[1], k = 3000 / Math.max(w, h), W = Math.max(8, Math.round(w * k)), H = Math.max(8, Math.round(h * k));
  const d = drawShapes(shapes, frame, W, H, (_, i) => `#${(i + 1).toString(16).padStart(6, '0')}`).getImageData(0, 0, W, H).data, seen = new Set<number>();
  for (let i = 0; i < d.length; i += 4) seen.add(d[i] * 65536 + d[i + 1] * 256 + d[i + 2] - 1);
  return seen;
};
