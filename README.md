# Adhuc

> **コードを、みせものに。** — *Code into Magic, Logic into Art.*

使うほど、自分のコードの見方が育っていく。

コードの状態を軽く・速く見せ、知りたいことを後から「観測」として足していける VS Code 拡張。構想は [CLAUDE.md](CLAUDE.md)。

## 画面

- **地図**：ディレクトリが内側の環、ファイルが外周の光線。各ファイルは名前順に同じ角度を持つので、コードを編集しても配置は動かない（ファイルの追加・削除だけが近くを少しずらし、アニメーションで追える）。
- **棚**：観測ごとのタイル。選んだ観測（レンズ）だけが地図と詳細に表示されるので、観測が増えても画面は増えない。←→ で切り替え。
- **詳細**：選んだ観測の値・一覧・表。場所を持たない観測は地図を使わず、詳細が画面全体に出る。
- `warning` / `error` の項目は VS Code の「問題」パネルにも出る。

## 構成

| | |
| --- | --- |
| `engine/` | Go 製の実行基盤。Starlark の観測プログラムを観測ごとの子プロセスで実行し、共通規格（JSON）で結果を出す |
| `engine/observers/` | 標準の観測（すべての利用者向け）。利用者が追加するものと同じ仕組み |
| `engine/GUIDE.md` | 観測プログラムの書き方と共通規格 v1（`adhuc guide`） |
| `engine/SKILL.md` | AI エージェント向けのスキル（`adhuc skill`）。CLI と同じビルドから生成される |
| `extension/` | VS Code 拡張。地図・棚・詳細、問題パネル、AI エージェントの設定 |
| `.adhuc/observers/` | Adhuc 自身の開発のための観測（例：共通規格が Engine・GUIDE・Webview で揃っているか） |

## 開発

必要なもの：Go 1.25+、Node.js 22+、VS Code

```sh
cd extension
npm install
npm run build        # エンジン（extension/bin）と拡張をビルド
```

VS Code でこのリポジトリを開き、F5（Run Adhuc）で拡張を起動。ステータスバーの `Adhuc` か `Adhuc: Open` でパネルを開く。

```sh
cd engine && go test ./...                        # エンジンのテスト
cd extension && VSCODE_PATH=<Code.exe> npm test   # VS Code 上での一連の動作のテスト
extension/bin/adhuc run --root <dir>              # CLI で観測結果（JSON）を確認
```

## 観測を追加する

- **AI エージェントに頼む**：`Adhuc: Set Up for AI Agents` で、Claude Code（`~/.claude/skills`）や `~/.agents/skills` を読むエージェントにスキルを入れる（書き込む場所を確認してから実行。既存のスキルは上書きせず `~/.adhuc/backup` に移す）。以後は普段の会話で「〜を Adhuc で見たい」と頼むだけでよい。
- **Adhuc から**：棚の「＋」で見たいことを書くと、作成待ちの観測が棚に現れ、エージェントへの依頼文がコピーされる。
- **自分で書く**：`<プロジェクト>/.adhuc/observers/<id>.star` か `~/.adhuc/observers/<id>.star` に置くだけ。

```python
title = "TODO コメント"

def observe():
    items = []
    for path in files("*.ts", "*.go"):
        for i, line in enumerate(read(path).splitlines()):
            if "TODO" in line:
                items.append({"label": line.strip(), "path": path, "line": i + 1, "severity": "info"})
    return [{"kind": "metric", "label": "TODO", "value": len(items), "unit": "件"},
            {"kind": "items", "label": "TODO の場所", "items": items}]
```

結果の形は `metric` / `items` / `table`。共有するのは「どのファイルの何行目か」だけで、値の意味は観測ごと（[engine/GUIDE.md](engine/GUIDE.md)）。

## 安全性：何を保証し、何を保証しないか

観測プログラム（組み込み・ユーザー・プロジェクトのどれも）は信頼しない前提で動かす。

| 保証すること | 方法 |
| --- | --- |
| ファイルの書き込み・外部コマンド・ネットワーク・環境変数・時刻にアクセスできない | Starlark に I/O がなく、使えるのは `files` / `read` / `re` / `json` / `skip` だけ |
| 読めるのは git が管理するファイルだけ（git 外のフォルダでは隠しファイル等を除く） | git が失敗したら観測しない（範囲を広げない）。読み取りは `os.Root` 経由 |
| 結果のパスは読めるファイルだけ。画面は結果に出たファイルしか開かない | Engine の検証と拡張の照合 |
| 1観測 10 秒・256 MB、同時に最大4つ（CPU の半分まで） | 観測ごとの子プロセス。時間切れは強制終了。メモリは Windows では OS（Job Object）が上限を強制 |
| 上限を超えた観測は、変更されるまで自動では再実行しない | 拡張が保留する |
| ワークスペースの設定で Engine の実行ファイルを差し替えられない | `machine` スコープ＋ユーザー設定だけを読む（統合テストで確認） |

保証しないこと：

- 観測結果の意味的な正しさ（正規表現による近似など）。作者（組み込み／ユーザー／プロジェクト）と観測プログラムへのリンクを表示する。
- セキュリティ系の観測は「候補」の提示であり、見つからないことは安全の保証ではない。
- 読めるファイル（コミットされた秘密情報を含む）を観測が読み、手元の画面に表示すること。
- **Windows 以外では、メモリ上限は Adhuc 自身の監視だけ**で、一度に大きなメモリを確保する観測を止めきれないことがある（実測：監視だけでは 4 GB の一括確保を6回中3回止められなかった）。
- **Workspace Trust には頼れない**：拡張は「信頼されていないワークスペースでは動かない」と宣言しているが、この開発環境の VS Code では新しく開いたフォルダが確認なしに「信頼済み」となり（`isTrusted: true` を実測）、リポジトリ由来の観測も実行された。防御はあくまで上の隔離による。
