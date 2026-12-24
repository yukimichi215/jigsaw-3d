import type { BuildResult, Doc, ExportFile, ExportKind, Inspection, LayoutResult, SavedCut, Shape } from '../core/types.ts';
import { cutKey } from '../core/cut.ts';
import type { Box } from '../core/geom.ts';

/** 新しい依頼に置き換わったので、結果が不要になったことを表す */
export class Stale extends Error {}

/** 利用者が中止した */
export class Cancelled extends Error {}

/** 決まった分け方を作業に付ける。もう付いていて使えるなら、force のときだけ入れかえる。表示を作り直さないよう、同じ入れ物に入れる */
export const keepCut = (d: Doc, cut: SavedCut | undefined, force = false) => {
  if (cut && cut.key === cutKey(d.settings) && (force || d.cut?.key !== cut.key)) d.cut = cut;
};

interface Job { op: string; args: unknown[]; key: string; ok: (v: never) => void; ng: (e: Error) => void }

/** 重い計算を裏側（Web Worker）に任せる窓口。同じ種類の依頼は最新のものだけ計算する */
class EngineClient {
  private worker: Worker | null = null;
  private queue: Job[] = [];
  private current: Job | null = null;
  private seq = 0;
  private revs = new WeakMap<Shape[], number>();
  private revSeq = 0;
  private sent = -1;
  /** 計算を始めたときと、全部終わったときに呼ぶ */
  onBusy: (op: string | null) => void = () => {};
  onProgress: (label: string, ratio: number) => void = () => {};

  private stop() {
    this.worker?.terminate();
    this.worker = null;
    this.sent = -1;
  }

  private start(): Worker {
    const w = this.worker = new Worker('worker.js', { type: 'module' });
    w.onmessage = (e: MessageEvent<{ id: number; result: never; error?: string; progress?: { label: string; ratio: number } }>) => {
      if (e.data.progress) { this.onProgress(e.data.progress.label, e.data.progress.ratio); return; }
      if (e.data.id !== this.seq || !this.current) return;
      const job = this.current;
      this.current = null;
      if (e.data.error !== undefined) {
        // 途中で失敗した計算は内部の状態が不確かなので、作り直す
        console.error(job.op, e.data.error);
        this.stop();
        job.ng(new Error(e.data.error));
      } else {
        if (job.op === 'layout') {
          // 待っている計算にも、決まった分け方を使わせる。使わせないと、続けて設定を変えたときに切れ目が動く
          const { cut } = e.data.result as LayoutResult;
          for (const d of [job, ...this.queue].map((j) => j.args[0] as Doc)) if (d?.settings) keepCut(d, cut, d === job.args[0]);
        }
        job.ok(e.data.result);
      }
      this.next();
    };
    w.onerror = (e) => {
      const job = this.current;
      this.current = null;
      this.stop();
      job?.ng(new Error(e.message || '計算部分を読み込めませんでした'));
      this.next();
    };
    return w;
  }

  /** 進行中と待機中の計算をすべてやめる */
  cancel() {
    const jobs = [...(this.current ? [this.current] : []), ...this.queue];
    this.current = null;
    this.queue = [];
    this.stop();
    this.onBusy(null);
    for (const j of jobs) j.ng(new Cancelled());
    return jobs.map((j) => j.op);
  }

  private next() {
    if (this.current) return;
    const job = this.queue.shift();
    this.onBusy(job?.op ?? null);
    if (!job) return;
    this.current = job;
    const worker = this.worker ?? this.start();
    const args = job.args.slice();
    if (['layout', 'build', 'plates', 'inspect', 'export'].includes(job.op)) {
      const d = args[0] as Doc;
      let rev = this.revs.get(d.shapes);
      if (rev === undefined) this.revs.set(d.shapes, (rev = ++this.revSeq));
      args[0] = { ...d, rev, shapes: rev === this.sent ? undefined : d.shapes };
      this.sent = rev;
    }
    worker.postMessage({ id: ++this.seq, op: job.op, args });
  }

  private call<T>(op: string, args: unknown[], key = ''): Promise<T> {
    return new Promise<T>((ok, ng) => {
      if (key) this.queue = this.queue.filter((j) => j.key !== key || (j.ng(new Stale()), false));
      this.queue.push({ op, args, key, ok: ok as never, ng });
      this.next();
    });
  }

  normalize(shapes: Shape[], frame: Box | null) { return this.call<Shape[]>('normalize', [shapes, frame]); }
  reduce(d: Pick<Doc, 'shapes' | 'colors'>, max: number, base?: string) { return this.call<Map<number, number>>('reduce', [{ shapes: d.shapes, colors: d.colors }, max, base]); }
  layout(d: Doc) { return this.call<LayoutResult>('layout', [d], 'layout'); }
  build(d: Doc) { return this.call<BuildResult>('build', [d], 'build'); }
  plates(d: Doc) { return this.call<{ plate: number; dx: number; dy: number }[]>('plates', [d], 'plates'); }
  inspect(d: Doc) { return this.call<Inspection>('inspect', [d], 'inspect'); }
  export(d: Doc, k: ExportKind) { return this.call<ExportFile>('export', [d, k]); }
}
export const engine = new EngineClient();
/** 筆や文字を整える軽い計算の窓口。立体を計算しているあいだも、描いたものがすぐ反映される */
export const quick = new EngineClient();
