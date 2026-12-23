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

export interface ColoredItem { name: string; parts: { mesh: Mesh; color: number }[]; dx: number; dy: number }

/** 3MF。ピースを部品のまとまりとして持ち、部品ごとに色が付く */
export const threeMF = async (items: ColoredItem[], colors: { name: string; hex: string }[], title: string) => {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
    // XMLに書けない制御文字を除く
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  const f = (v: number) => String(+v.toFixed(5));
  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="ja" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
    `<metadata name="Title">${esc(title)}</metadata><metadata name="Application">jigsaw-3d</metadata><resources><basematerials id="1">`,
    ...colors.map((c) => `<base name="${esc(c.name)}" displaycolor="${c.hex.toUpperCase()}FF"/>`),
    '</basematerials>',
  ];
  let id = 2;
  const build: string[] = [];
  for (const it of items) {
    const ids: number[] = [];
    for (const { mesh, color } of it.parts) {
      const s: string[] = [`<object id="${id}" type="model" name="${esc(`${it.name} ${colors[color].name}`)}" pid="1" pindex="${color}"><mesh><vertices>`];
      for (let i = 0; i < mesh.verts.length; i += 3) s.push(`<vertex x="${f(mesh.verts[i])}" y="${f(mesh.verts[i + 1])}" z="${f(mesh.verts[i + 2])}"/>`);
      s.push('</vertices><triangles>');
      for (let i = 0; i < mesh.tris.length; i += 3) s.push(`<triangle v1="${mesh.tris[i]}" v2="${mesh.tris[i + 1]}" v3="${mesh.tris[i + 2]}"/>`);
      s.push('</triangles></mesh></object>');
      out.push(s.join(''));
      ids.push(id++);
    }
    out.push(`<object id="${id}" type="model" name="${esc(it.name)}"><components>${ids.map((i) => `<component objectid="${i}"/>`).join('')}</components></object>`);
    build.push(`<item objectid="${id++}" transform="1 0 0 0 1 0 0 0 1 ${f(it.dx)} ${f(it.dy)} 0"/>`);
  }
  out.push(`</resources><build>${build.join('')}</build></model>`);
  const enc = (s: string) => new TextEncoder().encode(s);
  return zip([
    { name: '[Content_Types].xml', data: enc('<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>') },
    { name: '_rels/.rels', data: enc('<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>') },
    { name: '3D/3dmodel.model', data: enc(out.join('\n')) },
  ]);
};

/** 書き出すSTLを読み直して検査する。戻り値は、閉じていない辺とつぶれた三角形の数 */
export const auditStl = (d: Uint8Array): { open: number; flat: number; tris: number } => {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength), n = v.getUint32(80, true);
  const ids = new Map<string, number>(), edges = new Map<number, number>();
  let flat = 0;
  const M = 67108864;
  for (let t = 0; t < n; t++) {
    const id: number[] = [];
    for (let k = 0; k < 3; k++) {
      const o = 84 + t * 50 + 12 + 12 * k;
      const key = `${v.getFloat32(o, true)},${v.getFloat32(o + 4, true)},${v.getFloat32(o + 8, true)}`;
      let i = ids.get(key);
      if (i === undefined) ids.set(key, (i = ids.size));
      id.push(i);
    }
    if (id[0] === id[1] || id[1] === id[2] || id[0] === id[2]) { flat++; continue; }
    for (let k = 0; k < 3; k++) {
      const a = id[k], b = id[(k + 1) % 3], key = a < b ? a * M + b : b * M + a;
      edges.set(key, (edges.get(key) ?? 0) + (a < b ? 1 : -1));
    }
  }
  let open = 0;
  for (const c of edges.values()) if (c) open++;
  return { open, flat, tris: n };
};
