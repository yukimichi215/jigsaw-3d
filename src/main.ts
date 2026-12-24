import type { BuildResult, Doc } from './core/types.ts';
import { h, icon, toast } from './ui/dom.ts';
import { shiftShape } from './ui/edit.ts';
import { engine, keepCut } from './ui/engine.ts';
import { autosave, openFile, rememberPrinter, restore, wide } from './ui/files.ts';
import { compare, duplicate, go, panels, pickFile, removeSelected, report, saveProject, startDrawing, toolbar, toolKeys, toolOptions } from './ui/panels.ts';
import { Stage2D } from './ui/stage2d.ts';
import { Stage3D } from './ui/stage3d.ts';
import { store, type Step, type View } from './ui/store.ts';

// ほかのサイトの中に埋め込まれたときは使わせない（だまして押させる仕掛けを防ぐ）。
// 公開先では frame-ancestors のヘッダーを付けられないので、画面の側で止める
if (self !== top) {
  document.body.replaceChildren(h('p', { class: 'framed' }, h('a', { href: location.href, target: '_blank', rel: 'noopener noreferrer' }, 'ジグソー工房を新しいタブで開く')));
  throw new Error('埋め込みでは動かしません');
}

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
// 開く、保存する、は言葉で選べるように、1つのボタンにまとめる
const item = (name: string, label: string, run: () => void) => h('button', { type: 'button', onclick: () => { fileMenu(false); run(); } }, icon(name), label);
const look = item('copy', '元の絵と見くらべる', compare);
const save = item('save', '作業ファイルを保存', saveProject);
const list = h('div', { class: 'file-list', hidden: true }, item('folder', '絵や作業ファイルを開く', pickFile), save, look);
const fileBtn = h('button', { type: 'button', class: 'file-btn', 'aria-expanded': 'false', onclick: () => fileMenu(!!list.hidden) }, 'ファイル');
const fileMenu = (on: boolean) => { list.hidden = !on; look.hidden = !store.doc?.source; fileBtn.setAttribute('aria-expanded', String(on)); };
addEventListener('pointerdown', (e) => { if (!list.hidden && !(e.target as Element).closest('.file-menu')) fileMenu(false); });
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !list.hidden) { fileMenu(false); fileBtn.focus(); } });
$('menu').append(undo, redo, h('div', { class: 'file-menu' }, fileBtn, list));

const VIEWS: [View, string][] = [['2d', '平面'], ['both', '両方'], ['3d', '立体']];
const viewBtns = VIEWS.map(([v, t]) => h('button', { type: 'button', onclick: () => store.setUi({ view: v }) }, t));
const views = h('div', { class: 'views', role: 'group', 'aria-label': '表示の切り替え' }, ...viewBtns);
const MODES: ['puzzle' | 'plates', string][] = [['puzzle', '組み立てた形'], ['plates', '印刷台に並べた形']];
const modeBtns = MODES.map(([m, t]) => h('button', { type: 'button', onclick: () => { mode = m; store.setUi({ view: store.ui.view === '2d' ? '3d' : store.ui.view }); } }, t));
const modes = h('div', { class: 'views', role: 'group', 'aria-label': '立体の見せ方' }, ...modeBtns);
const drawBtn = h('button', { type: 'button', class: 'draw-btn', onclick: () => startDrawing() }, icon('brush'), '絵を描く、塗る');

const busyText = h('span', { role: 'status' }), bar = h('i');
const busyBtn = h('button', { type: 'button' });
const busy = h('div', { class: 'busy-mark', hidden: true }, h('div', {}, busyText, busyBtn), bar);
const stage = $('stage');
stage.append(flat.el, solid.el, tools.el, options.el, drawBtn, h('div', { class: 'view-box' }, modes, views), busy, $('toast'));
flat.topInset = () => (options.el.hidden || solid.visible && !wide() ? 0 : options.el.offsetTop + options.el.offsetHeight);
const JOBS: Record<string, string> = {
  normalize: '絵を読み取っています', reduce: '似た色をまとめています', layout: 'ピースに分けています', build: '立体を作っています',
  inspect: 'データを検査しています', export: '保存するファイルを作っています', plates: '印刷台に並べています',
};
let busyTimer = 0, working = false;
/** 進み具合と中止ボタン。中止したあとは、やり直しのボタンに変わる */
const showBusy = (label: string, ratio: number | null) => {
  busyText.textContent = ratio === null ? label : `${label} ${Math.round(ratio * 100)}%`;
  bar.style.width = `${(ratio ?? 0) * 100}%`;
};
const syncBusy = () => {
  const halted = !!store.doc && store.halted === store.doc;
  busyBtn.textContent = working ? '中止' : 'もう一度計算';
  if (working) return;
  clearTimeout(busyTimer);
  busyTimer = 0;
  busy.hidden = !halted;
  if (halted) showBusy('計算を中止しました', null);
};
engine.onBusy = (op) => {
  working = !!op;
  if (op) {
    showBusy(JOBS[op] ?? '計算しています', null);
    if (busy.hidden && !busyTimer) busyTimer = window.setTimeout(() => { busy.hidden = false; }, 350);
  }
  syncBusy();
};
engine.onProgress = showBusy;
busyBtn.addEventListener('click', () => {
  if (working) {
    const ops = engine.cancel();
    if (ops.some((o) => ['layout', 'build', 'inspect', 'plates'].includes(o))) store.halted = store.doc;
  } else { store.halted = laidOut = building = null; }
  store.emit();
});

