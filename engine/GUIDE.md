# Adhuc 観測プログラムの書き方

観測プログラムは1つの `.star` ファイル（Starlark：Pythonによく似た言語）です。
置くだけで Adhuc に表示されます。本体や画面のコードを変更する必要はありません。

## 置き場所

| 場所 | 対象 |
| --- | --- |
| `<プロジェクト>/.adhuc/observers/<id>.star` | そのプロジェクトだけ |
| `~/.adhuc/observers/<id>.star`（`ADHUC_HOME` で変更可） | すべてのプロジェクト |

ファイル名（`<id>`）が観測方法の名前になります。同じ名前なら プロジェクト > ユーザー > 組み込み の順で上書きします。

## 最小の例

```python
title = "TODO コメント"                         # 省略時はファイル名
description = "TODO / FIXME が残っている場所"    # 省略可

def observe():
    items = []
    for path in files("*.go", "*.ts", "*.py"):
        for i, line in enumerate(read(path).splitlines()):
            if "TODO" in line or "FIXME" in line:
                items.append({"message": line.strip(), "path": path, "line": i + 1})
    return {"kind": "findings", "items": items}
```

`observe()`（引数なし）を定義し、**観測結果（dict）またはそのリスト**を返します。

## 使える関数

これ以外の方法でファイル・ネットワーク・環境変数などにはアクセスできません。

| 関数 | 説明 |
| --- | --- |
| `files(*patterns)` | ワークスペースのファイルパス一覧（`/` 区切りの相対パス）。git リポジトリでは git が管理するファイル（追跡中、または未追跡で `.gitignore` の対象外）。git リポジトリ以外では隠しファイルと `node_modules` を除くファイル。`"*.go"` のように `/` を含まないパターンは全階層のファイル名に、`"src/**/*.ts"` のように `/` を含むパターンはパス全体に一致。引数なしで全ファイル |
| `read(path)` | ファイルの内容（文字列）。`files()` が返すパスのみ読める。バイナリは `""`。4MB超のファイルも `""` になり、結果に「読めなかったファイル」として表示される |
| `re.findall(pattern, text)` | 一致した文字列のリスト（グループが1つならそのグループ、複数ならタプル） |
| `re.search(pattern, text)` | 最初の一致。なければ `None`、あれば `(全体, グループ1, ...)` のタプル。`m[1]` でグループを取得 |
| `re.sub(pattern, repl, text)` | 置換。後方参照は `$1` |
| `json.decode(text)` / `json.encode(value)` | JSON の読み書き |
| `print(...)` | デバッグ出力（Adhuc のカードに表示） |

正規表現は Go (RE2) の構文です。後方参照や先読みは使えません。

## 観測結果の種類

`"kind"` で表現が決まります。未知のフィールドはエラーになります。`label` はどの種類でも省略可。

### metric — 1つの値

```python
{"kind": "metric", "label": "合計", "value": 1234, "unit": "行"}   # value は数値か文字列
```

### bars — 項目ごとの量（横棒グラフ）

```python
{"kind": "bars", "label": "大きいファイル", "unit": "行",
 "items": [{"label": "src/app.ts", "value": 812, "path": "src/app.ts"}]}
```

項目は返した順に表示されます。並べ替えは観測プログラム側で行ってください。`path` / `line` があればクリックでファイルを開けます。

### table — 表

```python
{"kind": "table", "columns": ["name", "version"],
 "rows": [["react", "18.2.0"], ["vite", "5.0.0"]]}   # セルは文字列・数値・真偽値・None
```

### findings — 場所を持つ指摘

```python
{"kind": "findings",
 "items": [{"message": "TODO が残っている", "path": "src/app.ts", "line": 42, "severity": "warning"}]}
```

`severity` は `"info"`（既定）/ `"warning"` / `"error"`。`path` を持つ指摘は VS Code の「問題」パネルとエディタにも表示されます。

複数の結果を返すときはリストにします：`return [metric, bars]`

## 制限と失敗時の扱い

- 観測プログラムは1つずつ別のプロセスで動きます。実行時間は10秒、メモリは512MBまでで、超えると停止されます。
- エラーになっても他の観測プログラムには影響しません。エラー内容（行番号つき）がカードに表示されます。
- 1つの結果に含められる `items` / `rows` は2000件まで。超えた分は切り捨てられます。返せる観測結果は50個まで、文字列は4096バイトまでです。
- `path` には `files()` が返すパスだけを使えます（存在しないファイルや無視されたファイルはエラー）。
- `files()` と `read()` で実際に参照したファイルの数を Adhuc が数えて表示します。1つも参照しなかった観測は「対象なし」として扱われ、0件の結果とは区別されます。
- `load()`、ファイルの書き込み、外部コマンドの実行はできません。
- 結果はコードの良し悪しを決めるものではなく、判断するための情報として扱ってください。

## 確認

```sh
adhuc run --root . --only <id>
```

で、その観測プログラムだけを実行した結果（JSON）を確認できます。
