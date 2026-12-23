// 使っているライブラリの安全確認。npm run verify で実行する。
//  1) package-lock.json の全パッケージについて、npm公式の電子署名と中身の指紋を照合
//  2) OSV（公開の脆弱性・マルウェア情報）に該当がないか照会
//  3) vendor/ に取り込んだファイルの指紋を照合
// 送るのはパッケージ名と版だけで、利用者や作業内容の情報は送らない。
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const get = async (url, init) => {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
};
let bad = 0;
const report = (ok, msg) => { console.log(`${ok ? '  OK ' : '  NG '} ${msg}`); if (!ok) bad++; };

const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const { keys } = await get('https://registry.npmjs.org/-/npm/v1/keys');
const vendor = JSON.parse(await readFile('vendor/vendor.json', 'utf8'));

const pkgs = Object.entries(lock.packages)
  .filter(([k]) => k)
  .map(([k, v]) => ({ name: k.replace(/^.*node_modules\//, ''), version: v.version, integrity: v.integrity }));
pkgs.push(...vendor.packages.map((p) => ({ ...p })));

const osv = async (name, version) => {
  const r = await get('https://api.osv.dev/v1/query', {
    method: 'POST',
    body: JSON.stringify({ version, package: { name, ecosystem: 'npm' } }),
  });
  return (r.vulns ?? []).map((v) => v.id);
};

console.log(`npmの署名とOSVの照合（${pkgs.length}件）`);
for (const p of pkgs) {
  const meta = await get(`https://registry.npmjs.org/${p.name.replace('/', '%2f')}/${p.version}`);
  const signed = (meta.dist.signatures ?? []).some((s) => {
    const key = keys.find((k) => k.keyid === s.keyid && (!k.expires || new Date(k.expires) > new Date()));
    if (!key) return false;
    const pub = createPublicKey({ key: Buffer.from(key.key, 'base64'), format: 'der', type: 'spki' });
    return verify('sha256', Buffer.from(`${p.name}@${p.version}:${meta.dist.integrity}`), pub, Buffer.from(s.sig, 'base64'));
  });
  const vulns = await osv(p.name, p.version);
  const same = meta.dist.integrity === p.integrity;
  report(signed && same && !vulns.length,
    `${p.name}@${p.version} 署名:${signed ? '有効' : '無効'} 指紋:${same ? '一致' : '不一致'} 既知の問題:${vulns.join(',') || 'なし'}`);
}

console.log('取り込みファイルの指紋');
for (const f of vendor.files) {
  const h = createHash('sha256').update(await readFile(`vendor/${f.path}`)).digest('hex');
  report(h === f.sha256, f.path);
}
console.log(bad ? `\n${bad}件の問題があります。使用を止めて確認してください。` : '\nすべて問題ありません。');
process.exit(bad ? 1 : 0);
