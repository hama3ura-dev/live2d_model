# live2d_model

スマホ縦画面向けの Live2D モデルビューアです。トップページで絵を選ぶと、そのキャラクターのモデルが動きます。

- 何もしないと、待機モーション（呼吸・まばたき・小さな揺れ）
- 頭・おなか（ナナチはしっぽも）をタップ／なでると反応

## 構成

```
index.html            トップページ（キャラクター選択）
common/               共通のビューア（app.js, p2l.js, p2l_runtime.wasm）
nanachi/              ナナチ（index.html, nanachi.p2lrt, thumb.jpg）
test_model/           テストモデル（index.html, test_model.p2lrt, thumb.jpg）
```

キャラクターを増やすときは、`nanachi/` をコピーしてフォルダ名を変え、`index.html` の `data-model` と `<title>`、モデルファイル、`thumb.jpg` を差し替え、トップの `index.html` にカードを1つ追加します。

## 使用しているもの

- モデル作成: [PSD2Live](https://github.com/tsunehimatoi/psd2live)、[Live2D From Image](https://github.com/shino369/live2d-from-image)、See-through（レイヤー分け）
- `common/p2l.js`・`common/p2l_runtime.wasm`: PSD2Live の Web 書き出しに含まれるプレーヤー（p2l.js は MIT License）
- テストモデルの元画像: See-through 付属のサンプル画像（Apache License 2.0）
