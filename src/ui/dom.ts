type Child = Node | string | null | undefined | false;
type Props = Record<string, unknown>;

/** 画面の部品を作る短い書き方。文字は必ず文字として入れる（HTMLとして解釈しない） */
export const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...kids: Child[]): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') e.className = v as string;
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  e.append(...kids.filter((c): c is Node | string => !!c));
  return e;
};
const NS = 'http://www.w3.org/2000/svg';
export const s = <K extends keyof SVGElementTagNameMap>(tag: K, props: Props = {}, ...kids: Node[]): SVGElementTagNameMap[K] => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(props)) if (v !== undefined && v !== null) e.setAttribute(k, String(v));
  e.append(...kids);
  return e;
};

const ICONS: Record<string, string> = {
  select: 'M5 3l13 8-6 1.5L9 19z',
  fill: 'M10 3l8 8-7 7a2 2 0 01-3 0l-5-5a2 2 0 010-3zM4 11h13M20 14c1.5 2 2 3 2 4a2 2 0 01-4 0c0-1 .5-2 2-4z',
  brush: 'M20 3c-5 2-9 6-11 10l2 2c4-2 8-6 10-11zM8 14c-3 0-3 3-5 5 3 1.5 7 .5 7-3z',
  erase: 'M9 19l-5-5a1.5 1.5 0 010-2l8-8a1.5 1.5 0 012 0l6 6a1.5 1.5 0 010 2l-7 7zM8 8l8 8M9 19h11',
  rect: 'M4 6h16v12H4z',
  ellipse: 'M12 5c5 0 9 3 9 7s-4 7-9 7-9-3-9-7 4-7 9-7z',
  text: 'M5 5h14v3M12 5v14M9 19h6M5 5v3',
  undo: 'M8 5L4 9l4 4M4 9h10a5 5 0 010 10H9',
  redo: 'M16 5l4 4-4 4M20 9H10a5 5 0 000 10h5',
  up: 'M12 19V6M6 11l6-6 6 6', down: 'M12 5v13M6 13l6 6 6-6',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10 11v5M14 11v5',
  copy: 'M8 8h12v12H8zM16 8V4H4v12h4',
  plus: 'M12 5v14M5 12h14', minus: 'M5 12h14',
  fit: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5',
  dice: 'M4 4h16v16H4zM8 8h.01M16 16h.01M16 8h.01M8 16h.01M12 12h.01',
  ok: 'M5 13l4 4L19 7', warn: 'M12 4l9 16H3zM12 10v4M12 17v.01', bad: 'M6 6l12 12M18 6L6 18',
  folder: 'M3 6h6l2 3h10v10H3z',
  file: 'M6 3h8l4 4v14H6zM14 3v4h4', pencil: 'M4 20l1-5L16 4l4 4L9 19zM13 7l4 4', menu: 'M5 7h14M5 12h14M5 17h14', save: 'M12 4v11M7 11l5 5 5-5M5 20h14',
  merge: 'M4 5c6 0 6 7 9 7h7M4 19c6 0 6-7 9-7M17 9l3 3-3 3',
};
export const icon = (name: string, size = 20) => s('svg', {
  viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8,
  'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'icon',
}, s('path', { d: ICONS[name] ?? '' }));

let toastTimer = 0;
/** 画面の下のお知らせ。ms を0にすると、閉じるまで残る */
export const toast = (msg: string, action?: { label: string; run: () => void }, ms = 5000) => {
  if (!ms) action ??= { label: '閉じる', run: () => { /* 閉じるだけ */ } };
  const el = document.getElementById('toast')!;
  el.replaceChildren(h('span', {}, msg), action ? h('button', { type: 'button', onclick: () => { el.hidden = true; action.run(); } }, action.label) : '');
  el.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = window.setTimeout(() => { el.hidden = true; }, ms);
};

/** 残っているお知らせを消す */
export const hush = () => { clearTimeout(toastTimer); document.getElementById('toast')!.hidden = true; };

export const download = (name: string, data: BlobPart, mime: string) => {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
};
