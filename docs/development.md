# 開発者向けの説明

構想は [CLAUDE.md](../CLAUDE.md)、安全性の保証は [safety.md](safety.md)、測定は [measurements.md](measurements.md)。

## 構成

| | |
| --- | --- |
| `engine/` | Go 製の実行基盤（`adhuc` CLI）。Starlark の観測プログラムを観測ごとの子プロセスで実行し、共通規格（JSON）で結果を出す |
| `engine/syntax.go`・`engine/index.go` | TypeScript / JavaScript の構造（関数と文）を読む。tree-sitter（gotreesitter）の構文木を、ブロック・順序・入れ子・呼び出し・代入に絞る。索引は隔離されたプロセスで作り、内容ごとに保存する |
| `engine/history.go` | Git の履歴（`adhuc history`）。コミットの一覧と変更の行数、指定したコミットの構造を、1 行ずつの JSON で出す。作業ツリーには触れない |
| `engine/watch.go` | 今の観測を過去のコミットに動かす（`adhuc history --observe`）。1 つの子プロセスが多くのコミットを受け持ち、読んだ内容を blob ID で使い回す |
| `engine/observers/` | 最初から入っている観測。利用者が追加するものと同じ仕組み |
| `engine/GUIDE.md` | 観測プログラムの書き方と共通規格 v2（`adhuc guide` で表示）。AI エージェントが読む仕様でもある |
| `engine/SKILL.md` | AI エージェント向けのスキル（`adhuc skill`）。CLI と同じビルドから生成される |
| `extension/` | VS Code 拡張。星図・履歴・気付き・比較・観測の一覧、問題パネル、実行の許可、保存した見方、AI エージェントの設定 |
| `extension/media/model.js` | 観測どうしを組み合わせる中核：項目を文と関数に置く、場所を比べる、気付きを数える、名前で照らし合わせる、関数の似かた。DOM に依存せず、Node.js でもテストできる |
| `extension/media/past.js` | 過去の組み立て：エンジンから届いた構造を blob ID で持ち、コミットごとに今と同じ形の観測結果を作る。2 つの時点の差も数える。DOM に依存しない |
| `extension/media/trend.js` | 観測の推移：開いている観測 1 つについて、コミットごとの結果を受け取り、数か「ない理由」として返す。DOM に依存しない |
| `extension/media/timeline.js` | 履歴の一覧と、星図の下の再生・グラフ |
| `extension/media/sim.js`・`map.js`・`main.js` | 力学配置、星図の描画と操作、画面 |
| `.adhuc/observers/` | Adhuc 自身の開発のための観測（共通規格が Engine・GUIDE・Webview で揃っているか） |
| `tools/measure/` | 測定に使ったプログラム |
| `tools/webview/` | Webview をブラウザで開くための台（下の「画面の確認」） |

バージョンはそれぞれ独立している：拡張機能（`extension/package.json`、リリースのタグ）、エンジン（`EngineVersion`）、スキル（`SkillVersion`）、共通規格（`StandardVersion`）。後の 3 つは `engine/main.go` / `engine/standard.go` にあり、`adhuc version` で確認できる。

## 技術の要点

