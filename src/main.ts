import type { BuildResult, Doc } from './core/types.ts';
import { h, icon, toast } from './ui/dom.ts';
import { engine } from './ui/engine.ts';
import { autosave, openFile, rememberPrinter, restore, wide } from './ui/files.ts';
import { duplicate, go, panels, pickFile, removeSelected, report, saveProject, toolbar, toolKeys, toolOptions } from './ui/panels.ts';
import { Stage2D } from './ui/stage2d.ts';
import { Stage3D } from './ui/stage3d.ts';
import { store, type Step, type View } from './ui/store.ts';

const $ = (id: string) => document.getElementById(id)!;
const flat = new Stage2D(), solid = new Stage3D();
const tools = toolbar(), options = toolOptions();
let mode: 'puzzle' | 'plates' = 'puzzle';

const STEPS: [Step, string][] = [[1, '絵を選ぶ'], [2, '色と高さ'], [3, '形と分け方'], [4, '確認と保存']];
const stepBtns = STEPS.map(([n, t]) => h('button', { type: 'button', onclick: () => go(n) }, t));
$('steps').append(...stepBtns);

const menuBtn = (name: string, label: string, run: () => void) => h('button', { type: 'button', title: label, 'aria-label': label, onclick: run }, icon(name));
const undo = menuBtn('undo', '元に戻す（Ctrl+Z）', () => store.undo());
const redo = menuBtn('redo', 'やり直す（Ctrl+Y）', () => store.redo());
const save = menuBtn('save', '作業ファイルを保存', saveProject);
$('menu').append(undo, redo, save);

const VIEWS: [View, string][] = [['2d', '平面'], ['both', '両方'], ['3d', '立体']];
const viewBtns = VIEWS.map(([v, t]) => h('button', { type: 'button', onclick: () => store.setUi({ view: v }) }, t));
const views = h('div', { class: 'views', role: 'group', 'aria-label': '表示の切り替え' }, ...viewBtns);
const busy = h('div', { class: 'busy-mark', hidden: true }, '計算しています');
const stage = $('stage');
stage.append(flat.el, solid.el, tools.el, options.el, views, busy);
let busyTimer = 0;
engine.onBusy = (b) => {
  clearTimeout(busyTimer);
  if (b) busyTimer = window.setTimeout(() => { busy.hidden = false; }, 350); else busy.hidden = true;
};

const saveView = {
  mark: (list: number[]) => { flat.highlight = list; mode = 'puzzle'; store.setUi({ view: wide() ? store.ui.view : '3d' }); solid.setMode('puzzle', null); solid.markPieces(list); },
  mode: (m: 'puzzle' | 'plates') => { mode = m; store.ui.view = '3d'; },
  getMode: () => mode,
};
const all = panels(saveView);
let shown: Step | null = null;

// ---- 計算の流れ：平面の分割 → 立体 ----
let laidOut: Doc | null = null, built: { doc: Doc; r: BuildResult } | null = null, building: Doc | null = null;
let layoutTimer = 0, buildTimer = 0, saveTimer = 0, savedDoc: Doc | null = null;
/** 形に関わる部分が同じなら、立体を作り直さない（色だけ・名前だけの変更など） */
const sameSolid = (a: Doc, b: Doc) => a === b || (a.shapes === b.shapes && shapeKey(a) === shapeKey(b));
const shapeKey = (d: Doc) => {
  const { baseHex: _, bedW: _w, bedD: _d, lockRatio: _l, ...s } = d.settings;
  return JSON.stringify([d.colors.map((c) => [c.id, c.height]), s, d.artW, d.artH]);
};
let platesFor: Doc | null = null;

let session = 0;
const compute = () => {
  const d = store.doc;
  if (!d) return;
  if (session !== store.session) { session = store.session; built = building = laidOut = null; solid.clear(); }
  if (d !== laidOut) {
    const same = laidOut && sameSolid(laidOut, d) && store.layout;
    laidOut = d;
    if (!same) {
      clearTimeout(layoutTimer);
      layoutTimer = window.setTimeout(async () => {
        try {
          const l = await engine.layout(d);
          if (store.doc !== d && !(store.doc && sameSolid(store.doc, d))) return;
          store.layout = l;
          flat.highlight = [];
          store.emit();
        } catch (e) { report(e); }
      }, 60);
    }
  }
  if (store.ui.view === '2d') return;
  if (built && sameSolid(built.doc, d)) {
    if (built.doc !== d) { built.doc = d; solid.paint(d); }
    void showPlates(d);
    return;
  }
  if (building && sameSolid(building, d)) return;
  building = d;
  clearTimeout(buildTimer);
  buildTimer = window.setTimeout(async () => {
    try {
      const r = await engine.build(d);
      if (building !== d || !store.doc) return;
      built = { doc: d, r };
      building = null;
      platesFor = null;
      solid.show(r, store.doc);
      store.emit();
    } catch (e) { if (building === d) building = null; report(e); }
  }, 220);
};
const showPlates = async (d: Doc) => {
  const want = mode === 'plates' && store.ui.step === 4;
  if (!want) { platesFor = null; solid.setMode('puzzle', null); return; }
  if (platesFor === d) return;
  platesFor = d;
  try {
    const p = await engine.plates(d);
    if (store.doc !== d) { platesFor = null; return; }
    solid.setBed(d.settings.bedW, d.settings.bedD);
    solid.setMode('plates', p);
  } catch (e) { report(e); }
};

