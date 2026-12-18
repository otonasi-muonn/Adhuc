# 開発者向けの説明

構想は [CLAUDE.md](../CLAUDE.md)、安全性の保証は [safety.md](safety.md)、測定は [measurements.md](measurements.md)。

## 構成

| | |
| --- | --- |
| `engine/` | Go 製の実行基盤（`adhuc` CLI）。Starlark の観測プログラムを観測ごとの子プロセスで実行し、共通規格（JSON）で結果を出す |
| `engine/syntax.go`・`engine/index.go` | TypeScript / JavaScript の構造（関数と文）を読む。tree-sitter（gotreesitter）の構文木を、ブロック・順序・入れ子・呼び出し・代入に絞る。索引は隔離されたプロセスで作り、内容ごとに保存する |
| `engine/observers/` | 最初から入っている観測。利用者が追加するものと同じ仕組み |
| `engine/GUIDE.md` | 観測プログラムの書き方と共通規格 v1（`adhuc guide` で表示） |
| `engine/SKILL.md` | AI エージェント向けのスキル（`adhuc skill`）。CLI と同じビルドから生成される |
| `extension/` | VS Code 拡張。星図・気付き・比較・棚、問題パネル、実行の許可、保存した見方、AI エージェントの設定 |
| `extension/media/model.js` | 観測どうしを組み合わせる中核：項目を文と関数に置く、場所を比べる、気付きを数える、名前で照らし合わせる、関数の似かた。DOM に依存せず、Node.js でもテストできる |
| `extension/media/sim.js`・`map.js`・`main.js` | 力学配置、星図の描画と操作、画面 |
| `.adhuc/observers/` | Adhuc 自身の開発のための観測（共通規格が Engine・GUIDE・Webview で揃っているか） |
| `tools/measure/` | 測定に使ったプログラム |

バージョンはそれぞれ独立している：拡張機能（`extension/package.json`、リリースのタグ）、エンジン（`EngineVersion`）、スキル（`SkillVersion`）、共通規格（`StandardVersion`）。後の 3 つは `engine/main.go` / `engine/standard.go` にあり、`adhuc version` で確認できる。

## ビルドとテスト

必要なもの：Go 1.25.6 以降、Node.js 22 以降、VS Code

```sh
cd extension
npm ci
npm run build        # このマシン用のエンジン（extension/bin）と拡張をビルド
npm test             # 組み合わせの計算（test/model.test.js：ビルドしたエンジンで実際に観測した結果を使う）と、
                     # VS Code を起動して、観測の追加から表示・許可・取り消し・見方の保存までの一連の動作を確かめる
npm run test:model   # 組み合わせの計算だけ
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

1. `extension/package.json` の `version` を上げる。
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
