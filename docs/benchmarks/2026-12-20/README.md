# 2026-12-20 の測定の元データ

[measurements.md](../../measurements.md) の 10 章の数値は、ここのファイルから取った。対象のコミットと測り方も 10 章にある。

| ファイル | 中身 | 作ったもの |
| --- | --- | --- |
| `<リポジトリ>-<コミット数>.json` | エンジンだけの測定 | `tools/measure/history.js` |
| `vscode-100-structures.json` | 同じ測定の、観測を除いた 3 回。10 章の vscode 100 コミットの構造の数値はこちら、観測の数値は `vscode-100.json`（1 回） | 同上（観測に `none` を指定） |
| `ui-<リポジトリ>.jsonl` | VS Code の画面での測定。1 行が 1 回（zustand は 3 回、excalidraw は 1 回。vscode と TypeScript は測っていない） | `tools/measure/playback.js` |
| `first-<リポジトリ>.jsonl` | 開いたことのない clone を初めて開いた時間。`engine` の `adhuc-old` は直す前（コミット 9ff7429）、`adhuc` は直した後（df1766f） | `adhuc run --syntax` を 2 回続けて実行 |
| `load.log` | 測定を始めた時刻とマシンの状態。`calib` は決まった計算にかかったミリ秒（小さいほど速い）、`battery 2` は AC 電源 | |

- `ms` は `runs` の中央値。`first` は最初の行が出るまでの時間。
- `withoutReuse.estimateMs` は推定（5 つの標本の平均 × コミット数）で、実測ではない。
- `error` が空でないものは失敗した測定。消さずに残してある。