const saveView = {
  mark: (list: number[]) => { flat.highlight = list; mode = 'puzzle'; store.setUi({ view: wide() ? store.ui.view : '3d' }); solid.setMode('puzzle', null); solid.markPieces(list); },
};
const all = panels(saveView);
let shown: Step | null = null;

// ---- 計算の流れ：平面の分割 → 立体 ----
let laidOut: Doc | null = null, built: { doc: Doc; r: BuildResult } | null = null, building: Doc | null = null;
let layoutTimer = 0, buildTimer = 0, saveTimer = 0, savedDoc: Doc | null = null;
/** 形に関わる部分が同じなら、立体を作り直さない（色だけ・名前だけの変更など） */
const sameSolid = (a: Doc, b: Doc) => a === b || (a.shapes === b.shapes && shapeKey(a) === shapeKey(b));
const shapeKey = (d: Doc) => {
  const { baseHex: _, bedW: _w, bedD: _d, lockRatio: _l, ratio: _r, ...s } = d.settings;
  return JSON.stringify([d.colors.map((c) => [c.id, c.height]), s, d.artW, d.artH, d.cut?.id]);
};
let platesFor: Doc | null = null;

let session = 0;
const compute = () => {
  const d = store.doc;
  if (!d) return;
  if (session !== store.session) { session = store.session; built = building = laidOut = null; solid.clear(); }
  if (store.halted === d) return;
  store.halted = null;
  if (d !== laidOut) {
    const same = laidOut && sameSolid(laidOut, d) && store.layout;
    laidOut = d;
    if (!same) {
      clearTimeout(layoutTimer);
      layoutTimer = window.setTimeout(async () => {
        const at = store.session;
        try {
          const l = await engine.layout(d);
          if (store.session !== at || store.doc !== d && !(store.doc && sameSolid(store.doc, d))) return;
          store.layout = l;
          if (store.doc) keepCut(store.doc, l.cut, store.doc === d || store.doc.cut?.id === d.cut?.id);
          savedDoc = null;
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
  // 使えないあいだは出さない
  undo.style.visibility = store.canUndo ? '' : 'hidden';
  redo.style.visibility = store.canRedo ? '' : 'hidden';
  save.disabled = !doc;
  views.hidden = !doc;
  modes.hidden = ui.step !== 4;
  modeBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(ui.view !== '2d' && MODES[i][0] === mode)));
  drawBtn.hidden = ui.step !== 2 || ui.drawing;
  document.title = doc ? `${doc.name} - ジグソー工房` : 'ジグソー工房 - SVGから3Dプリント用パズルを作る';
  viewBtns.forEach((b, i) => { b.setAttribute('aria-pressed', String(VIEWS[i][0] === ui.view)); b.hidden = VIEWS[i][0] === 'both' && !wide(); });
  stage.className = `${ui.view === 'both' ? 'both ' : ''}step${ui.step}`;
  flat.el.hidden = ui.view === '3d';
  solid.visible = ui.view !== '2d';
  solid.el.hidden = !solid.visible;
  if (shown !== ui.step) {
    shown = ui.step;
    $('panel').replaceChildren(all[ui.step].el, all[ui.step].foot);
    all[ui.step].el.scrollTop = 0;
  }
  if (ui.step === 1 || doc) all[ui.step].sync();
  tools.sync();
  options.sync();
  flat.update();
  if (doc) { compute(); solid.draw(); }
  solid.note = doc && store.halted === doc ? '計算を中止したので、立体はまだありません。上の「もう一度計算」を押すと続けます。' : '立体を作っています';
  solid.stale = !!doc && !!built && !sameSolid(built.doc, doc);
  syncBusy();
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
  if (k === 'escape') { store.setUi(store.ui.selection.length ? { selection: [] } : { drawing: false }); return; }
  if (k === '[' || k === ']') { store.setUi({ brush: Math.min(40, Math.max(0.5, store.ui.brush + (k === ']' ? 1 : -1))) }); return; }
  const tool = toolKeys.get(k);
  if (tool) { store.setUi({ tool, drawing: true }); return; }
  if (k.startsWith('arrow') && store.ui.selection.length && !t.matches('[role=radio], input')) {
    e.preventDefault();
    const s = e.shiftKey ? 25 : 3, dx = k === 'arrowleft' ? -s : k === 'arrowright' ? s : 0, dy = k === 'arrowup' ? -s : k === 'arrowdown' ? s : 0;
    const d = store.doc, sel = new Set(store.ui.selection);
    store.commit({ ...d, shapes: d.shapes.map((q) => (sel.has(q.id) ? shiftShape(q, [1, 0, 0, 1, dx, dy]) : q)) }, 'nudge');
  }
});

render();
restore().then((d) => {
  if (!d || store.doc) return;
  store.open(d);
  store.setUi({ step: 2, view: wide() ? 'both' : '2d' });
  toast('前回の続きを開きました。', { label: '新しく始める', run: () => { store.open(null); store.setUi({ step: 1, view: '2d' }); } }, 8000);
}).catch(() => { /* 初めて使うとき、または保存できない設定のとき */ });
