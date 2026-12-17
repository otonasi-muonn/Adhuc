# Adhuc

> **Code into Magic, Logic into Art.**

使うほど、自分のコードの見方が育っていく。

コードの状態を観測し、その観測方法を自分で追加・蓄積できる VS Code 拡張。構想は [CLAUDE.md](CLAUDE.md)。

## 構成

| | |
| --- | --- |
| `engine/` | Go 製の実行基盤。Starlark の観測プログラムを実行し、共通規格（JSON）で結果を出力する |
| `engine/observers/` | 組み込みの観測プログラム（利用者が追加するものと同じ仕組み） |
| `engine/GUIDE.md` | 観測プログラムの書き方（`adhuc guide` でも表示） |
| `extension/` | VS Code 拡張。エンジンを呼び出し、結果を種類ごとの汎用表現で表示する |

## 開発

必要なもの：Go 1.25+、Node.js 22+、VS Code

```sh
cd extension
npm install
npm run build        # エンジン（extension/bin）と拡張をビルド
```

VS Code でこのリポジトリを開き、F5（Run Adhuc）で拡張を起動。コマンドパレットの `Adhuc: Open` かステータスバーの `Adhuc` でパネルを開く。

```sh
cd engine && go test ./...                 # エンジンのテスト
cd extension && VSCODE_PATH=<Code.exe> npm test   # VS Code 上での一連の動作のテスト（VSCODE_PATH 省略時はダウンロード）
extension/bin/adhuc run --root <dir>       # CLI で観測結果（JSON）を確認
```

## 観測方法を追加する

`<プロジェクト>/.adhuc/observers/<id>.star` または `~/.adhuc/observers/<id>.star` に置くだけで反映される。

```python
title = "TODO コメント"

def observe():
    items = []
    for path in files("*.ts", "*.go"):
        for i, line in enumerate(read(path).splitlines()):
            if "TODO" in line:
                items.append({"message": line.strip(), "path": path, "line": i + 1})
    return {"kind": "findings", "items": items}
```

結果の種類は `metric` / `bars` / `table` / `findings` の4つ。`findings` は VS Code の「問題」パネルにも表示される。詳細は [engine/GUIDE.md](engine/GUIDE.md)。
