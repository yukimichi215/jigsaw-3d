import type { Ring } from './types.ts';

const SEG: Record<string, string> = {
  0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg',
};

/** 7本の棒で描く数字。中心が原点で高さ h、yは上向き */
export const digitRings = (text: string, h: number, stroke: number): Ring[] => {
  const w = h * 0.52, adv = w + stroke * 1.9, dot = stroke * 2;
  const total = [...text].reduce((s, c) => s + (c === '.' ? dot : adv), 0) - stroke * 1.9;
  const out: Ring[] = [];
  let x = -total / 2;
  const rect = (x0: number, y0: number, x1: number, y1: number) => out.push([x0, y0, x1, y0, x1, y1, x0, y1]);
  for (const c of text) {
    if (c === '.') { rect(x - stroke * 0.3, -h / 2, x + stroke * 0.7, -h / 2 + stroke); x += dot; continue; }
    const t = h / 2, r = x + w, s = stroke, m = s / 2;
    for (const k of SEG[c] ?? '') {
      if (k === 'a') rect(x, t - s, r, t);
      if (k === 'd') rect(x, -t, r, -t + s);
      if (k === 'g') rect(x, -m, r, m);
      if (k === 'b') rect(r - s, -m, r, t);
      if (k === 'c') rect(r - s, -t, r, m);
      if (k === 'e') rect(x, -t, x + s, m);
      if (k === 'f') rect(x, -m, x + s, t);
    }
    x += adv;
  }
  return out;
};
