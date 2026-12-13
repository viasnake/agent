# Agent

Windows または macOS の QEMU で Fedora Cloud Base 45 を起動し、[http://127.0.0.1:8080](http://127.0.0.1:8080) をブラウザーで開きます。

Web UI にログイン認証はありません。信頼できる個人端末で使用し、ホストのループバック以外には公開しないでください。

## 初回起動

Git と Go 1.26 以上を用意し、QEMU と `qemu-img` に PATH を通します。

| ホスト                         | 準備                                                                                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Windows x64                    | 「Windows ハイパーバイザー プラットフォーム」を有効にして再起動し、`winget install --id SoftwareFreedomConservancy.QEMU --exact` で QEMU をインストールします。通常の配置先は `C:\Program Files\qemu` です。 |
| macOS（Apple Silicon / Intel） | `brew install qemu` で QEMU をインストールします。仮想化には HVF を使います。                                                                                                                                |

両 OS とも、まずソースを取得してアプリのアーカイブを生成します。

```sh
git clone https://github.com/viasnake/agent.git
cd agent/launcher
go generate .
```

`go generate .` は Git の `HEAD` から Agent のビルドとインストールに必要なファイルを取り出します。`go build` がそのアーカイブを実行ファイルに埋め込みます。アプリ側の未コミットの変更は含まれません。

| 操作             | PowerShell                          | macOS                           |
| ---------------- | ----------------------------------- | ------------------------------- |
| ビルド           | `go build -trimpath -o agent.exe .` | `go build -trimpath -o agent .` |
| 仮想化の確認     | `.\agent.exe doctor`                | `./agent doctor`                |
| VM の作成と起動  | `.\agent.exe init`                  | `./agent init`                  |
| 2 回目以降の起動 | `.\agent.exe start`                 | `./agent start`                 |
| 終了             | `.\agent.exe stop`                  | `./agent stop`                  |

`doctor` はディスクを接続せずに QEMU を起動し、仮想化とローカルソケットの通信を確認します。`Acceleration available` に続く `Not initialized` は初回の正常な表示です。失敗した場合は、エラー全文と `qemu-system-x86_64 --version`（Apple Silicon では `qemu-system-aarch64 --version`）の出力を確認してください。

初回はインターネット接続が必要です。Fedora イメージの取得が中断すると、配布元とミラーを切り替えて最大 4 回まで取得を試みます。取得に失敗した場合は、もう一度 `init` を実行すると保存済みの `.part` ファイルから再開します。

`init` は Fedora イメージの SHA-256 を照合し、4 vCPU、メモリ 8 GiB、システム用 32 GiB、データ用 100 GiB の VM を作成します。Node.js と Python の導入、Agent のビルドはゲスト内で行います。ポートを変える場合は初回に `init --port 8081` のように指定します。

## 使い方

起動するとブラウザーが開きます。「設定」→「モデル」で接続を登録し、チャットまたはプロジェクトの入力欄でモデルと推論強度を選びます。応答には選んだ接続を使います。`Auto` を選ぶと、振り分けのために短い依頼文とルールの条件を Cloudflare Workers AI に送る場合があります。

作業用の認証情報やターミナルでログインした CLI は Agent からも使用できます。共有してよい権限だけを設定してください。Git の作業にはセッションごとの clone を使います。

## 保守

以下は実行ファイルに渡すサブコマンドです。VM の保存先は Windows では `%LOCALAPPDATA%\ViasnakeAgent`、macOS では `~/Library/Application Support/ViasnakeAgent` です。ゲスト内のデータは `/srv/agent-data` に保存されます。

- `status` で VM と Web UI の状態を確認できます。ゲストが導入や起動の失敗を返すと、ランチャーは直近のログを表示します。VM の起動中は `logs` でも確認できます。
- VM 作成後に初回の導入を中断した場合は `start` で再試行します。初回の通信制限の設定（`nft`）で失敗した場合は、すでにインストール情報があるため、修正版をビルドして `update` を実行します。VM の再作成は不要です。
- 更新前に `stop`、続いて `backup` を実行します。バックアップは認証情報を含み、暗号化されません。`restore <バックアップ名>` は同じ CPU アーキテクチャで VM が存在しない場合に限り復元します。
- `git pull --ff-only` の後、`launcher/` で生成とビルドをやり直し、新しい実行ファイルで `update` を実行します。ゲスト内のサービスを停止して更新します。アプリだけを更新する場合は、稼働中に `update --hot` を実行できます。インストーラー、ランタイム、保存形式の変更には `update` を使います。

## テスト

- ランチャーは `launcher/` で `go generate .`、`go test ./...` を実行します。
- アプリは Linux、Node.js 26.15.0、Python 3 と Chromium の実行環境を用意し、リポジトリ直下で `npm ci --ignore-scripts --no-audit --no-fund`、`npx playwright install chromium`、`npm run verify` の順に実行します。
- 権限と通信制限のテストは、インストール済みの使い捨ての Fedora ゲストでのみ実行します。`agent.service` を停止し、ソースのルートで `sudo env AGENT_GUEST_TEST=1 /opt/agent-node/bin/node tests/guest.mjs` を実行します。終了コード 77 は未実施です。
