# ジグソー工房（jigsaw-3d）

SVGの絵から、3Dプリンターで印刷できるジグソーパズルを作るウェブツールです。絵の処理はすべてブラウザーの中で行い、外部へは何も送りません。

**使う：https://yukimichi215.github.io/jigsaw-3d/**

## できること
1. SVGを取り込む（文字、線、切り抜きに対応。グラデーションは、色がくっきり分かれるものは色ごとに再現し、なめらかなものは平均した1色にする）。画像（PNG、JPEG）も使える。向いているのは、はっきりした色のイラスト、ロゴ、線画（12色以下、長いほうが1000ドット以上、できあがりの線が0.4mm以上）。写真や細かい絵は、元と違って見えることを画面で知らせる
2. 色を塗る、線や文字を描き足す、色ごとに高さを決める
3. 24個、100個などに、縦横の並びまたはばらばらな形で分割する
4. 印刷できるデータか確認し、STLや色つきの3MF（PrusaSlicer用、Bambu Studio・OrcaSlicer用）で保存する

## 手元で動かす
Node.js 22.18以上が必要です。

```
npm ci        # 部品の用意（初回だけ）
npm start     # 組み立てて起動。http://localhost:5173/ を開く
```

ポートを変えるときは `PORT=8080 npm start`。

## 確かめる
```
npm run check   # 書き間違いの検査
npm test        # 計算部分の検査
npm run verify  # ライブラリの安全確認
node scripts/ui-check.mjs   # 画面の自動操作（npm start で起動し、playwright がある環境で）
```

## 資料
- [開発の規則](RULES.md)
- [要件のまとめ](docs/requirements.md)
- [仕組み](docs/design.md)
- [ライブラリの安全確認の記録](docs/libraries.md)

## OFUSEのロゴについて
`public/ofuse-logo.svg` は株式会社Soziが提供する公式素材で、作者の[OFUSE](https://ofuse.me/yukimichi)への案内にだけ使っています。このツールの一部として自由に使えるものではないので、使うときは[OFUSE](https://ofuse.me/)の公式素材を入手し、その利用条件に従ってください。OFUSEがこのツールを推奨しているわけではありません。
