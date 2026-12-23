import { zip } from './zip.ts';

/** 頂点を共有する三角形メッシュ */
export interface Mesh { verts: Float32Array; tris: Uint32Array }
export interface Placed { mesh: Mesh; dx: number; dy: number }

/** STL（バイナリー形式、単位はmm） */
export const stl = (items: Placed[]): Uint8Array<ArrayBuffer> => {
  const n = items.reduce((s, i) => s + i.mesh.tris.length / 3, 0);
  const buf = new ArrayBuffer(84 + n * 50), v = new DataView(buf);
  new Uint8Array(buf).set(new TextEncoder().encode('jigsaw-3d binary STL, unit: mm'));
  v.setUint32(80, n, true);
  let o = 84;
  const p = new Float32Array(9);
  for (const { mesh: { verts, tris }, dx, dy } of items) for (let t = 0; t < tris.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const i = tris[t + k] * 3;
      p[3 * k] = verts[i] + dx; p[3 * k + 1] = verts[i + 1] + dy; p[3 * k + 2] = verts[i + 2];
    }
    const ax = p[3] - p[0], ay = p[4] - p[1], az = p[5] - p[2], bx = p[6] - p[0], by = p[7] - p[1], bz = p[8] - p[2];
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx, l = Math.hypot(nx, ny, nz) || 1;
    v.setFloat32(o, nx / l, true); v.setFloat32(o + 4, ny / l, true); v.setFloat32(o + 8, nz / l, true);
    for (let k = 0; k < 9; k++) v.setFloat32(o + 12 + 4 * k, p[k], true);
    o += 50;
  }
  return new Uint8Array(buf);
};

export interface ColoredItem { name: string; parts: { mesh: Mesh; color: number }[]; dx: number; dy: number; turn?: boolean }

const TYPES = '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Default Extension="config" ContentType="text/xml"/></Types>';
const RELS = '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>';

/**
 * 色つきの3MF。部品の持ち方がソフトによってちがうため、2種類を作り分ける。
 * prusa：1ピースを1つの形にまとめ、どの三角形がどの色かを設定ファイルで伝える。
 * bambu：1ピースを、色ごとの部品を持つ1つのまとまりとして書く。
 */
export const threeMF = async (items: ColoredItem[], colors: { name: string; hex: string }[], title: string, flavor: 'prusa' | 'bambu') => {
  const esc = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const f = (v: number) => String(+v.toFixed(5));
  // 版の番号がないと、PrusaSlicerは古い形式とみなし、色の部品をピースの置き場所に動かさない
  const prusa = flavor === 'prusa';
  const out: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="ja" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"${prusa ? ' xmlns:slic3rpe="http://schemas.slic3r.org/3mf/2017/06"' : ''}>`,
    `${prusa ? '<metadata name="slic3rpe:Version3mf">1</metadata>' : ''}<metadata name="Title">${esc(title)}</metadata><metadata name="Application">jigsaw-3d</metadata><resources><basematerials id="1">`,
    ...colors.map((c) => `<base name="${esc(c.name)}" displaycolor="${c.hex.toUpperCase()}FF"/>`),
    '</basematerials>',
  ];
  const build: string[] = [], conf: string[] = [];
  const meta = (type: string, key: string, value: string | number) => `<metadata${type && ` type="${type}"`} key="${key}" value="${esc(String(value))}"/>`;
  let id = 2;
  const mesh = (parts: ColoredItem['parts'], name: string) => {
    const s = [`<object id="${id}" type="model" name="${esc(name)}" pid="1" pindex="${parts[0].color}"><mesh><vertices>`], t: string[] = [];
    let base = 0;
    for (const { mesh: m, color } of parts) {
      for (let i = 0; i < m.verts.length; i += 3) s.push(`<vertex x="${f(m.verts[i])}" y="${f(m.verts[i + 1])}" z="${f(m.verts[i + 2])}"/>`);
      for (let i = 0; i < m.tris.length; i += 3) t.push(`<triangle v1="${m.tris[i] + base}" v2="${m.tris[i + 1] + base}" v3="${m.tris[i + 2] + base}" pid="1" p1="${color}"/>`);
      base += m.verts.length / 3;
    }
    out.push([...s, '</vertices><triangles>', ...t, '</triangles></mesh></object>'].join(''));
    return id++;
  };
  for (const it of items) {
    const partName = (c: number) => `${colors[c].name} ${colors[c].hex}`;
    let top: number;
    if (flavor === 'prusa') {
      top = mesh(it.parts, it.name);
      let n = 0;
      conf.push(`<object id="${top}" instances_count="1">${meta('object', 'name', it.name)}${meta('object', 'extruder', it.parts[0].color + 1)}`,
        ...it.parts.map((p) => {
          const first = n, count = p.mesh.tris.length / 3;
          n += count;
          return `<volume firstid="${first}" lastid="${n - 1}">${meta('volume', 'name', partName(p.color))}${meta('volume', 'volume_type', 'ModelPart')}${meta('volume', 'extruder', p.color + 1)}</volume>`;
        }), '</object>');
    } else {
      const ids = it.parts.map((p) => mesh([p], `${it.name} ${partName(p.color)}`));
      top = id++;
      out.push(`<object id="${top}" type="model" name="${esc(it.name)}"><components>${ids.map((i) => `<component objectid="${i}"/>`).join('')}</components></object>`);
      conf.push(`<object id="${top}">${meta('', 'name', it.name)}${meta('', 'extruder', it.parts[0].color + 1)}`,
        ...it.parts.map((p, i) => `<part id="${ids[i]}" subtype="normal_part">${meta('', 'name', partName(p.color))}${meta('', 'extruder', p.color + 1)}</part>`), '</object>');
    }
    build.push(`<item objectid="${top}" transform="${it.turn ? '0 1 0 -1 0 0' : '1 0 0 0 1 0'} 0 0 1 ${f(it.dx)} ${f(it.dy)} 0"/>`);
  }
  out.push(`</resources><build>${build.join('')}</build></model>`);
  const enc = (s: string) => new TextEncoder().encode(s);
  return zip([
    { name: '[Content_Types].xml', data: enc(TYPES) },
    { name: '_rels/.rels', data: enc(RELS) },
    { name: '3D/3dmodel.model', data: enc(out.join('\n')) },
    { name: flavor === 'prusa' ? 'Metadata/Slic3r_PE_model.config' : 'Metadata/model_settings.config', data: enc(`<?xml version="1.0" encoding="UTF-8"?>\n<config>\n${conf.join('\n')}\n</config>`) },
  ]);
};

