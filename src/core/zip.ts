const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
export const crc32 = (d: Uint8Array) => {
  let c = 0xffffffff;
  for (let i = 0; i < d.length; i++) c = TABLE[(c ^ d[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const deflate = async (d: Uint8Array<ArrayBuffer>) => {
  const s = new Blob([d]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(s).arrayBuffer());
};

/** 複数のファイルを1つのZIPにまとめる */
export const zip = async (files: { name: string; data: Uint8Array<ArrayBuffer> }[]): Promise<Uint8Array<ArrayBuffer>> => {
  const parts: Uint8Array[] = [], dir: Uint8Array[] = [];
  let at = 0;
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const f of files) {
    const name = new TextEncoder().encode(f.name), body = await deflate(f.data);
    const head = new DataView(new ArrayBuffer(26));
    head.setUint16(0, 20, true);
    head.setUint16(2, 0x0800, true); // 名前はUTF-8
    head.setUint16(4, 8, true);
    head.setUint16(6, time, true);
    head.setUint16(8, date, true);
    head.setUint32(10, crc32(f.data), true);
    head.setUint32(14, body.length, true);
    head.setUint32(18, f.data.length, true);
    head.setUint16(22, name.length, true);
    const h = new Uint8Array(head.buffer);
    parts.push(Uint8Array.of(0x50, 0x4b, 3, 4), h, name, body);
    const tail = new DataView(new ArrayBuffer(14));
    tail.setUint32(10, at, true);
    dir.push(Uint8Array.of(0x50, 0x4b, 1, 2, 20, 0), h, new Uint8Array(tail.buffer), name);
    at += 30 + name.length + body.length;
  }
  const size = dir.reduce((s, d) => s + d.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, at, true);
  const all = [...parts, ...dir, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((s, d) => s + d.length, 0));
  let o = 0;
  for (const p of all) { out.set(p, o); o += p.length; }
  return out;
};
