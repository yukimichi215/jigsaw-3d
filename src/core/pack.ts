export interface Slot { plate: number; x: number; y: number }

/** 部品を印刷台に並べる。高さ順に棚へ詰める方式。位置は左下の角 */
export const pack = (sizes: [number, number][], bedW: number, bedD: number, space: number, edge = 5): { slots: Slot[]; plates: number; over: number[] } => {
  const W = bedW - 2 * edge, D = bedD - 2 * edge;
  const slots: Slot[] = new Array(sizes.length);
  const over: number[] = [];
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[b][1] - sizes[a][1] || sizes[b][0] - sizes[a][0]);
  const plates: { y: number; shelves: { y: number; h: number; x: number }[] }[] = [];
  for (const i of order) {
    const [w, h] = sizes[i];
    if (w > W + 1e-6 || h > D + 1e-6) {
      over.push(i);
      plates.push({ y: Infinity, shelves: [] });
      slots[i] = { plate: plates.length - 1, x: (bedW - w) / 2, y: (bedD - h) / 2 };
      continue;
    }
    let done = false;
    for (let p = 0; p <= plates.length && !done; p++) {
      const pl = (plates[p] ??= { y: 0, shelves: [] });
      let s = pl.shelves.find((q) => q.h >= h && q.x + w <= W + 1e-6);
      if (!s && pl.y + h <= D + 1e-6) {
        s = { y: pl.y, h, x: 0 };
        pl.shelves.push(s);
        pl.y += h + space;
      }
      if (s) {
        slots[i] = { plate: p, x: edge + s.x, y: edge + s.y };
        s.x += w + space;
        done = true;
      }
    }
  }
  return { slots, plates: plates.length, over };
};
