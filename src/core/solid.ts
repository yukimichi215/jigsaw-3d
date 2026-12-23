import { area } from './geom.ts';
import type { Mesh } from './formats.ts';
import type { Ring } from './types.ts';

/** 同じ断面が続く1段。loops は外周が左回り、穴が右回り */
export interface Slab { z0: number; z1: number; loops: Ring[] }
type Triangulate = (polygons: [number, number][][]) => [number, number, number][];

/**
 * 断面を積み重ねて、閉じた立体を直接作る。
 * となり合う段は「片方がもう片方を完全に含む（ふちが触れない）」か「同じ輪郭そのもの」であること。
 * 壁と水平な面が同じ頂点を共有するので、すき間や厚み0の膜ができない。
 */
export const stack = (slabs: Slab[], triangulate: Triangulate): Mesh => {
  const verts: number[] = [], tris: number[] = [];
  const index = new Map<Ring, Map<number, number>>();
  const at = (r: Ring, z: number): number => {
    let m = index.get(r);
    if (!m) index.set(r, (m = new Map()));
    let i = m.get(z);
    if (i === undefined) {
      m.set(z, (i = verts.length / 3));
      for (let k = 0; k < r.length; k += 2) verts.push(r[k], r[k + 1], z);
    }
    return i;
  };
  const face = (add: Ring[], sub: Ring[], z: number, up: boolean) => {
    const polys: [number, number][][] = [], ids: number[] = [];
    const push = (r: Ring, rev: boolean) => {
      const base = at(r, z), n = r.length / 2, p: [number, number][] = [];
      for (let k = 0; k < n; k++) {
        const i = rev ? n - 1 - k : k;
        p.push([r[2 * i], r[2 * i + 1]]);
        ids.push(base + i);
      }
      polys.push(p);
    };
    for (const r of add) push(r, false);
    for (const r of sub) push(r, true);
    if (!polys.length) return;
    for (const [a, b, c] of triangulate(polys)) tris.push(ids[a], up ? ids[b] : ids[c], up ? ids[c] : ids[b]);
  };
  const size = (l: Ring[]) => l.reduce((s, r) => s + area(r), 0);
  slabs.forEach((s, i) => {
    for (const r of s.loops) {
      const a = at(r, s.z0), b = at(r, s.z1), n = r.length / 2;
      for (let k = 0; k < n; k++) {
        const j = (k + 1) % n;
        tris.push(a + k, a + j, b + j, a + k, b + j, b + k);
      }
    }
    if (i === 0) face(s.loops, [], s.z0, false);
    const next = slabs[i + 1];
    if (!next) { face(s.loops, [], s.z1, true); return; }
    const low = s.loops.filter((r) => !next.loops.includes(r)), high = next.loops.filter((r) => !s.loops.includes(r));
    if (size(low) >= size(high)) face(low, high, s.z1, true); else face(high, low, s.z1, false);
  });
  return { verts: Float32Array.from(verts), tris: Uint32Array.from(tris) };
};

export const meshVolume = ({ verts: v, tris }: Mesh) => {
  let s = 0;
  for (let i = 0; i < tris.length; i += 3) {
    const a = 3 * tris[i], b = 3 * tris[i + 1], c = 3 * tris[i + 2];
    s += v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1]) - v[a + 1] * (v[b] * v[c + 2] - v[b + 2] * v[c]) + v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c]);
  }
  return s / 6;
};
