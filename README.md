# Adhuc

**コードを、みせものに。** — *Code into Magic, Logic into Art.*

使うほど、自分のコードの見方が育っていく。

Adhuc は、開いているプロジェクトを一枚の地図として見せる VS Code 拡張です。どこにコードが集まっているか、長くなりすぎた関数はどこか、秘密情報らしい文字列が紛れていないか。コードの状態がひと目で分かります。

知りたいことが増えたら、普段使っている AI エージェントに「〜を Adhuc で見たい」と頼むだけで、新しい「観測」として地図に加わります。足した観測は保存され、コードが変わるたびに自動で更新されます。

![Adhuc の画面。中央がプロジェクトの地図、右が選んだ観測の詳細、下が観測の棚](docs/images/map.png)

> **Preview 版です。** 画面の言葉は日本語のみです。動作を確認した環境と制約は「[Preview 版の制約](#preview-版の制約)」を見てください。

## こんなときに

AI に実装を任せて機能を足していくうちに、1 つのファイルが 800 行を超えていた。動いているので困ってはいない。けれど Adhuc を開くと、地図の一角に長い光線が伸びていて、そこで初めて「このままでいいのか」と思う。

確かめたいことができたら、それを観測として足しておけば、次からは毎回 AI に聞かなくても見えるようになります。

## できること

- **地図で見る**：ディレクトリが内側の環、ファイルが外周の光線です。ファイルを編集しても配置は動かないので、変化だけが目に入ります。ファイルにマウスを乗せると各観測の結果が並び、クリックでファイルが開きます。環をクリックすると、そのディレクトリに潜ります。
- **観測を切り替える**：下の棚から観測を選ぶと、地図と詳細がその観測で描き直されます。観測が増えても画面は増えません（← → キーでも切り替え）。
- **観測を足す**：AI エージェントに頼むか、パネルの「＋」から。地図や表示の仕組みは Adhuc が用意するので、観測は「何を数えるか」を書くだけです。
- **問題パネルにも**：観測が「確認を勧める」とした項目は、VS Code の問題パネルにも出ます。

最初から入っている観測：

| 観測 | 見えるもの |
| --- | --- |
| コード量 | ファイルごと・言語ごとの行数 |
| 依存関係 | `package.json` / `go.mod` / `requirements*.txt` の依存パッケージ |
| 長い関数 | 60 行を超える関数（Go / TypeScript / JavaScript / Python） |
| 秘密情報・外部通信の候補 | API キーやトークンらしい文字列、外部と通信していそうなコード |

![長い関数の観測。該当するファイルが地図上で光る](docs/images/long-functions.png)

## はじめかた

1. **インストール**（どちらか）
   - [GitHub Releases](https://github.com/otonasi-muonn/Adhuc/releases) から `adhuc-<バージョン>.vsix` をダウンロードし、VS Code の拡張機能ビューの「…」→「VSIX からのインストール…」で選ぶ（またはターミナルで `code --install-extension adhuc-<バージョン>.vsix`）。
   - VS Code Marketplace：拡張機能ビューで「Adhuc」を検索し、「Install」を押す。いまは Pre-release 版だけを公開しているため、「リリース版がない」と表示されたら「Install Pre-Release」を選ぶ（またはターミナルで `code --install-extension otonasi-muonn.adhuc --pre-release`）。
2. **フォルダーを開く**。初回は Adhuc のパネルが自動で開きます。次からはステータスバーの「Adhuc」から開けます。

VS Code 1.90 以降で動きます。ほかに入れるものはありません（観測を動かすエンジンは拡張機能に入っています）。

## 観測を足す

### AI エージェントに頼む

コマンドパレットで **`Adhuc: Set Up for AI Agents`** を実行すると、Claude Code など（`~/.claude/skills` か `~/.agents/skills` を読むエージェント）に Adhuc の使い方が入ります。書き込む場所は実行前に確認され、既存のファイルは上書きせずに退避します。

あとは普段の会話で頼むだけです。

> 各ファイルの TODO の数を Adhuc で見たい

エージェントが観測を書いて動作を確かめると、棚に新しいタイルが現れます。

### パネルの「＋」から

![「＋」を押すと、見たいことを入力する欄が開く](docs/images/add-observer.png)

見たいことを書いて置き場所を選ぶと、作成待ちの観測がすぐ棚に現れ、AI エージェントへの依頼文がクリップボードに入ります。依頼文には書き方と確かめ方が含まれているので、どのエージェントにもそのまま貼り付けて渡せます。

### 自分で書く

観測は Python に似た言語（Starlark）で書く小さなファイルです。置くだけで Adhuc に現れます。

```python
title = "TODO コメント"

def observe():
    items = []
    for path in files("*.ts", "*.go"):
        for i, line in enumerate(read(path).splitlines()):
            if "TODO" in line:
                items.append({"label": line.strip(), "path": path, "line": i + 1})
    return [{"kind": "metric", "label": "TODO", "value": len(items), "unit": "件"},
            {"kind": "items", "label": "TODO の場所", "items": items}]
```

| 置き場所 | 使える範囲 |
| --- | --- |
| `<プロジェクト>/.adhuc/observers/<名前>.star` | そのプロジェクト（リポジトリと一緒に共有される） |
| `~/.adhuc/observers/<名前>.star` | 自分のすべてのプロジェクト |

書き方の詳細は [観測プログラムの書き方](engine/GUIDE.md) にあります。

## 安全性

観測は、ファイルを読むことしかできない隔離された環境で動きます。ファイルの書き込み、外部コマンド、ネットワークには触れられず、1 つの観測につき 10 秒・256 MB・出力 16 MB までに制限されます。

リポジトリに含まれる観測（`.adhuc/observers`）は、他人が書いたものかもしれません。Adhuc はプロジェクトごとに一度だけ実行してよいかを尋ね、許可するまで実行しません。許可しなくても最初から入っている観測は使えます。許可はパネルかコマンド `Adhuc: Disallow This Project's Observers` で取り消せます。VS Code の制限モードでは、許可があっても実行しません。

![リポジトリに含まれる観測を実行してよいかを尋ねる通知](docs/images/permission.png)

保証していることと保証していないことの一覧は [安全性](docs/safety.md) にあります。

## Preview 版の制約

- 画面の言葉は日本語のみです。
- 実際に操作して確認したのは Windows 11 と VS Code 1.151 です。macOS と Linux は、自動テスト（エンジンと、VS Code 上の一連の操作）が通ることだけを確認しています。VS Code 上の自動テストは、最新版と、対応する最も古い版（1.90）で行っています。
- エンジンは 6 種類（Windows・macOS・Linux の x64 / arm64）を同梱していますが、Windows と Linux の arm64 版、Intel Mac 版は、ビルドだけで実行は確かめていません。
- Windows 以外では、観測のメモリ上限を Adhuc 自身の監視だけで守っています。一度に大きなメモリを確保する観測は止めきれないことがあります。
- 観測の結果は、正規表現などによる近似です。秘密情報の観測は候補を示すもので、見つからないことは安全であることを意味しません。
- 観測の許可はフォルダーの場所ごとに記録されます。許可したフォルダーを消して同じ場所に別のリポジトリを置くと、許可が引き継がれます。
- マルチルートワークスペースでは、最初のフォルダーだけを観測します。リモート（SSH・WSL・Dev Containers）では確認していません。
- 見えるファイルは git が管理するもので最大 10 万個（git 外のフォルダーでは隠しファイルなどを除いて最大 2 万個）です。
- AI エージェント用の使い方（スキル）は、Claude Code で確認しています。

## 技術的な工夫

- **編集しても動かない地図**：各ファイルに同じ角度を名前順に割り当てています。実際のリポジトリの 35 回のコミットで測ると、ファイルの平均移動は大きさに比例させた場合の 5.90° に対して 3.42°、ファイルの追加・削除がないコミットでは 0.00° でした。
- **観測ごとに別のプロセス**：観測は 1 つずつ子プロセスで動き、時間・メモリ・出力量の上限を超えるとそれだけが止まります。Windows ではメモリの上限を OS（Job Object）が強制します。
- **軽さ**：Go の標準ライブラリ（約 1.1 万ファイル）で、最初から入っている 4 つの観測が 8.7 秒、このリポジトリなら 0.2 秒で終わります。

測定の条件と結果は [測定の記録](docs/measurements.md) にあります。

## ライセンス

[MIT](LICENSE)。拡張機能に同梱しているサードパーティのソフトウェア（Go のランタイム、Starlark など）のライセンスは、拡張機能内の `THIRD_PARTY_NOTICES.txt` にあります。

開発・ビルド・リリースの手順は [開発者向けの説明](docs/development.md) にあります。

---

**In English**: Adhuc is a VS Code extension that shows your project as a map — where code piles up, which functions grew long, what looks like a leaked secret — and lets you add your own "observers" (small Starlark programs, or just ask your AI agent). Observers run sandboxed, with time, memory and output limits, and a repository's own observers run only after you allow that project. This is a preview; the UI is in Japanese only.