const render = () => {
  const { ui, doc } = store;
  if (!doc && ui.step !== 1) ui.step = 1;
  if (ui.view === 'both' && !wide()) ui.view = '2d';
  stepBtns.forEach((b, i) => {
    if (STEPS[i][0] === ui.step) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    b.disabled = !doc && i > 0;
  });
  undo.disabled = !store.canUndo;
  redo.disabled = !store.canRedo;
  save.disabled = !doc;
  views.hidden = !doc;
  viewBtns.forEach((b, i) => { b.setAttribute('aria-pressed', String(VIEWS[i][0] === ui.view)); b.hidden = VIEWS[i][0] === 'both' && !wide(); });
  stage.className = ui.view === 'both' ? 'both' : '';
  flat.el.hidden = ui.view === '3d';
  solid.visible = ui.view !== '2d';
  solid.el.hidden = !solid.visible;
  if (shown !== ui.step) {
    shown = ui.step;
    $('panel').replaceChildren(all[ui.step].el);
    $('panel').scrollTop = 0;
  }
  if (ui.step === 1 || doc) all[ui.step].sync();
  tools.sync();
  options.sync();
  flat.update();
  if (doc) { compute(); solid.draw(); }
  if (doc !== savedDoc) {
    savedDoc = doc;
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      if (store.doc) rememberPrinter(store.doc.settings);
      autosave(store.doc).catch(() => { /* 保存できない設定のブラウザーでも作業は続けられる */ }); }, 700);
  }
};
store.on(render);
addEventListener('resize', () => store.emit());

// ---- ファイルを開く ----
const open = async (f: File | undefined) => {
  if (!f) return;
  try { await openFile(f); } catch (e) { report(e); }
};
const file = $('file') as HTMLInputElement;
file.addEventListener('change', () => { void open(file.files?.[0]); file.value = ''; });
let depth = 0;
addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { depth++; $('drop').hidden = false; } });
addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; $('drop').hidden = true; } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); depth = 0; $('drop').hidden = true; void open(e.dataTransfer?.files[0]); });

// ---- キーボード ----
addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement;
  const typing = t.matches('input:not([type=range]):not([type=checkbox]), select, textarea');
  const k = e.key.toLowerCase(), cmd = e.ctrlKey || e.metaKey;
  if (cmd && k === 's') { e.preventDefault(); saveProject(); return; }
  if (cmd && k === 'o') { e.preventDefault(); pickFile(); return; }
  if (typing) return;
  if (cmd && k === 'z') { e.preventDefault(); if (e.shiftKey) store.redo(); else store.undo(); return; }
  if (cmd && k === 'y') { e.preventDefault(); store.redo(); return; }
  if (store.ui.step !== 2 || !store.doc) return;
  if (cmd && k === 'd') { e.preventDefault(); duplicate(); return; }
  if (cmd || e.altKey) return;
  if (k === 'delete' || k === 'backspace') { e.preventDefault(); removeSelected(); return; }
  if (k === 'escape') { store.setUi({ selection: [] }); return; }
  if (k === '[' || k === ']') { store.setUi({ brush: Math.min(40, Math.max(0.5, store.ui.brush + (k === ']' ? 1 : -1))) }); return; }
  const tool = toolKeys.get(k);
  if (tool) { store.setUi({ tool }); return; }
  if (k.startsWith('arrow') && store.ui.selection.length && !t.matches('[role=radio], input')) {
    e.preventDefault();
    const s = e.shiftKey ? 25 : 3, dx = k === 'arrowleft' ? -s : k === 'arrowright' ? s : 0, dy = k === 'arrowup' ? -s : k === 'arrowdown' ? s : 0;
    const d = store.doc, sel = new Set(store.ui.selection);
    store.commit({ ...d, shapes: d.shapes.map((q) => (sel.has(q.id) ? { ...q, rings: q.rings.map((r) => r.map((v, i) => v + (i % 2 ? dy : dx))) } : q)) }, 'nudge');
  }
});

render();
restore().then((d) => {
  if (!d || store.doc) return;
  store.open(d);
  store.setUi({ step: 2, view: wide() ? 'both' : '2d' });
  toast('前回の続きを開きました。', { label: '新しく始める', run: () => { store.open(null); store.setUi({ step: 1, view: '2d' }); } }, 8000);
}).catch(() => { /* 初めて使うとき、または保存できない設定のとき */ });
