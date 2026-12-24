/** 閉じた輪郭。[x0,y0,x1,y1,...] の並び */
export type Ring = number[];
export type FillRule = 'nonzero' | 'evenodd';

/** 絵を構成する図形。後ろにあるものほど手前に重なる */
export interface Shape {
  id: number;
  rings: Ring[];
  rule: FillRule;
  /** 色の番号。null は消しゴム（土台が見える） */
  color: number | null;
  /** 取り込み時だけ使う切り抜き。整形後はなくなる */
  clips?: { rings: Ring[]; rule: FillRule }[];
  /** 文字として置いた図形は、あとで打ち直せるように元の文字を覚えておく */
  text?: { value: string; font: string; bold: boolean; mat: [number, number, number, number, number, number] };
}

export interface Color {
  id: number;
  hex: string;
  /** 土台の上面からの高さ(mm)。負の値は彫り込み */
  height: number;
}

export type BoardShape = 'rect' | 'round' | 'ellipse' | 'hex' | 'heart' | 'silhouette';
export type CutLayout = 'grid' | 'random';
export type TabStyle = 'classic' | 'angular' | 'wave';

export interface Settings {
  board: BoardShape;
  /** 完成サイズ(mm) */
  width: number;
  height: number;
  lockRatio: boolean;
  /** 比を保つときの、横÷縦 */
  ratio: number;
  /** 絵のまわりの余白(mm) */
  margin: number;
  fit: 'contain' | 'cover';
  /** 土台の厚み(mm) */
  base: number;
  baseHex: string;
  layout: CutLayout;
  tab: TabStyle;
  count: number;
  seed: number;
  /** 出っぱりの大きさ 0.6〜1.4 */
  tabSize: number;
  /** 不ぞろいさ 0〜1 */
  jitter: number;
  /** 絵の線に沿わないように、分割線の位置を選ぶ。これがなかったころの作業ファイルでは false にして、同じ分け方を保つ */
  dodge: boolean;
  /** となり合うピースの間のすき間(mm) */
  gap: number;
  /** 印刷の1層の厚み(mm) */
  layer: number;
  nozzle: number;
  /** 底面のふちを引っ込める量(mm) */
  foot: number;
  /** 細い線をノズル幅まで太らせる */
  thicken: boolean;
  numbers: boolean;
  tray: boolean;
  trayWall: number;
  trayGuide: boolean;
  bedW: number;
  bedD: number;
}

/** 決めた分け方。設定を少し変えても切れ目が動かないように、作業といっしょに覚えておく。長さはmm */
export interface SavedCut {
  /** 中身から作る印 */
  id: string;
  /** 分け方を決めたときの、個数や形などの設定。違う設定では使わない */
  key: string;
  /** 絵の形の印 */
  art: string;
  /** そのときの、絵の置き場所と板の大きさ */
  scale: number; ox: number; oy: number; w: number; h: number;
  gap: number;
  /** 折れやすいピースの数 */
  weak: number;
  /** 角の位置（x, y の繰り返し） */
  verts: number[];
  /** ピースごとの、角の番号 */
  cells: number[][];
  /** 分割線ごとの [角, 角, 出っぱりの幅, 位置, 曲がり方, 向き] */
  edges: number[][];
  /** 角と分割線のそばに、絵の線がどれだけあったか */
  near: number[]; cost: number[];
}

export interface Doc {
  name: string;
  artW: number;
  artH: number;
  shapes: Shape[];
  colors: Color[];
  settings: Settings;
  /** 計算が終わったあとに付く */
  cut?: SavedCut;
  /** 取り込んだ絵で、元の絵との見くらべが必要なわけ。見くらべが済んだら消す */
  doubt?: Doubt;
  /** SVGの取り込みで、置き換えたり省いたりしたことの説明。doubt が swap のときに見せる */
  told?: string[];
  /** 取り込む前の絵の画像（data: の文字列）。見くらべるときだけに使う */
  source?: string;
}

/** differs＝元の画像と違う所がある、thin＝とても細い線がある、small＝画素が足りない画像、rough＝写真や色の多い絵など、細部を省いて置き換えた、swap＝SVGの一部を置き換えた */
export type Doubt = 'differs' | 'thin' | 'small' | 'rough' | 'swap';

/** 平面での分割結果。単位はmm、yは下向き */
export interface LayoutResult {
  board: Ring[];
  pieces: Ring[][];
  /** 絵の座標からmmへの変換 */
  scale: number;
  ox: number;
  oy: number;
  width: number;
  height: number;
  /** 使った分け方。作業に覚えておく。計算が届く前の仮の置き場所にはない */
  cut?: SavedCut;
}

export interface Part {
  /** 色の番号。-1 は土台 */
  color: number;
  /** 三角形ごとに9個の数 */
  pos: Float32Array;
}

export interface PieceModel {
  parts: Part[];
  cx: number;
  cy: number;
  /** [minX, minY, maxX, maxY] */
  box: [number, number, number, number];
}

export interface BuildResult {
  pieces: PieceModel[];
  tray: PieceModel | null;
  width: number;
  height: number;
  top: number;
}

export type Level = 'ok' | 'warn' | 'bad';
export interface Check {
  level: Level;
  title: string;
  detail: string;
  /** 該当するピースの番号（0始まり） */
  pieces?: number[];
  /** その場で直せるときの直し方 */
  fixes?: { label: string; kind: 'snap' | 'shrink' | 'no-tray'; scale?: number }[];
}

export interface Inspection {
  checks: Check[];
  pieceCount: number;
  plates: number;
  volume: number;
  trayVolume: number;
  /** 中身15%で印刷したときの重さの目安(g) */
  grams: number;
  trayGrams: number;
  size: [number, number, number];
  minPiece: number;
  /** 使う色の数（土台を含む。同じ色は1つと数える） */
  colors: number;
  /** 色替え印刷の手順。できない場合は null */
  swaps: { start: string; steps: { z: number; layer: number; hex: string }[] } | null;
}

export type ExportKind = 'stl-plates' | 'stl-assembled' | 'stl-pieces' | 'stl-colors' | '3mf-prusa' | '3mf-bambu' | 'stl-tray' | 'stl-fit';
export interface ExportFile {
  name: string;
  data: Uint8Array<ArrayBuffer>;
  mime: string;
}

export const DEFAULTS: Settings = {
  board: 'round', width: 150, height: 150, lockRatio: true, ratio: 1, margin: 5, fit: 'contain',
  base: 3, baseHex: '#f4f1e8',
  layout: 'grid', tab: 'classic', count: 24, seed: 1, tabSize: 1, jitter: 0.5, dodge: true,
  gap: 0.2, layer: 0.2, nozzle: 0.4, foot: 0.15, thicken: true, numbers: false,
  tray: true, trayWall: 4, trayGuide: false, bedW: 220, bedD: 220,
};
