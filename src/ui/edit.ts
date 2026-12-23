import { applyMat, mul, type Mat } from '../core/geom.ts';
import type { Shape } from '../core/types.ts';
import { textShape } from '../svg/import.ts';
import { quick } from './engine.ts';
import { store } from './store.ts';

/** 図形を動かす、広げる、回す。文字は、打ち直すときのために置き場所も覚え直す */
export const shiftShape = (q: Shape, m: Mat): Shape => ({
  ...q, rings: q.rings.map((r) => applyMat(m, r)), ...(q.text ? { text: { ...q.text, mat: mul(m, q.text.mat) } } : {}),
});

/** 文字から図形を作る。図形にできない文字なら null */
export const makeText = async (text: NonNullable<Shape['text']>, color: number | null): Promise<Shape | null> => {
  const rings = (await textShape(text.value, text.font, text.bold)).map((r) => applyMat(text.mat, r));
  if (!rings.length) return null;
  const [c] = await quick.normalize([{ id: 1, rings, rule: 'evenodd', color }], null);
  return c ? { ...c, text } : null;
};

let turn = 0;
/** 置いた文字を打ち直す。続けて打っているあいだは、最後の内容だけを反映する */
export const retype = async (id: number, p: { value: string; font: string; bold: boolean }) => {
  const me = ++turn, old = store.doc?.shapes.find((q) => q.id === id);
  if (!old?.text || !p.value.trim()) return;
  const made = await makeText({ ...old.text, ...p, value: p.value.trim() }, old.color);
  const d = store.doc;
  if (me !== turn || !made || !d) return;
  store.commit({ ...d, shapes: d.shapes.map((q) => (q.id === id ? { ...made, id, color: q.color } : q)) }, `text${id}`);
};

export const recolor = (ids: number[], color: number | null) => {
  const d = store.doc!, sel = new Set(ids);
  store.commit({ ...d, shapes: d.shapes.map((q) => (sel.has(q.id) ? { ...q, color } : q)) });
};