export interface Audit {
  /** 「ちょうど2枚の面が、逆向きに共有する」になっていない辺の数 */
  open: number;
  /** つぶれた三角形の数 */
  flat: number;
  tris: number;
  /** つながった塊の数と、体積がほぼ0の塊の数 */
  shells: number;
  empty: number;
}

/** 書き出すSTLを読み直して検査する */
export const auditStl = (d: Uint8Array): Audit => {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength), n = v.getUint32(80, true);
  // 座標から頂点番号を引く表。文字列を使うより数倍速い
  const cap = 2 ** Math.ceil(Math.log2(Math.max(64, n * 3))), slots = new Int32Array(cap).fill(-1), bits = new DataView(new ArrayBuffer(4));
  const vertex = (x: number, y: number, z: number): number => {
    let h = 0;
    for (const q of [x, y, z]) { bits.setFloat32(0, q + 0); h = Math.imul(h ^ bits.getUint32(0), 0x9e3779b1); h ^= h >>> 15; }
    for (let k = h & (cap - 1); ; k = (k + 1) & (cap - 1)) {
      const i = slots[k];
      if (i < 0) { slots[k] = pos.length / 3; link.push(slots[k]); pos.push(x, y, z); return slots[k]; }
      if (pos[3 * i] === x && pos[3 * i + 1] === y && pos[3 * i + 2] === z) return i;
    }
  };
  const edges = new Map<number, number>(), pos: number[] = [], link: number[] = [], tri: number[] = [];
  const root = (i: number): number => { while (link[i] !== i) i = link[i] = link[link[i]]; return i; };
  let flat = 0, broken = 0;
  const M = 67108864;
  for (let t = 0; t < n; t++) {
    const id: number[] = [];
    for (let k = 0; k < 3; k++) {
      const o = 84 + t * 50 + 12 + 12 * k, x = v.getFloat32(o, true), y = v.getFloat32(o + 4, true), z = v.getFloat32(o + 8, true);
      if (Number.isFinite(x + y + z)) id.push(vertex(x, y, z));
    }
    // 数になっていない座標があれば、壊れたデータとして数える
    if (id.length < 3) { broken++; continue; }
    if (id[0] === id[1] || id[1] === id[2] || id[0] === id[2]) { flat++; continue; }
    tri.push(...id);
    link[root(id[0])] = root(id[1]);
    link[root(id[1])] = root(id[2]);
    for (let k = 0; k < 3; k++) {
      // 前向きは1、後ろ向きは1000として数える。正しい辺は必ず1001になる
      const a = id[k], b = id[(k + 1) % 3], key = a < b ? a * M + b : b * M + a;
      edges.set(key, (edges.get(key) ?? 0) + (a < b ? 1 : 1000));
    }
  }
  let open = broken;
  for (const c of edges.values()) if (c !== 1001) open++;
  const vol = new Map<number, number>();
  for (let i = 0; i < tri.length; i += 3) {
    const r = root(tri[i]), o = 3 * r, p = (k: number, c: number) => pos[3 * tri[i + k] + c] - pos[o + c];
    vol.set(r, (vol.get(r) ?? 0) + (p(0, 0) * (p(1, 1) * p(2, 2) - p(1, 2) * p(2, 1)) - p(0, 1) * (p(1, 0) * p(2, 2) - p(1, 2) * p(2, 0)) + p(0, 2) * (p(1, 0) * p(2, 1) - p(1, 1) * p(2, 0))) / 6);
  }
  return { open, flat, tris: n, shells: vol.size, empty: [...vol.values()].filter((q) => q < 0.01).length };
};
