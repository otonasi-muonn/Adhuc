# 変更履歴

## 0.2.0 — Preview

通常のリリースとして公開しました。機能は 0.1.0 と同じです。

VS Code Marketplace の「Install」ボタンや `code --install-extension otonasi-muonn.adhuc` で、そのままインストールできるようになりました（0.1.0 は Pre-release 版だけだったため、追加の手順が必要でした）。

できることは [0.1.0 の変更履歴](https://github.com/otonasi-muonn/Adhuc/blob/main/CHANGELOG.md#010--preview)、Preview 版の制約は [README](https://github.com/otonasi-muonn/Adhuc#preview-版の制約) を参照してください。

## 0.1.0 — Preview

最初の公開版です。

- **コードの地図**：プロジェクトを一枚の円で見せます。ディレクトリが内側の環、ファイルが外周の光線です。ファイルを編集しても配置は動きません。
- **観測の棚**：観測ごとのタイルを選ぶと、地図と詳細がその観測で描き直されます。観測が増えても画面は増えません。
- **標準の観測**：コード量、依存関係、長い関数、秘密情報・外部通信の候補。
- **観測を足す**：AI エージェントに頼む（Claude Code などのスキル）、パネルの「＋」から依頼文を作る、`.star` ファイルを置く、のどれでも足せます。足した観測は保存され、コードが変わるたびに更新されます。
- **安全性**：観測はファイルを読むことしかできない隔離された環境で、時間・メモリ・出力量の上限つきで動きます。リポジトリに含まれる観測は、プロジェクトごとに許可するまで実行しません。

Preview 版の制約は [README](https://github.com/otonasi-muonn/Adhuc#preview-版の制約) を参照してください。
