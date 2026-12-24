// 実際の画面をひと通り操作して確かめる。先に npm start で起動しておく。
// ブラウザーの自動操作には、この環境に入っている playwright を使う（このツールの部品には含めていない）。
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)('playwright');

const OUT = process.env.OUT ?? '/tmp/ui-check', URL_ = process.env.APP ?? 'http://localhost:5173/';
await mkdir(OUT, { recursive: true });
const browser = await chromium.launch({ env: { ...process.env, LC_ALL: 'C.UTF-8' }, args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
const errors = [];
const open = async (opt = {}) => {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, ...opt });
  const p = await ctx.newPage();
  p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('request', (r) => { if (!r.url().startsWith(URL_) && !/^(blob|data):/.test(r.url())) errors.push('外部への通信: ' + r.url()); });
  await p.goto(URL_);
  return p;
};
const step = (p, n) => p.click(`#steps button:nth-child(${n})`);
const count = (p) => p.locator('.canvas2d [data-id]').count();
const idle = async (p) => { await p.waitForTimeout(350); await p.waitForFunction(() => document.querySelector('.busy-mark').hidden, null, { timeout: 120000 }); };
const save = async (p, label) => {
  const [d] = await Promise.all([p.waitForEvent('download', { timeout: 60000 }), p.click(`button.save:has(strong:text-is("${label}"))`)]);
  const f = `${OUT}/${d.suggestedFilename()}`;
  await d.saveAs(f);
  return { name: d.suggestedFilename(), data: await readFile(f) };
};

/** いま画面に見えていて、押したり動かしたりできる部品の数 */
const controls = (p) => p.evaluate(() => [...document.querySelectorAll('button, input, select, summary')].filter((e) => {
  const r = e.getBoundingClientRect();
  if (!r.width || !e.checkVisibility({ visibilityProperty: true })) return false;
  const t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return t && (e.contains(t) || t.contains(e));
}).length);
/** 次へと保存のボタンが、動かさなくても丸ごと見えている */
const seen = async (p, sel) => {
  const b = await p.locator(sel).boundingBox(), v = p.viewportSize();
  assert.ok(b && b.y >= 0 && b.y + b.height <= v.height && b.x >= 0 && b.x + b.width <= v.width, `${sel} が見えている`);
};
const draw = (p) => p.click('.draw-btn');

