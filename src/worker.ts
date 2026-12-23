import Module from '../vendor/manifold/manifold.js';
import { Engine } from './core/build.ts';
import type { Doc, Shape } from './core/types.ts';

const ready = Module({ locateFile: () => new URL('manifold.wasm', self.location.href).href }).then((w) => {
  w.setup();
  const en = new Engine(w);
  en.onProgress = (label, ratio) => self.postMessage({ progress: { label, ratio } });
  return en;
});

let shapes: Shape[] = [];
let rev = -1;
/** 図形は量が多いので、変わったときだけ受け取って使い回す */
const full = (d: Doc & { rev: number }): Doc => {
  if (d.shapes) { shapes = d.shapes; rev = d.rev; }
  if (d.rev !== rev) throw new Error('図形の情報がそろっていません');
  return { ...d, shapes };
};

self.onmessage = async (e: MessageEvent<{ id: number; op: string; args: unknown[] }>) => {
  const { id, op, args } = e.data;
  try {
    const en = await ready;
    let result: unknown;
    const transfer: Transferable[] = [];
    switch (op) {
      case 'normalize': result = en.normalize(args[0] as Shape[], args[1] as never); break;
      case 'reduce': result = en.reduce(args[0] as Doc, args[1] as number, args[2] as string | undefined); break;
      case 'layout': result = en.layout(full(args[0] as never)); break;
      case 'plates': result = en.plates(full(args[0] as never)); break;
      case 'inspect': result = en.inspect(full(args[0] as never)); break;
      case 'build': {
        const r = en.build(full(args[0] as never));
        for (const p of [...r.pieces, ...(r.tray ? [r.tray] : [])]) for (const q of p.parts) transfer.push(q.pos.buffer as ArrayBuffer);
        result = r;
        break;
      }
      case 'export': {
        const r = await en.export(full(args[0] as never), args[1] as never);
        transfer.push(r.data.buffer);
        result = r;
      }
    }
    self.postMessage({ id, result }, { transfer });
  } catch (err) {
    self.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
