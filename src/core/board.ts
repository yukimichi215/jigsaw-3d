import { ellipseRing, roundRect, cubic } from './geom.ts';
import type { BoardShape, Ring } from './types.ts';

/** 板の外形（絵の形に合わせる場合は build.ts で作る） */
export const boardRing = (shape: BoardShape, w: number, h: number): Ring => {
  switch (shape) {
    case 'ellipse': return ellipseRing(w / 2, h / 2, w / 2, h / 2, 180);
    case 'hex': return [w * 0.25, 0, w * 0.75, 0, w, h / 2, w * 0.75, h, w * 0.25, h, 0, h / 2];
    case 'heart': {
      const p: Ring = [0.5, 0.2];
      cubic(p, 0.5, 0.2, 0.56, 0.05, 0.68, 0, 0.77, 0, 0.0008);
      cubic(p, 0.77, 0, 0.9, 0, 1, 0.12, 1, 0.3, 0.0008);
      cubic(p, 1, 0.3, 1, 0.58, 0.72, 0.8, 0.5, 1, 0.0008);
      cubic(p, 0.5, 1, 0.28, 0.8, 0, 0.58, 0, 0.3, 0.0008);
      cubic(p, 0, 0.3, 0, 0.12, 0.1, 0, 0.23, 0, 0.0008);
      cubic(p, 0.23, 0, 0.32, 0, 0.44, 0.05, 0.5, 0.2, 0.0008);
      p.length -= 2;
      return p.map((v, i) => v * (i % 2 ? h : w));
    }
    case 'round': return roundRect(0, 0, w, h, Math.min(8, Math.min(w, h) * 0.12));
    default: return [0, 0, w, 0, w, h, 0, h];
  }
};
