import { lab, toHex, type RGB } from '../core/color.ts';
import { traceAlpha } from './trace.ts';
import { ImportError, type Imported, type RawShape } from './import.ts';

const COLORS = 6, SIZE = 480;

/** 写真や画像を、数色の図形に置き換える */
export const importPhoto = async (file: Blob): Promise<Imported> => {
  const bmp = await createImageBitmap(file).catch(() => {
    throw new ImportError('この画像は読めませんでした。PNGかJPEGで保存し直してから選んでください。');
  });
  const k = Math.min(1, SIZE / Math.max(bmp.width, bmp.height));
  const w = Math.max(2, Math.round(bmp.width * k)), h = Math.max(2, Math.round(bmp.height * k));
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h }).getContext('2d', { willReadFrequently: true })!;
  c.imageSmoothingQuality = 'high';
  // 細かなざらつきを先にならす
  c.filter = 'blur(1px)';
  c.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const d = c.getImageData(0, 0, w, h).data, n = w * h;
  const px = new Float32Array(n * 3), solid = new Uint8Array(n);
  let some = 0;
  for (let i = 0; i < n; i++) {
    solid[i] = d[4 * i + 3] > 127 ? 1 : 0;
    some += solid[i];
    px.set(lab(toHex([d[4 * i], d[4 * i + 1], d[4 * i + 2]])), 3 * i);
  }
  if (some < n * 0.002) throw new ImportError('絵が入っていない画像です。別の画像を選んでください。');

  // 見た目の近さで色を分ける（k平均法）。最初の代表は、互いに遠い色から選ぶ
  const step = Math.max(1, Math.floor(some / 12000)), pick: number[] = [];
  for (let i = 0, q = 0; i < n; i++) if (solid[i] && q++ % step === 0) pick.push(i);
  const dist = (i: number, m: RGB) => (px[3 * i] - m[0]) ** 2 + (px[3 * i + 1] - m[1]) ** 2 + (px[3 * i + 2] - m[2]) ** 2;
  const at = (i: number): RGB => [px[3 * i], px[3 * i + 1], px[3 * i + 2]];
  let mean: RGB[] = [at(pick[pick.length >> 1])];
  while (mean.length < COLORS) {
    let best = -1, bi = 0;
    for (const i of pick) { const q = Math.min(...mean.map((m) => dist(i, m))); if (q > best) { best = q; bi = i; } }
    if (best < 0.0012) break;
    mean.push(at(bi));
  }
  const nearest = (i: number) => mean.reduce((b, m, j) => (dist(i, m) < dist(i, mean[b]) ? j : b), 0);
  for (let r = 0; r < 12; r++) {
    const sum = mean.map(() => [0, 0, 0, 0]);
    for (const i of pick) { const s = sum[nearest(i)]; s[0] += px[3 * i]; s[1] += px[3 * i + 1]; s[2] += px[3 * i + 2]; s[3]++; }
    mean = mean.map((m, j) => (sum[j][3] ? [sum[j][0] / sum[j][3], sum[j][1] / sum[j][3], sum[j][2] / sum[j][3]] : m));
  }
  let label = new Int8Array(n).fill(-1);
  for (let i = 0; i < n; i++) if (solid[i]) label[i] = nearest(i);
  // まわりの多数決で、点々と散った色をなくす
  for (let r = 0; r < 3; r++) {
    const next = label.slice(), votes = new Uint8Array(mean.length + 1);
    for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
      votes.fill(0);
      let top = label[y * w + x];
      for (let v = -2; v <= 2; v++) for (let u = -2; u <= 2; u++) {
        const q = label[(y + v) * w + x + u] + 1;
        if (++votes[q] > votes[top + 1]) top = q - 1;
      }
      next[y * w + x] = top;
    }
    label = next;
  }
  // 色の平均を、実際の画素から求め直す
  const rgb = mean.map(() => [0, 0, 0, 0]);
  for (let i = 0; i < n; i++) if (label[i] >= 0) { const s = rgb[label[i]]; for (let j = 0; j < 3; j++) s[j] += d[4 * i + j]; s[3]++; }
  const order = mean.map((_, j) => j).filter((j) => rgb[j][3] > 0).sort((a, b) => rgb[b][3] - rgb[a][3]);
  // 広い色から順に「この色より手前の全部」を重ねるので、色の境目にすき間ができない
  const shapes: RawShape[] = [];
  order.forEach((j, r) => {
    const front = new Set(order.slice(r)), img = new ImageData(w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, t = 0;
      for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) {
        const X = Math.min(w - 1, Math.max(0, x + u)), Y = Math.min(h - 1, Math.max(0, y + v)), g = u && v ? 1 : u || v ? 2 : 4;
        t += g;
        if (front.has(label[Y * w + X])) s += g;
      }
      img.data[4 * (y * w + x) + 3] = Math.round((s / t) * 255);
    }
    const rings = traceAlpha(img);
    if (rings.length) shapes.push({ rings, rule: 'evenodd', hex: toHex([0, 1, 2].map((q) => rgb[j][q] / rgb[j][3]) as RGB) });
  });
  return { shapes, frame: [0, 0, w, h], notes: [`画像を${order.length}色の絵に置き換えました。色の境目がはっきりした絵やロゴは、きれいに仕上がります。`] };
};
