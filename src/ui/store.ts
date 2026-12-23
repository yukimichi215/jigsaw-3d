import type { Doc, LayoutResult, Settings } from '../core/types.ts';

export type Tool = 'select' | 'fill' | 'brush' | 'erase' | 'rect' | 'ellipse' | 'text';
export type View = '2d' | '3d' | 'both';
export type Step = 1 | 2 | 3 | 4;

export interface Ui {
  step: Step;
  view: View;
  tool: Tool;
  /** 絵の道具を出しているか。出していないときは、絵を押すとその色を選ぶ */
  drawing: boolean;
  color: number | null;
  selection: number[];
  /** 筆の太さ、文字の大きさ(mm) */
  brush: number;
  textSize: number;
  text: string;
  font: string;
  bold: boolean;
  fillScope: 'part' | 'shape' | 'color';
  notes: string[];
  /** 開く前の作業。お知らせから戻れるようにする */
  prev: Doc | null;
}

type Listener = () => void;

class Store {
  doc: Doc | null = null;
  layout: LayoutResult | null = null;
  ui: Ui = {
    step: 1, view: '2d', tool: 'fill', drawing: false, color: null, selection: [], brush: 4, textSize: 16,
    text: 'なまえ', font: 'round', bold: true, fillScope: 'part', notes: [], prev: null,
  };
  private past: (Doc | null)[] = [];
  private future: (Doc | null)[] = [];
  /** 計算を中止した絵。「もう一度計算」を押すか、内容が変わるまで計算しない */
  halted: Doc | null = null;
  private tag = '';
  private tagTime = 0;
  /** 絵を開くたびに増える番号 */
  session = 0;
  private subs: Listener[] = [];
  private queued = false;

  on(f: Listener) { this.subs.push(f); }
  emit() {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => { this.queued = false; for (const f of this.subs) f(); });
  }

  /** 別の絵を開く。前の絵には「元に戻す」で戻れる */
  open(doc: Doc | null) {
    this.session++;
    if (this.doc) this.past.push(this.doc);
    this.doc = doc;
    this.tag = '';
    this.future = [];
    this.layout = null;
    this.ui = { ...this.ui, selection: [], color: doc?.colors[0]?.id ?? null, notes: [], prev: null, drawing: false };
    this.emit();
  }
  /** 変更を記録する。tag が同じ変更が続くあいだは、1回の取り消しで戻せる */
  commit(doc: Doc, tag = '') {
    if (!this.doc) return;
    const now = performance.now();
    if (!tag || tag !== this.tag || now - this.tagTime > 1200) {
      this.past.push(this.doc);
      if (this.past.length > 80) this.past.shift();
    }
    this.tag = tag;
    this.tagTime = now;
    this.future = [];
    this.set(doc);
  }
  set(doc: Doc | null) {
    if (!doc || !this.doc || doc.artW !== this.doc.artW || doc.artH !== this.doc.artH) { this.layout = null; this.session++; }
    this.doc = doc;
    if (!doc) { this.ui.selection = []; this.ui.step = 1; this.emit(); return; }
    const ids = new Set(doc.shapes.map((s) => s.id));
    this.ui.selection = this.ui.selection.filter((i) => ids.has(i));
    if (this.ui.color !== null && !doc.colors.some((c) => c.id === this.ui.color)) this.ui.color = doc.colors[0]?.id ?? null;
    this.emit();
  }
  /** いま使っている絵の道具 */
  get tool(): Tool | 'look' | 'none' { return this.ui.step !== 2 ? 'none' : this.ui.drawing ? this.ui.tool : 'look'; }
  settings(p: Partial<Settings>) {
    if (this.doc) this.commit({ ...this.doc, settings: { ...this.doc.settings, ...p } }, 'set:' + Object.keys(p).join());
  }
  setUi(p: Partial<Ui>) { Object.assign(this.ui, p); this.emit(); }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
  undo() {
    const d = this.past.pop();
    if (d !== undefined) { this.future.push(this.doc); this.tag = ''; this.set(d); }
  }
  redo() {
    const d = this.future.pop();
    if (d !== undefined) { this.past.push(this.doc); this.tag = ''; this.set(d); }
  }
}
export const store = new Store();
export const nextId = (list: { id: number }[]) => list.reduce((m, s) => Math.max(m, s.id), 0) + 1;