- **観測どうしが出会う場所**：観測は互いを知らない。共通規格が決めているのは、項目が「どこにあるか」（ファイルと行）と「何か」（`key`）だけ。Adhuc は構文解析した構造（関数と文、文が属するブロックと順序、入れ子）に項目を置き、ある特徴が現れる場所ごとに、同じ文と、同じブロックで後に続く文を数えて比べる。
- **純粋な Go の構文解析**：tree-sitter の文法を Go だけで動かす [gotreesitter](https://github.com/odvcencio/gotreesitter) を使い、6 プラットフォームのエンジンを C コンパイラなしで作れる構成を保つ。
- **同じ内容は 1 回しか解析しない**：構造を Git のオブジェクトの番号（blob ID）で保存する。履歴の中で同じ内容のファイルは、どのコミットにあっても 1 回だけ読む。どれだけ減るかは [measurements.md](measurements.md) の 10。
- **時間が変わっても動かない星図**：今の星図を基準にして、どの星にも場所を 1 つだけ決める。過去にしかない星は、今の星を避けて場所を探し、一度決まったらそこに留まる。
- **今の観測を、過去にそのまま動かす**：プログラムを固定し、コードだけを過去に差し替える。作業ツリーには触れない。

## ビルドとテスト

必要なもの：Go 1.25.6 以降（`engine/go.mod`）、Node.js 22 以降と npm、git（エンジンは git でファイルを数え、テストは git リポジトリを作る）、VS Code 1.90 以降。
C コンパイラは要らない（`CGO_ENABLED=0`）。Windows・macOS・Linux のどれでも同じ手順で動く。clone した直後に必要なのは `npm ci` だけで、
Git 管理外のファイルに頼るものはない（`extension/bin`・`out`・`THIRD_PARTY_NOTICES.txt` などはすべてビルドで作られる）。

```sh
cd extension
npm ci
npm run build        # このマシン用のエンジン（extension/bin）と拡張をビルド
npm test             # 組み合わせと過去の計算（test/*.test.js：ビルドしたエンジンの実際の結果を使う）と、
                     # VS Code を起動して、観測の追加から表示・許可・取り消し・見方の保存・履歴までの一連の動作を確かめる
npm run test:model   # 計算だけ（VS Code を起動しない）
npm run package      # 全プラットフォームのエンジンを入れた adhuc-<version>.vsix を作る
```

```sh
cd engine && go test ./...                        # エンジンのテスト
extension/bin/adhuc run --root <dir> --only <id>  # CLI で観測結果（JSON）を確認
extension/bin/adhuc run --root <dir> --syntax     # 構造の索引も含めた結果
extension/bin/adhuc syntax <file>                 # 1 ファイルの構造（観測の syntax() が返すもの）
```

- VS Code でこのリポジトリを開き、F5（Run Adhuc）で拡張を起動できる。
- `npm test` はテスト用の VS Code をダウンロードする。手元の VS Code を使うときは `VSCODE_PATH=<Code の実行ファイル>` を指定する。

| 環境変数 | 意味 |
| --- | --- |
| `ADHUC_HOME` | ユーザーの観測などの置き場所（既定 `~/.adhuc`）。試すときは使い捨ての場所にすると、自分の観測を汚さない |
| `ADHUC_CACHE` | 構造の保存先（既定は OS のキャッシュ置き場の `adhuc/syntax`） |
| `VSCODE_PATH` / `VSCODE_VERSION=min` | `npm test` で使う VS Code（手元のもの / 対応する最も古い版） |
| `ADHUC_AGENTS_HOME` | 統合テスト専用。スキルを書き込むホームを差し替える |

## 画面の確認

Webview（`extension/media/`）には自動テストがない。組み合わせの計算（`model.js`）は `npm run test:model` で確かめ、画面は実際に見て確かめる。

- **ブラウザで**（速い）：`node tools/webview/serve.js <プロジェクト>` を動かして http://127.0.0.1:8765/tools/webview/ を開く。`extension/media/*` をそのまま読み込み、観測結果も履歴も実際のエンジンが答える（そのプロジェクトに含まれる観測も実行する）。
  「前回からの変化」は、古いコミットの観測結果から `node tools/webview/snapshot.js old.json > tools/webview/baseline.json` を作り、`?baseline=baseline.json` で見る。
  `node --check` では見つからない実行時のエラー（同じ名前の関数を 2 つ書いて地図が描かれなくなった、など）はコンソールに出る。
  ツアーは `node tools/webview/tour.js > tools/webview/tour.json`（`extension/` で `npm run build` のあと）を作り、`?tour=1` で始まる。
  編集したときの星の動きは `tools/webview/stability.html?a=<前>.json&b=<後>.json` で測る（[measurements.md](measurements.md) の 7）。
  ヘッドレス Chrome を CDP で動かして撮るときは、キャッシュを切る（`Network.setCacheDisabled`）。切らないと古い `map.js` を測ってしまう。
- **VS Code で**：F5（Run Adhuc）。別のプロファイルで開くなら
  `code --extensionDevelopmentPath=<リポジトリ>/extension --user-data-dir <使い捨て> --disable-extensions <開くフォルダー>`。
  新しいプロファイルは AI 機能の案内（サインイン）を出すので、`<使い捨て>/User/settings.json` に
  `{"chat.disableAIFeatures": true, "workbench.startupEditor": "none"}` を置いておく。
  パネルのスクリプトは、パネルを閉じて開き直すまで古いまま。

## 設計の要点

CLAUDE.md の構想を、0.3.0 以降は次の形にした（理由は各コミットのメッセージにも残してある）。

- **観測どうしは互いを知らない。** 共通規格が共有するのは、項目の場所（`path` と `line`）と名前（`key`）だけ。
  `line` は構造の索引で文と関数に置かれ、そこで別々の観測が出会う。`key` は観測どうしの照らし合わせに使う。画面は観測の種類ではなく、結果の形と場所だけを知っている。
- **構造の索引はエンジン、組み合わせは画面。** エンジンは TS / JS を gotreesitter（Go だけで動く tree-sitter）で読み、関数と文（ブロック・順序・入れ子・呼び出し・代入）に絞って渡す。
  比べる・気付き・照合・似かたは `model.js` が計算するので、特徴を選び直しても往復がない。組み合わせを変えるなら `model.js` を、表示を変えるなら `map.js`・`main.js` を触る。
- **比べる範囲の定義。** ある場所の「周り」は、同じ文と、同じブロックで次の同じ特徴までに続く文（その中の入れ子は区別。最大 200 文）。資料の実験（`ctx.beginPath` 3/4、`state.isLoading` 4/5・3/5、入れ子の `sendDone`）はこの定義で再現する（`test/model.test.js`）。
- **索引は観測より先に、隔離して作る。** リポジトリのファイルを読む処理なので、観測と同じく子プロセスで上限つき。内容のハッシュで保存するので、観測の `syntax()` も編集後の再観測も解析し直さない。
- **保存した見方は `.adhuc/views.json` のデータ。** 特徴の ID（`call:ctx.beginPath`、`o:<観測>/<一覧の label>#<key>` など）で指す。ID の形を変えると保存した見方が見つからなくなる。
- **過去は今と同じ形に組み立てる。** エンジンは指定されたコミットの構造だけを返し、画面（`past.js`）が今の観測結果と同じ形にする。だから星図・関数の詳細・比べる・気付きは、過去のための別の実装を持たない。再生では 1 コミットごとにこれを作るので、過去には軽いモデル（`model.js` の `outline`）を使う。関数の一覧と似かたに要るものだけを先に作り、比べる・気付きが求めたときに全部を作る。中身は今のモデルと同じ（`test/past.test.js`）。
- **今の観測を、過去にもそのまま動かす。** プログラムを固定し、コードだけを過去に差し替える。だからどの時点も同じ方法で測れ、観測を書く人は過去のことを考えなくてよい。
  観測がどのファイルに依存するかは仮定せず、コミットごとにプログラム全体を動かす。ファイル単位に分けて結果を使い回す案（MapReduce 型）は、`files()` の一覧や複数ファイルの関係に頼る観測で正しさを保証できず、測ったところ丸ごと動かしても足りたので採らなかった。
  速くしているのは周りだけ：プロセスの起動を共有し、同じ blob の内容と構造を使い回す。どちらも Starlark では書き換えられない値なので、結果は変わらない。
- **過去の観測結果はディスクに保存しない。** 数え直しが速く、鍵（プログラム・エンジンの版・コミット）を間違えて古い結果を出す危険も、過去のコードの断片が残る場所も増やさずに済む。画面では「観測の ID と方法（プログラムのハッシュ）」ごとに持ち、方法が変われば別のものとして数え直す。
- **数がない理由を、0 にしない。** 推移の 1 点は、値か、`none`（まだ）・`waiting`（数えている）・`skipped`（対象なし）・`error`（失敗）・`absent`（この値を返さなかった）のどれか。グラフはそこで線を切る。
- **止まっている星は 1 回だけ描く。** 過去を見ている間は、ほとんどの星が固定されている。それらを 1 枚の層に描いておき、動く星だけを毎フレーム重ねる（`map.js` の `draw` / `paint`）。線や円を 1 本の長いパスにまとめる方法は、CPU は楽になるが GPU が遅くなり、フレーム数が減ったのでやめた。
- **履歴は常駐させず、1 回ごとのプロセスで読む。** `adhuc history` は一覧を先に、変更の行数をあとから流す。コミットの構造は、押されたものとその前後だけを頼む（再生中は少し先まで）。次の頼みが来たら前のプロセスを止め、番号の合わない答えは捨てる。保存は blob ID が鍵なので、同じ内容は 1 回しか解析しない。常駐させる案は、保存済みのときの 1 回が 0.15〜0.35 秒で足りたので採らなかった。
- **星の場所は 1 つ。** 過去を見ている間は今の星図が基準で、今もある星は今の場所に、過去にしかない星は今の星（まだ生まれていないものも）を避けた場所に置き、一度決めたら動かさない（`map.js` の `enterPast` / `placeOf`）。カメラも、全部が見えている限り動かさない。固定した星は衝突の計算からも外している（外さないと、再生中にコミットごとに約 70 ms 止まる）。
- **2 つの基準を混ぜない。** 「前回見たときから」は今を見ているときだけ、「前のコミットから」は過去を見ているときだけ、同じ場所に出す。色も分ける（今は緑、過去と時間の操作は黄色）。過去を見ている間は今の状態（`main.js` の `present`）をそのまま脇に置き、「見た」記録も書かない。
- **いつも見えるのは星図と履歴だけ。** 並べ方・凡例・読み直しは「凡例と表示」に、観測・保存した見方・気付きはタブの中に置く。何かをいつも見えるようにする前に、なくて困るかを考える。
- **前回からの変化の基準は「利用者が見た状態」。** 画面が観測結果を 1.5 秒以上表示したあとに操作があれば、その結果の要約（関数ごとの文の数と特徴のハッシュ、ファイルの大きさ、観測の値と項目 ID、保存した見方の数、気付きの ID）を `context.storageUri/seen.json` に保存する。
  比べる相手は「この訪問が始まる前に見た最新のもの」（パネルを開いたとき、10 分操作がなかったあと、「確認済みにする」で訪問が切り替わる）。観測が失敗・停止したときは前回の正常な値を残す。観測の方法（組み込みはエンジンの版、ほかは観測ファイルのハッシュ）や構造の読み方が変わったら比べない（`model.js` の `snapshot` / `changes` / `mergeSnapshot`）。
- **構造の索引はパネルがあるときだけ。** パネルがなければ `--syntax` を付けずに観測し（問題パネルとステータスバーには十分）、閉じたら索引を手放す。sagyo-sns 規模（TS/JS 241 ファイル）で報告は 6.3 MB → 179 KB。
- **数えた事実だけを示す。** 規則から外れた場所も「問題」とは書かない。良し悪しの判定は利用者に残す。
- **ツアーは本物を見せる。** サンプル（`media/tour.txt`、段階ごとの AI への依頼とファイル）を、拡張機能が一時フォルダーに書き出して同梱のエンジンで観測する（`src/tour.ts`。利用者の観測は混ぜない、一時フォルダーの場所は報告に残さない）。画面は星図も数字も気付きもその結果から作り、物語の文（「toggleTodo だけ保存していない」など）は、数えた結果がその通りのときだけ出す。`test/tour.test.js` が、エンジン・サンプル・`model.js` のどれが変わっても物語と結果がずれないことを確かめる。ツアー中は利用者の記録（前回確認・保存した見方・画面の状態）に書き込まず、開くコードは読み取り専用の `adhuc-tour:` 文書。
- **変わったものだけが動く。** 今のコードの再観測で星の半分以上が前と同じなら、コードが変わっていない星を固定し（`map.js` の `hold`）、追加・変更された星だけを動かす。並べ方を動かすと固定を解く。変更の判定は、関数ごとの文の数・特徴・各文の 1 行目のハッシュ（`snapshot` の 3 つ目は後から足したもので、ない記録とも比べられる）。
- **星図で省略した関数（2,500 個を超えた分）** は、それを含む関数かファイルの星に置き換えて、選択・移動・強調を受ける（`map.js` の `onMap`）。

## 既知の課題と未決事項

- 関数より細かい構造は TypeScript / JavaScript だけ。構文であって意味ではない（`obj.save()` の呼び先は分からない）。
- Webview の自動テストはない（上の「画面の確認」）。
- 「前回からの変化」の訪問の区切り（10 分）と「見た」とみなす条件（1.5 秒＋操作）は仮の値。実際の初見の利用者では確かめていない。
- 文言・画面・ツアーは Antigravity にも実際の画面で評価してもらい、直した（履歴を入れた版は 14 枚で 12 件の指摘）が、初めての人が実際に理解できるかは確かめていない。
- 27 万行規模（excalidraw）では、画面のひとまとまりの処理が約 0.5 秒かかる（Worker には移していない）。履歴の再生では、目安の 80 秒より長くなり、メモリが約 1 GB まで増える。
- vscode・TypeScript の規模では、画面（再生・移動・描画）を測っていない。エンジンだけを測った（[measurements.md](measurements.md) の 10）。
- 履歴は first-parent の一本道だけ。名前を変えた関数は、過去と今で別の星になる。
- 過去の観測は、開いた 1 つだけを数える。パネルを開き直すと数え直す。シンボリックリンク・LFS の中身は過去では見えず、`core.autocrlf` で改行を変換している環境ではファイルのバイト数も今と違う（行数は同じ）。
- 編集したときの星の動きは、変わっていない星を固定して 0 px にした（[measurements.md](measurements.md) の 7）。ファイルの半分以上が入れ替わったときは全体を組み直す。「書き方の近さ」に寄せたときの形の変わり方は、ファイルをまたいで似た関数が少ないリポジトリでは小さい。
- 名前の変更・ファイルの移動は「削除＋追加」になる。名前のない関数の ID は同じファイルの中の順番を含むので、順番が変わると別の関数として扱われることがある。ステータスバーの数はファイルの大きさだけで比べる目安。
- 気付きの並べ方（スコア）は、Adhuc・Code Grimoire・excalidraw を見て調整したヒューリスティック。
- macOS / Linux の実際の画面は確認していない（CI だけ）。
- 再生の計測が 1 回だけ終わらなかったことがある。原因は分かっておらず、16 回繰り返しても再現していない（[measurements.md](measurements.md) の 9「確かめられていないこと」）。
- 測定の条件と数値は [measurements.md](measurements.md)。検出できないことと上限は [limitations.md](limitations.md)。
- `npm run package` は VSIX に入るファイルを許可リストで確かめ、ビルドしたマシンのパスが含まれていれば失敗する。同梱するサードパーティのライセンス（`THIRD_PARTY_NOTICES.txt`）は、ビルドしたバイナリが実際に含むモジュールから生成する。

## CI/CD

GitHub Actions の標準ランナー（公開リポジトリでは無料）だけを使う。

| ワークフロー | いつ | 何を |
| --- | --- | --- |
| `.github/workflows/ci.yml` | main への push、Pull Request | エンジンのテストと VS Code 上のテストを Windows・macOS・Linux で実行（VS Code は最新版と、`package.json` が対応を宣言する最も古い版）し、VSIX を作って成果物に残す（14 日） |
| `.github/workflows/release.yml` | `vX.Y.Z` のタグの push | タグを確かめ、CI をすべて実行し、成功したら GitHub Releases と VS Code Marketplace に公開する |

公開の安全策：

- タグは `extension/package.json` の版と一致し、main 上のコミットを指していなければならない。
- テストか VSIX の作成が一つでも失敗すれば、どちらにも公開しない。
- GitHub Releases は組み込みの `GITHUB_TOKEN`（そのジョブだけ `contents: write`）で公開する。保存されたトークンはない。
- Marketplace は Trusted Publishing（OIDC）で公開する。認証情報は実行のたびに発行され、15 分で失効する。ポリシーで許可するのは、このリポジトリの `release.yml` の、`marketplace` 環境で動くジョブだけ。
- ワークフローの権限は既定で読み取りのみ。使う Action は GitHub 公式のものだけで、コミットのハッシュで固定している。
- GitHub Releases と Marketplace の公開は互いに独立している。片方が失敗しても、もう片方は公開される（失敗したジョブは「Re-run failed jobs」でやり直せる。Marketplace は同じ版を二重に公開しない）。

## リリースの手順

1. `extension/package.json`（と `package-lock.json`）の `version` を上げる。README の「はじめかた」は通常のリリースを「インストール」で入れる手順になっている。奇数の minor（Pre-release）を出すときは、Pre-release の入れ方を書き足す（0.3.0 の README が例）。
   - README の画像（`docs/images/`）は、タグの時点のものが Marketplace に表示される（`--baseImagesUrl` がタグを指す）。画像を差し替えるときは、タグより前のコミットに含める。
   - Marketplace は `major.minor.patch` だけを受け付ける。VS Code の推奨に従い、**minor が奇数なら Pre-release、偶数なら通常のリリース**として公開する（例：`0.1.x` は Pre-release、`0.2.0` は通常のリリース）。
   - Marketplace に Pre-release 版しかないと、「Install」を押しても「リリース版がない」と表示され、「Install Pre-Release」を選び直す必要がある（CLI では `--pre-release` が必要。0.1.0 のときに VS Code 1.151 で確認）。0.2.0 からは通常のリリースがあるので、この手順は要らない。
   - Preview という位置付け（Marketplace の Preview 表示、GitHub Releases の題名の「Preview」）は `package.json` の `preview` で決まり、版の番号とは関係しない。
2. `CHANGELOG.md` に `## <version>` の節を書く（リリースノートになる。なければ GitHub が自動で作る）。
3. commit して main に push し、CI が通ったらタグを push する。

```sh
git tag v0.1.1
git push origin v0.1.1
```

あとは `release.yml` が公開まで行う。進み具合は GitHub の Actions タブか `gh run watch` で見られる。

## Marketplace に公開できるようにする（初回のみ）

GitHub Releases への公開は、この設定がなくても動く。

1. **Publisher を作る**：https://marketplace.visualstudio.com/manage に Microsoft アカウントでサインインし、「Create publisher」で ID を `otonasi-muonn`（`extension/package.json` の `publisher` と同じ）にして作成する。ID は後から変えられない。
2. **GitHub に環境を作る**：リポジトリの Settings → Environments → New environment で `marketplace` を作る。Deployment branches and tags を「Selected branches and tags」にして、タグのルール `v*` を追加する（タグ以外から使えないようにする）。公開のたびに承認したい場合は Required reviewers に自分を加える。
3. **Trusted Publishing のポリシーを作る**：Marketplace の管理ページで publisher を開き、Trusted Publishing → Create で次を入力する。
   - Policy name：`Release workflow`
   - Repository owner：`otonasi-muonn`
   - Repository：`Adhuc`
   - Workflow：`release.yml`
   - Environment：`marketplace`
4. **公開を有効にする**：リポジトリの Settings → Secrets and variables → Actions → Variables で、`MARKETPLACE_PUBLISH` を `true` にする。

これ以降のタグの push で Marketplace にも公開される。すでに GitHub Releases にだけ公開した版を Marketplace に出すときは、Actions タブでその版の Release の実行を開き「Re-run all jobs」を選ぶ（GitHub Releases は公開済みなので何もしない）。

任意：Settings → Rules → Rulesets で `v*` のタグに対するルールセットを作り、更新と削除を制限しておくと、公開済みのタグが付け替えられることを防げる。