const jobs = {
  async 画面の見やすさ() {
    const six = ['#d8453a', '#2f6fb5', '#f2b632', '#3b9a5f', '#8a55b0', '#2a2a30'];
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400">${six.map((c, i) => `<rect x="${i * 100}" width="100" height="400" fill="${c}"/>`).join('')}</svg>`;
    await Promise.all([[1280, 800], [390, 844]].map(async ([width, height]) => {
      const p = await open({ viewport: { width, height }, ...(width < 500 ? { hasTouch: true, isMobile: true } : {}) });
      await p.setInputFiles('#file', { name: '六色.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(svg) });
      await p.waitForSelector('.canvas2d [data-id]');
      await idle(p);
      const n = await controls(p);
      console.log(`    手順2の操作 ${width}px: ${n}個`);
      assert.ok(n <= 30, `手順2の操作が${n}個`);
      await seen(p, '.foot .next');
      // 絵を押すと、その色の行が選ばれる
      const q = await p.locator('.canvas2d [data-id]').nth(3).boundingBox();
      await p.mouse.click(q.x + q.width / 2, q.y + q.height / 2);
      await p.waitForFunction(() => document.querySelector('.color-row.on .swatch')?.getAttribute('aria-label').startsWith('色4'));
      for (const t of ['色を変える', '近い色にまとめる']) assert.ok(await p.locator(`.color-row.on :text("${t}")`).isVisible(), t);
      await step(p, 3);
      await seen(p, '.foot .next');
      await step(p, 4);
      await seen(p, '.foot .save');
      await p.waitForSelector('.verdict', { timeout: 60000 });
      await seen(p, '.verdict');
      assert.equal(await p.locator('#panel details[open]').count(), 0, '使う人が限られる物は閉じている');
      assert.equal(await p.locator('button.save:visible').count(), 1, '最初に見える保存は1つ');
    }));
  },
  async 埋め込みを止める() {
    const p = await open();
    // 別のサイトに見立てて、違うアドレスのページの中に入れる
    const other = createServer((_, r) => r.writeHead(200, { 'content-type': 'text/html' }).end(`<iframe src="${URL_}" width="900" height="600"></iframe>`));
    await new Promise((ok) => other.listen(0, '127.0.0.1', ok));
    p.removeAllListeners('console'); p.removeAllListeners('pageerror'); p.removeAllListeners('request');
    await p.goto(`http://127.0.0.1:${other.address().port}/`);
    const f = p.frameLocator('iframe');
    await f.locator('.framed a').waitFor();
    assert.equal(await f.locator('button').count(), 0);
    other.close();
  },
  async OFUSEへのリンク() {
    await Promise.all([[1280, 800], [390, 844]].map(async ([width, height]) => {
      const p = await open({ viewport: { width, height }, ...(width < 500 ? { hasTouch: true, isMobile: true } : {}) });
      const link = p.locator('a.ofuse'), logo = link.locator('img');
      await link.scrollIntoViewIfNeeded();
      await seen(p, 'a.ofuse');
      await logo.evaluate((e) => e.decode());
      const [w, h, pad] = await logo.evaluate((e) => { const c = getComputedStyle(e); return [parseFloat(c.width), parseFloat(c.height), parseFloat(c.paddingLeft)]; });
      assert.ok(w >= 90 && Math.abs(w / h - 784.14 / 128.67) < 0.1 && pad >= w * 0.1, `ロゴの大きさと余白 ${w}×${h}、${pad}`);
      await p.screenshot({ path: `${OUT}/ofuse-${width}.png` });
      // 外へは出さず、開こうとした行き先だけを見る
      const asked = [];
      await p.context().route(/^https?:..ofuse\.me/, (r) => { asked.push([r.request().url(), r.request().headers().referer]); return r.fulfill({ contentType: 'text/html', body: 'ok' }); });
      const [tab] = await Promise.all([p.waitForEvent('popup'), link.click()]);
      await tab.waitForURL('https://ofuse.me/yukimichi');
      assert.deepEqual(asked, [['https://ofuse.me/yukimichi', undefined]]);
      assert.equal(await tab.evaluate(() => window.opener), null);
      await p.click('.samples button');
      await p.waitForSelector('.canvas2d [data-id]');
      assert.equal(await p.locator('a.ofuse:visible').count(), 0, '作っている途中には出さない');
    }));
  },
  async 小さいJPEG() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    const colors = ['#bfe3ff', '#6cbf5a', '#e8443a', '#fff3d0', '#f7c62f', '#111111'];
    for (const [size, quality] of [[640, 0.75], [640, 0.5], [900, 0.6]]) {
      const url = await p.evaluate(([q, S, Q]) => {
        const c = Object.assign(document.createElement('canvas'), { width: S, height: S }).getContext('2d');
        c.scale(S / 640, S / 640); c.fillStyle = q[0]; c.fillRect(0, 0, 640, 640); c.fillStyle = q[1]; c.fillRect(0, 460, 640, 180);
        c.strokeStyle = q[5]; c.lineWidth = 5;
        const disc = (f, x, y, a, b) => { c.fillStyle = f; c.beginPath(); c.ellipse(x, y, a, b, 0, 0, 7); c.fill(); c.stroke(); };
        disc(q[2], 300, 340, 170, 130); disc(q[3], 320, 390, 90, 60); disc(q[4], 520, 120, 60, 60); disc(q[3], 380, 280, 26, 26); disc(q[5], 384, 282, 9, 9);
        return c.canvas.toDataURL('image/jpeg', Q);
      }, [colors, size, quality]);
      const name = `鳥${size}-${quality * 100}`;
      await p.setInputFiles('#file', { name: `${name}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from(url.split(',')[1], 'base64') });
      await p.waitForFunction((n) => document.title.startsWith(n), name, { timeout: 60000 });
      await p.waitForTimeout(200);
      const got = await p.locator('.canvas2d [data-id]').evaluateAll((l) => l.map((e) => e.getAttribute('fill')));
      const far = (a, b) => Math.max(...[1, 3, 5].map((i) => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16))));
      for (const g of got) assert.ok(colors.some((c) => far(g, c) < 24), `${name}：元の絵にない色 ${g}`);
      for (const c of colors) assert.ok(got.some((g) => far(g, c) < 24), `${name}：${c} が残っている`);
    }
  },
  async 細い線の画像() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    // 黒くて細い輪郭線と、少しの赤。小さなJPEG、縮めたPNG、線が1.4〜1.8ドットの絵
    for (const [name, size, wide, type, quality] of [['輪郭1', 640, 4, 'jpeg', 0.6], ['輪郭2', 640, 4, 'png'], ['細線1', 700, 1.4, 'png'], ['細線2', 900, 1.8, 'png'], ['細線3', 800, 2, 'jpeg', 0.75], ['大きい1', 1200, 2.8, 'png'], ['大きい2', 1600, 2.7, 'jpeg', 0.85], ['大きい3', 2400, 4, 'png']]) {
      const url = await p.evaluate(([S, W, T, Q]) => {
        const mk = (n) => Object.assign(document.createElement('canvas'), { width: n, height: n }).getContext('2d');
        const c = mk(2000), z = 2000 / S;
        c.fillStyle = '#fff'; c.fillRect(0, 0, 2000, 2000); c.fillStyle = '#cc3333'; c.fillRect(200, 1500, 500, 260);
        c.strokeStyle = '#111'; c.lineWidth = W * z; c.beginPath(); c.arc(1000, 800, 600, 0, 7); c.stroke();
        const d = mk(S); d.imageSmoothingQuality = 'high'; d.drawImage(c.canvas, 0, 0, S, S);
        return d.canvas.toDataURL(`image/${T}`, Q);
      }, [size, wide, type, quality]);
      await p.setInputFiles('#file', { name: `${name}.${type}`, mimeType: `image/${type}`, buffer: Buffer.from(url.split(',')[1], 'base64') });
      await p.waitForFunction((n) => document.title.startsWith(n), name, { timeout: 60000 });
      await p.waitForTimeout(200);
      // 円の上を1周して、線の色が途切れていないかを調べる
      const { hit, hues } = await p.evaluate(() => {
        const svg = document.querySelector('.canvas2d'), all = [...svg.querySelectorAll('[data-id]')], first = all[0].getBBox();
        const box = all.reduce((b, e) => { const q = e.getBBox(); return q.width > b.width ? q : b; }, first);
        const dark = (f) => [1, 3, 5].every((i) => parseInt(f.slice(i, i + 2), 16) < 110);
        let hit = 0;
        for (let a = 0; a < 360; a++) {
          const ok = [-0.004, -0.002, 0, 0.002, 0.004].some((d) => {
            const q = new DOMPoint(box.x + box.width * (0.5 + (0.3 + d) * Math.cos((a * Math.PI) / 180)), box.y + box.height * (0.4 + (0.3 + d) * Math.sin((a * Math.PI) / 180)));
            const top = all.filter((e) => e.isPointInFill(q)).at(-1);
            return top && dark(top.getAttribute('fill'));
          });
          if (ok) hit++;
        }
        return { hit, hues: new Set(all.map((e) => e.getAttribute('fill'))).size };
      });
      assert.ok(hit >= 356, `${name}：輪郭線がつながっている（${hit}/360）`);
      assert.ok(hues <= 3, `${name}：余計な色がない（${hues}色）`);
    }
  },
  async 色のふち線の画像() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    // 灰色や茶色の細い線が、ちがう色の塗りにはさまれている所と、線に色の丸が重なっている所
    const at = [[300, 450], [300, 300], [700, 270], [700, 330], [300, 755], [500, 755], [700, 755]];
    for (const [name, size, wide, type, quality, line] of [['ふち1', 1000, 3.2, 'png', 1, '#777777'], ['ふち2', 1200, 3.6, 'png', 1, '#8b4a2b'], ['ふち3', 1400, 4.5, 'jpeg', 0.8, '#1f2a5a'], ['ふち4', 1000, 4.5, 'jpeg', 0.75, '#777777'], ['小さめ', 800, 3.6, 'png', 1, '#777777']]) {
      const used = ['#e3f2fd', line, '#f57c00', '#81c784', '#d32f2e', '#fdd835'];
      const url = await p.evaluate(([S, W, T, Q, [B, L, F, G, R, Y]]) => {
        const c = Object.assign(document.createElement('canvas'), { width: S, height: S }).getContext('2d');
        c.scale(S / 1000, S / 1000); c.fillStyle = B; c.fillRect(0, 0, 1000, 1000); c.strokeStyle = L; c.lineWidth = (W * 1000) / S;
        const disc = (f, x, y, r, edge) => { c.fillStyle = f; c.beginPath(); c.arc(x, y, r, 0, 7); c.fill(); if (edge) c.stroke(); };
        disc(F, 300, 300, 170, 1); disc(G, 700, 300, 170, 1); disc(Y, 700, 300, 80, 1);
        c.beginPath(); for (let i = 0; i < 5; i++) { c.moveTo(80, 675 + i * 40); c.lineTo(920, 675 + i * 40); } c.stroke();
        for (const x of [300, 500, 700]) disc(R, x, 755, 17);
        return c.canvas.toDataURL(`image/${T}`, Q);
      }, [size, wide, type, quality, used]);
      await p.setInputFiles('#file', { name: `${name}.${type}`, mimeType: `image/${type}`, buffer: Buffer.from(url.split(',')[1], 'base64') });
      await p.waitForFunction((n) => document.title.startsWith(n), name, { timeout: 60000 });
      await p.waitForTimeout(200);
      const got = await p.evaluate((dots) => {
        const all = [...document.querySelectorAll('.canvas2d [data-id]')], box = all.map((e) => e.getBBox()).reduce((b, q) => (q.width > b.width ? q : b));
        const top = (x, y) => all.filter((e) => e.isPointInFill(new DOMPoint(box.x + (box.width * x) / 1000, box.y + (box.height * y) / 1000))).at(-1)?.getAttribute('fill');
        // ふちの円と横の線の上で、線の色を読む。わずかなずれは許す
        const round = [[300, 170], [700, 170], [700, 80]].flatMap(([x, r]) => [...Array(90).keys()].map((a) => [-1.2, 0, 1.2].map((d) => top(x + (r + d) * Math.cos(a / 14.32), 300 + (r + d) * Math.sin(a / 14.32)))));
        const rows = [675, 715, 755, 795, 835].flatMap((y) => [...Array(40).keys()].map((a) => 90 + a * 20.5).filter((x) => y !== 755 || [300, 500, 700].every((q) => Math.abs(q - x) > 24)).map((x) => [-1.2, 0, 1.2].map((d) => top(x, y + d))));
        return { hues: [...new Set(all.map((e) => e.getAttribute('fill')))], dots: dots.map(([x, y]) => top(x, y)), on: [...round, ...rows] };
      }, at);
      const far = (a, b) => (a ? Math.max(...[1, 3, 5].map((i) => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16)))) : 255);
      assert.equal(got.hues.length, 6, `${name}：色が増えも減りもしない（${got.hues}）`);
      for (const c of used) assert.ok(got.hues.some((q) => far(q, c) < 20), `${name}：${c} が残っている（${got.hues}）`);
      [used[2], used[2], used[5], used[5], used[4], used[4], used[4]].forEach((c, i) => assert.ok(far(got.dots[i], c) < 20, `${name}：塗りと丸の色が元のまま`));
      const kept = got.on.filter((q) => q.some((c) => far(c, line) < 20)).length;
      assert.ok(kept >= got.on.length * 0.98, `${name}：線の色が途切れない（${kept}/${got.on.length}）`);
    }
    // 1000ドット未満の画像は、きれいに見えても知らせ、大きい画像かSVGをすすめる
    assert.match(await p.locator('.notes').textContent(), /1000ドット以上の画像かSVG/);
    await step(p, 4);
    await p.waitForSelector('.verdict', { timeout: 60000 });
    await p.waitForFunction(() => !document.querySelector('.checks[aria-busy]'), null, { timeout: 60000 });
    assert.doesNotMatch(await p.locator('.verdict').textContent(), /^このまま印刷できます/);
  },
  async まっすぐな線の画像() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    const show = async (name, size, wide, shift, [bg, line, fill], type, quality) => {
      const url = await p.evaluate(([S, W, O, B, L, F, T, Q]) => {
        const c = Object.assign(document.createElement('canvas'), { width: S, height: S }).getContext('2d'), z = S / 1000;
        c.fillStyle = B; c.fillRect(0, 0, S, S); c.strokeStyle = L; c.lineWidth = W * z;
        const at = (v) => (v + O) * z;
        c.beginPath();
        for (let k = 0; k < 4; k++) { c.moveTo(at(80), at(90 + k * 90)); c.lineTo(at(920), at(90 + k * 90)); c.moveTo(at(130 + k * 210), at(60)); c.lineTo(at(130 + k * 210), at(420)); }
        c.stroke(); c.fillStyle = F; c.fillRect(at(550), at(600), 250 * z, 180 * z); c.strokeRect(at(550), at(600), 250 * z, 180 * z);
        return c.canvas.toDataURL(`image/${T}`, Q);
      }, [size, wide, shift, bg, line, fill, type, quality]);
      await p.setInputFiles('#file', { name: `${name}.${type}`, mimeType: `image/${type}`, buffer: Buffer.from(url.split(',')[1], 'base64') });
      await p.waitForFunction((n) => document.title.startsWith(n), name, { timeout: 60000 });
      await p.waitForTimeout(200);
      return p.locator('.canvas2d [data-id]').evaluateAll((l) => new Set(l.map((e) => e.getAttribute('fill'))).size);
    };
    // 境目のにじみの1列が、独立した色として残らないこと
    const sets = [['#000000', '#ffffff', '#ffd23c'], ['#1d2f6f', '#ffffff', '#ffd23c'], ['#ffd252', '#111111', '#ffffff'], ['#fff4d8', '#8b4a2b', '#5cc0e0']];
    let q = 0;
    for (const [size, wide, shift, type, quality] of [[1000, 6, 0.3, 'png'], [1000, 7, 0.5, 'jpeg', 0.85], [900, 9, 0, 'png'], [750, 11, 0.3, 'png'], [1200, 4.5, 0.5, 'png']]) {
      const n = await show(`線${++q}`, size, wide, shift, sets[q % sets.length], type, quality);
      assert.equal(n, 3, `線${q}：色の数`);
    }
    await p.click('#steps button:nth-child(4)');
    await p.waitForSelector('.verdict', { timeout: 60000 });
    assert.match(await p.textContent('.verdict'), /このまま印刷できます/);
    // 約0.4mmより細い線しかない画像は、開いたときと「確認と保存」の両方で知らせる
    await show('極細', 1000, 1.8, 0.4, sets[2], 'jpeg', 0.7);
    assert.match(await p.textContent('.notes'), /細い線|違って見える/);
    await p.click('#steps button:nth-child(4)');
    await p.waitForSelector('.check-row >> text=元の絵と見くらべる', { timeout: 60000 });
    assert.doesNotMatch(await p.textContent('.verdict'), /このまま印刷できます/);
    await p.screenshot({ path: `${OUT}/hairline.png` });
    await p.click('.check-row >> text=元の絵と見くらべる');
    await p.hover('.compare .pic');
    await p.screenshot({ path: `${OUT}/compare.png` });
    await p.click('text=見くらべて確かめた');
    await p.waitForFunction(() => !document.querySelector('.compare') && !document.querySelector('.check-row')?.textContent.includes('見くらべ'), null, { timeout: 60000 });
  },
  async SVGの文字と矢印() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    const show = async (name, inner) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><rect width="1000" height="1000" fill="#ffffff"/>${inner}</svg>`;
      await p.setInputFiles('#file', { name: `${name}.svg`, mimeType: 'image/svg+xml', buffer: Buffer.from(svg) });
      await p.waitForFunction((n) => document.title.startsWith(n), name, { timeout: 60000 });
      await idle(p);
      return p.locator('.canvas2d [data-id]').evaluateAll((l) => [...new Set(l.map((e) => e.getAttribute('fill')))].sort());
    };
    const verdict = async () => { await step(p, 4); await p.waitForSelector('.verdict', { timeout: 60000 }); await idle(p); return p.textContent('.verdict'); };
    const text = 'font-family="sans-serif" font-weight="700" font-size="300" x="100" y="600"';
    assert.deepEqual(await show('ふち取り', `<text ${text} fill="#ffd23c" stroke="#1d2f6f" stroke-width="24">ABC</text>`), ['#1d2f6f', '#ffd23c', '#ffffff']);
    assert.match(await verdict(), /このまま印刷できます/);
    assert.deepEqual(await show('ふちだけ', `<text ${text} fill="none" stroke="#1d2f6f" stroke-width="16">ABC</text>`), ['#1d2f6f', '#ffffff']);
    assert.deepEqual(await show('文字ごとの色', `<text ${text}><tspan fill="#e03a3a">A</tspan><tspan fill="#2f8f63">B</tspan>C</text>`), ['#000000', '#2f8f63', '#e03a3a', '#ffffff']);
    assert.deepEqual(await show('矢印', '<defs><marker id="m" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0L10 5L0 10z" fill="#e6352b"/></marker></defs><path d="M150 500H800" stroke="#222222" stroke-width="20" marker-end="url(#m)"/>'), ['#222222', '#e6352b', '#ffffff']);
    // 色がくっきり切り替わるグラデーション、スタイルで書かれた切り抜き、角の丸い点線は、そのまま再現する
    await show('くっきり', '<linearGradient id="g"><stop offset=".5" stop-color="#e6352b"/><stop offset=".5" stop-color="#1f7fd1"/></linearGradient><circle cx="300" cy="300" r="200" fill="url(#g)"/><rect x="500" y="500" width="400" height="400" fill="#8e44ad" style="clip-path:circle(150px at 200px 200px)"/><rect x="560" y="80" width="360" height="300" rx="60" fill="none" stroke="#222" stroke-width="14" stroke-dasharray="50 30"/>');
    assert.doesNotMatch(await p.locator('.notes').count() ? await p.textContent('.notes') : '', /違って|再現|置き換え/);
    assert.equal((await p.locator('.canvas2d [data-id]').evaluateAll((l) => [...new Set(l.map((e) => e.getAttribute('fill')))])).length, 5);
    // スタイル欄に引用符つきで書いた参照も、消さずに使う。くり返すしま模様も再現する
    await show('引用符', '<style>.a{fill:url("#g")}.b{clip-path:url( \'#c\' )}</style><linearGradient id="g" spreadMethod="repeat" x2=".2"><stop offset=".5" stop-color="#ffd400"/><stop offset=".5" stop-color="#222222"/></linearGradient><clipPath id="c"><circle cx="700" cy="700" r="150"/></clipPath><rect class="a" x="100" y="100" width="400" height="400"/><rect class="b" x="500" y="500" width="400" height="400" fill="#8e44ad"/>');
    assert.doesNotMatch(await p.locator('.notes').count() ? await p.textContent('.notes') : '', /違って|再現|置き換え|省きました/);
    assert.equal((await p.locator('.canvas2d [data-id]').evaluateAll((l) => [...new Set(l.map((e) => e.getAttribute('fill')))])).length, 4);
    // 外部への参照を消したら、知らせる
    await show('外部', '<rect x="100" y="100" width="400" height="400" fill="#e03a3a"/><rect x="500" y="500" width="400" height="400" fill="url(https://example.invalid/a.svg#g)"/>');
    assert.match(await p.textContent('.notes'), /別のファイル/);
    // 再現できない物は、開いたときと「確認と保存」の両方で知らせる
    await show('影', '<filter id="f"><feDropShadow dx="20" dy="20" stdDeviation="8"/></filter><rect x="200" y="200" width="500" height="500" fill="#e03a3a" filter="url(#f)"/>');
    assert.match(await p.textContent('.notes'), /影/);
    assert.doesNotMatch(await verdict(), /このまま印刷できます/);
    assert.match(await p.textContent('.check-row.warn'), /影/);
  },
  async 少しだけ色の入った線画() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    // 紙の色、線の色、小さな色の点。どれも、白と黒にまとめずに残ること。最後の2つは、本当の白黒の線画と、一部だけ色がなめらかに変わる絵
    const list = [['首輪', '#ffffff', '#111111', '#e03a3a', 3], ['ほほ', '#ffffff', '#3a2010', '#8fc9f7', 3], ['草', '#fffbe8', '#000000', '#3a8f3f', 3], ['灰色', '#ffffff', '#111111', '#999999', 3], ['紺', '#eef4fa', '#1b2a5c', '#1b2a5c', 2], ['白黒', '#ffffff', '#111111', '#111111', 2], ['球', '#dff3e4', '#111111', null, 0]];
    for (const [name, paper, ink, spot, want] of list) for (const type of ['png', 'jpeg']) {
      const url = await p.evaluate(([P, I, C, T]) => {
        const c = Object.assign(document.createElement('canvas'), { width: 900, height: 900 }).getContext('2d');
        c.fillStyle = P; c.fillRect(0, 0, 900, 900); c.strokeStyle = I; c.lineWidth = 5;
        const g = c.createLinearGradient(0, 200, 0, 700); g.addColorStop(0, '#ffd98a'); g.addColorStop(1, '#e8963a');
        c.beginPath(); c.arc(450, 450, 250, 0, 7); if (!C) { c.fillStyle = g; c.fill(); } c.stroke(); c.strokeRect(80, 760, 740, 60);
        for (const [x, y] of [[360, 400], [540, 400]]) { c.beginPath(); c.arc(x, y, 30, 0, 7); c.stroke(); }
        c.fillStyle = C ?? I; c.beginPath(); c.arc(450, 540, 14, 0, 7); c.fill();
        return c.canvas.toDataURL(`image/${T}`, 0.8);
      }, [paper, ink, spot, type]);
      const file = `${name}${type}`;
      await p.setInputFiles('#file', { name: `${file}.${type}`, mimeType: `image/${type}`, buffer: Buffer.from(url.split(',')[1], 'base64') });
      await p.waitForFunction((n) => document.title.startsWith(n), file, { timeout: 60000 });
      await p.waitForTimeout(200);
      if (!spot) { assert.match(await p.textContent('.notes'), /なめらかに/, `${file}：知らせ`); continue; }
      const got = await p.locator('.canvas2d [data-id]').evaluateAll((l) => [...new Set(l.map((e) => e.getAttribute('fill')))]);
      assert.equal(got.length, want, `${file}：色の数 ${got}`);
      const far = (a, b) => Math.max(...[1, 3, 5].map((i) => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16))));
      for (const c of [paper, ink, spot]) assert.ok(got.some((q) => far(q, c) < 24), `${file}：${c} が残っている（${got}）`);
    }
  },
  async 灰色の細い線と消える線() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    const show = async (name, size, wide, color, type) => {
      const url = await p.evaluate(([S, W, C, T]) => {
        const c = Object.assign(document.createElement('canvas'), { width: S, height: S }).getContext('2d');
        c.scale(S / 1000, S / 1000); c.fillStyle = '#fff'; c.fillRect(0, 0, 1000, 1000); c.strokeStyle = c.fillStyle = '#111111'; c.lineWidth = 7;
        c.beginPath(); c.arc(500, 480, 260, 0, 7); c.stroke(); c.beginPath(); c.arc(410, 420, 24, 0, 7); c.arc(590, 420, 24, 0, 7); c.fill();
        c.strokeStyle = C; c.lineWidth = W; c.beginPath();
        for (const s of [-1, 1]) for (let k = 0; k < 3; k++) { c.moveTo(500 + s * 90, 540 + k * 25); c.lineTo(500 + s * 215, 520 + k * 42); }
        c.stroke();
        return c.canvas.toDataURL(`image/${T}`, 0.85);
      }, [size, wide, color, type]);
      await p.setInputFiles('#file', { name: `${name}.${type}`, mimeType: `image/${type}`, buffer: Buffer.from(url.split(',')[1], 'base64') });
      await p.waitForFunction((n) => document.title.startsWith(n), name, { timeout: 60000 });
      await p.waitForTimeout(200);
      return p.locator('.canvas2d [data-id]').evaluateAll((l) => [...new Set(l.map((e) => e.getAttribute('fill')))]);
    };
    // 約0.5mmの灰色と茶色の線は、小さめの画像でも、元の色で残ること
    let q = 0;
    for (const [size, color] of [[680, '#aaaaaa'], [750, '#808080'], [850, '#a07850']]) for (const type of ['png', 'jpeg']) {
      const got = await show(`ひげ${++q}`, size, 3.5, color, type), name = `${size} ${color} ${type}`;
      assert.equal(got.length, 3, `${name}：色の数 ${got}`);
      const far = (a, b) => Math.max(...[1, 3, 5].map((i) => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16))));
      assert.ok(got.some((g) => far(g, color) < 24), `${name}：線の色 ${got}`);
    }
    // 0.1mmほどの線は消えることがあるので、必ず知らせる
    for (const [size, type] of [[2400, 'png'], [2400, 'jpeg'], [800, 'png']]) {
      await show(`消える${++q}`, size, 0.7, '#111111', type);
      assert.match(await p.textContent('.notes'), /細い線|違って見える/, `${size} ${type}：知らせ`);
    }
    // 知らせを閉じたあとでも、「ファイル」から見くらべられる
    await p.click('.notes >> text=閉じる');
    await p.click('.file-btn');
    await p.click('.file-list >> text=元の絵と見くらべる');
    await p.waitForSelector('.compare .pic');
  },
  async 交わる灰色の線() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    const xs = [290, 380, 470, 560, 650, 740], ys = [260, 350, 440, 530, 620, 710];
    let q = 0;
    // 網やマス目の灰色の線が、途切れず、黒くならずに残ること
    for (const [size, wide, color, type] of [[660, 3.6, '#777777', 'png'], [700, 3.6, '#888888', 'jpeg'], [850, 3.2, '#888888', 'png'], [900, 3, '#a0a0a0', 'jpeg']]) {
      const url = await p.evaluate(([S, W, C, T, xs, ys]) => {
        const c = Object.assign(document.createElement('canvas'), { width: S, height: S }).getContext('2d');
        c.scale(S / 1000, S / 1000); c.fillStyle = '#fff'; c.fillRect(0, 0, 1000, 1000); c.strokeStyle = C; c.lineWidth = W;
        c.beginPath();
        for (const x of xs) { c.moveTo(x, 170); c.lineTo(x, 800); }
        for (const y of ys) { c.moveTo(200, y); c.lineTo(830, y); }
        c.stroke();
        c.strokeStyle = '#111111'; c.lineWidth = 16; c.strokeRect(200, 170, 630, 630);
        c.fillStyle = '#e6352b'; c.beginPath(); c.arc(500, 90, 50, 0, 7); c.fill();
        return c.canvas.toDataURL(`image/${T}`, 0.85);
      }, [size, wide, color, type, xs, ys]);
      const name = `網${++q}`;
      await p.setInputFiles('#file', { name: `${name}.${type}`, mimeType: `image/${type}`, buffer: Buffer.from(url.split(',')[1], 'base64') });
      await p.waitForFunction((n) => document.title.startsWith(n), name, { timeout: 60000 });
      await p.waitForTimeout(200);
      const got = await p.evaluate(([xs, ys]) => {
        const all = [...document.querySelectorAll('.canvas2d [data-id]')], box = all[0].getBoundingClientRect(), out = {};
        const look = (x, y) => {
          // 線の太さは画面で1画素ほどなので、まわりも見る
          const near = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].map(([u, v]) => document.elementsFromPoint(box.x + (x / 1000) * box.width + u, box.y + (y / 1000) * box.height + v).find((e) => e.matches('[data-id]'))?.getAttribute('fill'));
          const hit = near.find((f) => f && f !== all[0].getAttribute('fill')) ?? 'なし';
          out[hit] = (out[hit] ?? 0) + 1;
        };
        for (const x of xs) for (let y = 185; y < 790; y += 7) look(x, y);
        for (const y of ys) for (let x = 215; x < 820; x += 7) look(x, y);
        return { out, colors: new Set(all.map((e) => e.getAttribute('fill'))).size };
      }, [xs, ys]);
      const total = Object.values(got.out).reduce((a, b) => a + b, 0), grey = Object.entries(got.out).reduce((a, [f, c]) => a + (Math.abs(parseInt(f.slice(1, 3), 16) - parseInt(color.slice(1, 3), 16)) < 24 ? c : 0), 0);
      assert.equal(got.colors, 4, `${size} ${type}：色の数 ${JSON.stringify(got)}`);
      assert.ok(grey > total * 0.99, `${size} ${type}：灰色のまま残った所 ${grey}/${total} ${JSON.stringify(got.out)}`);
    }
  },
  async 開いた中身とお知らせ() {
    const p = await open({ viewport: { width: 1280, height: 720 } });
    await p.click('text=ねこ');
    await p.waitForSelector('.canvas2d [data-id]');
    await idle(p);
    for (const [step, name] of [[2, 'まとめて変える'], [3, '細かい設定']]) {
      await p.click(`#steps button:nth-child(${step})`);
      await p.click(`summary:has-text("${name}")`);
      await p.waitForFunction((n) => {
        const d = [...document.querySelectorAll('details')].find((e) => e.textContent.includes(n) && e.open), b = d.closest('.body').getBoundingClientRect(), f = d.querySelector('.fold').getBoundingClientRect();
        return Math.min(b.bottom, f.bottom) - Math.max(b.top, f.top) > 120;
      }, name, { timeout: 8000 }).catch(() => { throw new Error(`「${name}」を開いても中身が見えない`); });
    }
    // 断りのお知らせは、別の絵を開いたら消える
    await p.setInputFiles('#file', { name: 'だめ.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>') });
    await p.waitForSelector('#toast:not([hidden])');
    const said = await p.locator('#toast span').textContent();
    await p.setInputFiles('#file', { name: '次.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 90 90"><circle cx="45" cy="45" r="30" fill="red"/></svg>') });
    await p.waitForFunction(() => document.title.startsWith('次'));
    assert.ok(await p.evaluate((t) => document.querySelector('#toast').hidden || !document.querySelector('#toast').textContent.includes(t), said), '前の断りが残らない');
    errors.splice(0, errors.length, ...errors.filter((e) => !e.includes('絵が入っていないSVG')));
  },
  async 描く道具() {
    const p = await open();
    await p.click('text=ねこ');
    await p.waitForSelector('.canvas2d [data-id]');
    await idle(p);
    const n0 = await count(p), box = await p.locator('.canvas2d').boundingBox();
    const at = (x, y) => [box.x + box.width * x, box.y + box.height * y];
    const drag = async (a, b) => { await p.mouse.move(...at(...a)); await p.mouse.down(); await p.mouse.move(...at((a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + 0.03)); await p.mouse.move(...at(...b)); await p.mouse.up(); await p.waitForTimeout(250); };
    await draw(p);
    await p.click('.tools button:has-text("筆")');
    await drag([0.3, 0.45], [0.5, 0.5]);
    assert.equal(await count(p), n0 + 1, '筆');
    await p.click('.tools button:has-text("消す")');
    await drag([0.6, 0.45], [0.75, 0.5]);
    await p.click('.tools button:has-text("四角")');
    await drag([0.3, 0.55], [0.4, 0.6]);
    await p.click('.tools button:has-text("まる")');
    await drag([0.7, 0.55], [0.8, 0.62]);
    assert.equal(await count(p), n0 + 4, '消す・四角・まる');
    await p.click('.tools button:has-text("文字")');
    await p.fill('.options input[type=text]', 'たま');
    await p.mouse.click(...at(0.5, 0.6));
    await p.waitForTimeout(400);
    assert.equal(await count(p), n0 + 5, '文字');
    assert.equal(await p.locator('.selbox').count(), 2, '置いた文字が選ばれる');
    await drag([0.5, 0.6], [0.55, 0.52]);
    await p.keyboard.press('Control+d');
    assert.equal(await count(p), n0 + 6, '複製');
    await p.keyboard.press('Delete');
    assert.equal(await count(p), n0 + 5, '削除');
    await idle(p);
    await p.screenshot({ path: `${OUT}/draw.png` });
    for (let i = 0; i < 12; i++) await p.keyboard.press('Control+z');
    assert.equal(await count(p), n0, '元に戻す');
    await p.click('.tools button:has-text("塗る")');
    await p.locator('.swatch').nth(1).click();
    await p.mouse.click(...at(0.2, 0.35));
    await p.waitForTimeout(200);
    await p.reload();
    await p.waitForTimeout(300);
  },
  async 保存() {
    const p = await open();
    await p.click('text=ロケット');
    await p.waitForSelector('.canvas2d [data-id]');
    await step(p, 3);
    await p.click('button:has-text("ばらばら")');
    await p.click('button:has-text("ハート")');
    await p.click('button:has-text("ちがう分け方にする")');
    await idle(p);
    await p.screenshot({ path: `${OUT}/cut.png` });
    await step(p, 4);
    await p.waitForSelector('.verdict', { timeout: 60000 });
    await p.click('button:has-text("印刷台に並べた形")');
    await idle(p);
    await p.waitForTimeout(700);
    await p.screenshot({ path: `${OUT}/plates.png` });
    for (const d of await p.locator('#panel details:visible').all()) await d.locator('> summary').click();
    for (const l of ['印刷用のSTL', '色つきの3MF（PrusaSlicer用）', '色つきの3MF（Bambu Studio・OrcaSlicer用）', 'はめ合いテスト', '色別のSTL', 'ピース別のSTL', '組み立てた形のSTL', 'トレイだけ', '作業ファイル']) {
      const f = await save(p, l);
      assert.ok(f.data.length > 500, l);
      console.log('   ', f.name, (f.data.length / 1024).toFixed(0) + 'KB');
      if (l === '作業ファイル') {
        await p.setInputFiles('#file', { name: 'x.json', mimeType: 'application/json', buffer: f.data });
        await p.waitForTimeout(500);
        assert.equal(await p.locator('#steps [aria-current]').textContent(), '色と高さ');
        // 前の版で保存したファイルは、前と同じ分け方のまま開く
        const old = JSON.parse(f.data);
        assert.equal(old.doc.settings.dodge, true);
        delete old.doc.settings.dodge;
        await p.setInputFiles('#file', { name: 'old.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(old)) });
        await p.waitForTimeout(500);
        await step(p, 4);
        await p.locator('#panel details').evaluateAll((l) => l.forEach((d) => { d.open = true; }));
        assert.equal(JSON.parse((await save(p, l)).data).doc.settings.dodge, false);
      }
    }
    await p.locator('#panel').evaluate((e) => { e.scrollTop = 0; });
    await p.waitForTimeout(1200);
    await p.reload();
    await p.waitForSelector('.canvas2d [data-id]', { timeout: 5000 });
  },
  async いろいろなSVG() {
    const p = await open();
    await p.setInputFiles('#file', 'test/svg/mixed.svg');
    await p.waitForSelector('.canvas2d [data-id]');
    await idle(p);
    assert.equal(await p.evaluate(() => window.HACKED), undefined, 'SVG内のプログラムが動かない');
    await p.screenshot({ path: `${OUT}/mixed.png` });
    for (const [name, body] of [['a.svg', 'こわれた'], ['b.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"/>'], ['c.png', 'x'], ['d.json', '{"kind":"jigsaw-3d","doc":{"shapes":[{"rings":[["x"]]}],"colors":[]}}']]) {
      await p.setInputFiles('#file', { name, mimeType: 'text/plain', buffer: Buffer.from(body) });
      await p.waitForTimeout(400);
      const t = await p.locator('#toast').textContent();
      assert.ok(/ください/.test(t), `${name}: ${t}`);
    }
    errors.length = 0; // 読めないファイルの記録は想定どおり
    // 図形の多い絵
    let s = '';
    for (let i = 0; i < 3000; i++) s += `<circle cx="${(i * 37) % 800}" cy="${(i * 91) % 600}" r="${6 + (i % 20)}" fill="hsl(${(i * 53) % 360} 60% ${30 + (i % 5) * 12}%)"/>`;
    const t = Date.now();
    await p.setInputFiles('#file', { name: 'many.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600">${s}</svg>`) });
    await p.waitForFunction(() => document.querySelectorAll('.canvas2d [data-id]').length > 1000, null, { timeout: 60000 });
    await idle(p);
    console.log('    図形3000個', Date.now() - t, 'ms');
    await p.screenshot({ path: `${OUT}/many.png` });
  },
  async 切れ目が動かない() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    await p.click('text=ロケット');
    await p.waitForSelector('.canvas2d [data-id]');
    await idle(p);
    const num = (label) => p.locator(`#panel input[aria-label="${label}（数値で入力）"]`);
    const put = async (label, v) => {
      await step(p, 3);
      await p.locator('#panel details').evaluateAll((l) => l.forEach((d) => { d.open = true; }));
      await num(label).fill(String(v)); await num(label).press('Enter');
    };
    const cut = async () => {
      await idle(p);
      await step(p, 4);
      await p.locator('#panel details').evaluateAll((l) => l.forEach((d) => { d.open = true; }));
      return JSON.parse((await save(p, '作業ファイル')).data).doc.cut.id;
    };
    const first = await cut();
    // 計算が終わるのを待たずに続けて変えても、覚えた切れ目を使う
    await put('ピースのすき間', 0.3); await put('ノズルの太さ', 0.6); await put('絵のまわりの余白', 6);
    assert.equal(await cut(), first, 'すき間、ノズルの太さ、余白を変えても同じ切れ目');
    await step(p, 3);
    await p.click('button.dice');
    const second = await cut();
    assert.notEqual(second, first, 'ちがう分け方にすると変わる');
    await p.click('[aria-label^="元に戻す"]');
    assert.equal(await cut(), first, '元に戻すと、前の切れ目に戻る');
    // 開き直しても同じ
    await p.waitForTimeout(1200);
    await p.reload();
    await p.waitForSelector('.canvas2d [data-id]');
    assert.equal(await cut(), first, '開き直しても同じ切れ目');
  },
  async やり直しと直し方() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    const num = (label) => p.locator(`#panel input[aria-label="${label}（数値で入力）"]`);
    const put = async (label, v) => { await num(label).fill(String(v)); await num(label).press('Enter'); await p.waitForTimeout(60); };
    await p.click('text=ねこ');
    await p.waitForSelector('.canvas2d [data-id]');
    const n0 = await count(p);
    // 文字を置いて、あとから打ち直す
    const box = await p.locator('.canvas2d').boundingBox();
    await draw(p);
    await p.click('.tools button:has-text("文字")');
    await p.fill('.options input[type=text]', 'たま');
    await p.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.5);
    await p.waitForSelector('.options input[aria-label="文字を打ち直す"]');
    const text = p.locator('.canvas2d [data-id]').last(), d0 = await text.getAttribute('d');
    await p.fill('.options input[aria-label="文字を打ち直す"]', 'みけねこ');
    await p.waitForFunction((d) => [...document.querySelectorAll('.canvas2d [data-id]')].at(-1).getAttribute('d') !== d, d0);
    assert.equal(await count(p), n0 + 1, '打ち直しても図形は1つ');
    // 選んだ図形の色を、丸を押して変える
    const f0 = await text.getAttribute('fill');
    for (const b of await p.locator('#panel button.swatch').all()) { await b.click(); if (await text.getAttribute('fill') !== f0) break; }
    assert.notEqual(await text.getAttribute('fill'), f0, '選んだ図形の色が変わる');
    // 別の絵を開いても、前の作業に戻れる
    await step(p, 1);
    await p.click('text=ロケット');
    await p.waitForSelector('#toast button:has-text("前の作業に戻す")');
    await p.click('#toast button');
    await p.waitForTimeout(200);
    assert.equal(await count(p), n0 + 1, '前の作業に戻る');
    await idle(p);
    // 縦横の比、空の入力
    await step(p, 3);
    const size = async () => [+(await num('横').inputValue()), +(await num('縦').inputValue())];
    await step(p, 1); await p.click('text=さかな'); await p.waitForTimeout(500); await step(p, 3);
    const [w, h] = await size();
    for (const v of [31, 500, 60, 499, 33, w]) await put('横', v);
    const [w2, h2] = await size();
    assert.ok(Math.abs(w2 - w) < 0.2 && Math.abs(h2 - h) < 0.2, `比が崩れない ${w}x${h} → ${w2}x${h2}`);
    await put('横', 500); let q = await size(); assert.ok(Math.abs(q[0] / q[1] - w / h) < 0.02, `端でも比が保たれる ${q}`);
    await put('横', '');
    assert.deepEqual(await size(), q, '空の入力は元に戻る');
    // 印刷台に載らないトレイを、その場で直す
    await step(p, 4);
    await p.click('button:has-text("載る大きさに縮める")', { timeout: 60000 });
    await p.waitForFunction(() => document.querySelector('.verdict') && !document.querySelector('.checks[aria-busy]') && !document.querySelector('.verdict.bad'), null, { timeout: 60000 });
    // 層の厚みを変えると高さもそろう
    await step(p, 3);
    await p.click('summary:has-text("細かい設定")');
    await put('1層の厚み', 0.28);
    await step(p, 2);
    for (const i of await p.locator('#panel .color-row:not(.base) .mm').all()) { const v = parseFloat(await i.textContent()) / 0.28; assert.ok(Math.abs(v - Math.round(v)) < 0.02, `高さが層の倍数 ${v}`); }
    await step(p, 4);
    await p.waitForFunction(() => document.querySelector('.verdict') && !document.querySelector('.checks[aria-busy]'), null, { timeout: 60000 });
    assert.equal(await p.locator('text=割り切れません').count(), 0);
    // 画像を開く
    await p.setInputFiles('#file', { name: '画面.png', mimeType: 'image/png', buffer: await p.screenshot() });
    await p.waitForFunction(() => /置き換えました/.test(document.querySelector('.notes')?.textContent ?? ''), null, { timeout: 60000 });
    await idle(p);
    await p.screenshot({ path: `${OUT}/photo.png` });
  },
  async 線画の画像() {
    const p = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });
    await p.tap('text=ねこ');
    await p.waitForSelector('.canvas2d [data-id]');
    for (const [name, size, width, ink, paper] of [['細い黒', 2400, 6, '#000', '#fff'], ['小さい画像', 300, 1, '#000', '#fff'], ['青いペン', 900, 3.6, '#25a', '#fff'], ['白い線', 900, 4.5, '#fff', '#123']]) {
      const url = await p.evaluate(([S, W, ink, paper]) => {
        const c = Object.assign(document.createElement('canvas'), { width: S, height: S }).getContext('2d'), k = S / 300;
        c.fillStyle = paper; c.fillRect(0, 0, S, S); c.strokeStyle = ink; c.lineWidth = W;
        for (const [x, y, a, b, e] of [[150, 150, 100, 100, 7], [110, 127, 13, 16, 7], [190, 127, 13, 16, 7], [150, 170, 47, 38, 3.14159]]) { c.beginPath(); c.ellipse(x * k, y * k, a * k, b * k, 0, 0, Math.min(e, 2 * Math.PI)); c.stroke(); }
        return c.canvas.toDataURL('image/png');
      }, [size, width, ink, paper]);
      await p.setInputFiles('#file', { name: `${name}.png`, mimeType: 'image/png', buffer: Buffer.from(url.split(',')[1], 'base64') });
      await p.waitForFunction((n) => document.title.startsWith(n), name, { timeout: 30000 });
      await p.waitForTimeout(100);
      // 輪が3つ（外と内で2本ずつ）と、開いた線が1つ。途切れると輪郭の数が変わる
      const rings = await p.locator('.canvas2d [data-id]').evaluateAll((l) => l.map((e) => e.getAttribute('d').split('M').length - 1));
      assert.deepEqual(rings, [1, 7], `${name}：線がつながっている`);
      if (width === 6) {
        assert.ok(await p.locator('#toast').isHidden(), 'お知らせは黄色い欄の1つだけ');
        assert.ok(await p.locator('.notes button:has-text("前の作業に戻す")').isVisible());
        await p.screenshot({ path: `${OUT}/m-toast.png` });
      }
    }
    // 選んだ文字の「削除」が、横に動かさなくても見える
    await p.tap('.draw-btn');
    await p.tap('.tools button:has-text("文字")');
    await p.tap('.canvas2d', { position: { x: 180, y: 190 } });
    await p.waitForSelector('.options button:has-text("削除")');
    await p.waitForTimeout(300);
    const o = await p.locator('.options').boundingBox();
    for (const b of await p.locator('.options button, .options input, .options select').all()) { const q = await b.boundingBox(); assert.ok(q.x + q.width <= o.x + o.width + 1, '欄からはみ出さない'); }
    await p.screenshot({ path: `${OUT}/m-text.png` });
  },
  async 色つきイラストの画像() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    const colors = ['#bfe6ff', '#7ccf6a', '#fff2d6', '#d9503f', '#9a6235', '#ffd23c', '#8fd0ff', '#111111'];
    const url = await p.evaluate((q) => {
      const c = Object.assign(document.createElement('canvas'), { width: 1000, height: 1000 }).getContext('2d');
      c.fillStyle = q[0]; c.fillRect(0, 0, 1000, 1000); c.fillStyle = q[1]; c.fillRect(0, 680, 1000, 320);
      c.strokeStyle = q[7]; c.lineWidth = 8;
      const box = (f, x, y, w, h) => { c.fillStyle = f; c.fillRect(x, y, w, h); c.strokeRect(x, y, w, h); };
      box(q[2], 250, 450, 500, 350); box(q[4], 450, 610, 110, 190); box(q[6], 300, 520, 100, 90); box(q[6], 600, 520, 100, 90);
      c.fillStyle = q[3]; c.beginPath(); c.moveTo(200, 450); c.lineTo(500, 200); c.lineTo(800, 450); c.closePath(); c.fill(); c.stroke();
      c.fillStyle = q[5]; c.beginPath(); c.arc(850, 140, 70, 0, 7); c.fill(); c.stroke();
      return c.canvas.toDataURL('image/png');
    }, colors);
    await p.setInputFiles('#file', { name: '家.png', mimeType: 'image/png', buffer: Buffer.from(url.split(',')[1], 'base64') });
    await p.waitForSelector('.canvas2d [data-id]', { timeout: 30000 });
    const got = await p.locator('.canvas2d [data-id]').evaluateAll((l) => l.map((e) => e.getAttribute('fill')));
    const far = (a, b) => Math.max(...[1, 3, 5].map((i) => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16))));
    assert.equal(new Set(got).size, colors.length, `色の数 ${got}`);
    for (const c of colors) assert.ok(got.some((g) => far(g, c) < 12), `${c} が残っている`);
    await p.click('#steps button:nth-child(4)');
    await p.waitForSelector('.verdict', { timeout: 30000 });
    assert.match(await p.textContent('.verdict'), /このまま印刷できます/);
  },
  async 中止とやり直し() {
    const p = await open({ viewport: { width: 1280, height: 800 } });
    let s = '';
    for (let i = 0; i < 500; i++) {
      const pts = Array.from({ length: 60 }, (_, k) => { const a = k * 0.10472, r = 14 + 6 * Math.sin(k * 2.1 + i); return `${((i * 137) % 800 + r * Math.cos(a)).toFixed(1)},${((i * 91) % 600 + r * Math.sin(a)).toFixed(1)}`; });
      s += `<polygon points="${pts.join(' ')}" fill="hsl(${(i * 53) % 360} 60% ${30 + (i % 5) * 12}%)"/>`;
    }
    await p.setInputFiles('#file', { name: 'many.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600">${s}</svg>`) });
    await p.waitForSelector('.canvas2d [data-id]', { timeout: 60000 });
    await p.click('.busy-mark button:has-text("中止")', { timeout: 60000 });
    await p.waitForSelector('.busy-mark button:has-text("もう一度計算")');
    await p.waitForTimeout(800);
    assert.ok(await p.locator('.busy-mark:has-text("中止しました")').isVisible(), '止まったまま待つ');
    assert.match(await p.locator('.empty3d').textContent(), /中止した/);
    await p.screenshot({ path: `${OUT}/halt.png` });
    await p.click('.busy-mark button');
    await p.waitForSelector('.busy-mark button:has-text("中止")');
    await idle(p);
    assert.ok(await p.locator('.empty3d').isHidden(), 'やり直すと立体ができる');
  },
  async スマートフォン() {
    const p = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });
    await p.screenshot({ path: `${OUT}/m1.png` });
    await p.tap('text=さかな');
    await p.waitForSelector('.canvas2d [data-id]');
    await idle(p);
    await p.screenshot({ path: `${OUT}/m2.png` });
    // 道具と設定欄が、板に重ならない
    const over = await p.evaluate(() => {
      const r = (q) => document.querySelector(q).getBoundingClientRect(), b = r('.board');
      return ['.draw-btn', '.view-box'].filter((q) => { const o = r(q); return o.left < b.right && o.right > b.left && o.top < b.bottom && o.bottom > b.top; });
    });
    assert.deepEqual(over, [], '絵に重なる部品');
    await step(p, 3);
    await p.tap('button:has-text("絵の形")');
    await idle(p);
    await p.screenshot({ path: `${OUT}/m3.png` });
    await step(p, 4);
    await p.waitForSelector('.verdict', { timeout: 60000 });
    await idle(p);
    await p.screenshot({ path: `${OUT}/m4.png` });
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '横にはみ出さない');
  },
};
const only = process.argv.slice(2);
const results = await Promise.all(Object.entries(jobs).filter(([k]) => !only.length || only.includes(k)).map(async ([k, f]) => {
  const t0 = Date.now();
  try { await f(); console.log('   ', k, Date.now() - t0, 'ms'); return `OK  ${k}`; } catch (e) { process.exitCode = 1; return `NG  ${k}: ${e.message.slice(0, 600)}`; }
}));
console.log(results.join('\n'));
if (errors.length) { console.log('画面のエラー:\n' + [...new Set(errors)].join('\n')); process.exitCode = 1; }
await browser.close();
