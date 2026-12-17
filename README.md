# Agent

[ダウンロード](https://github.com/viasnake/agent/releases/latest) · [初回セットアップ](#初回セットアップ) · [更新](#更新) · [バックアップと復元](#バックアップと復元) · [トラブル対応](#トラブル対応)

## 起動と停止

### 管理アプリ

Windows は `agent-gui.exe`、macOS は `Agent.app` を開きます。

- 「仮想マシン」→「起動」を選びます。VM が稼働中なら、管理アプリを開くと「セッション」が表示されます。
- VM を停止するときは、作業を保存して「仮想マシン」→「停止…」→「VM を停止」を選び、「停止中」を確認します。「状態を確認」で VM と Web UI の状態を再取得できます。
- ウィンドウを閉じた後は、Windows の通知領域または macOS のメニューバーから管理画面を開けます。「管理アプリを終了」を選んでも VM は動き続けます。
- 「設定」→「ログイン時の動作」で「起動しない」（初期値）、「管理アプリのみ」、「VM も起動」を選びます。次回ログイン時に反映されます。自動起動ではブラウザーは開きません。実行ファイルを移動する前に「起動しない」に戻してください。
- CPU とメモリは VM を停止して「設定」→「リソース」で変更します。ポートは初回作成時に指定します。

### セッション

1. 「セッション」で一覧から選ぶか、「＋ 新規」で名前を入力して「作成」を押します。
2. 入力欄の「モデル」で登録済みのモデルと推論強度を選びます。
3. 指示を入力し、「送信」を押します。
4. 実行中は「応答を停止」、中断後は「再開」を選べます。確認の質問には選択肢を押すか、回答を入力します。

同じセッションで相談、調査、実装を続けられます。作業の分担や成果物のレビューが必要な場合は、Agent が依頼に応じて行います。レビュー済みの本文と判定理由は「成果物」と「レビュー内容」で確認できます。

一覧は名前で検索できます。検索は Ctrl + F、新規作成は Ctrl + N、送信は Ctrl + Enter です。macOS では Ctrl の代わりに Command を使います。「一覧を更新」または F5 で最新の状態を確認できます。

通信に失敗したときは、履歴を確認してから再操作してください。下書きはセッションごとに管理アプリの終了まで保持します。「アーカイブ」で一覧から外したセッションは「アーカイブ」にチェックを入れ、「一覧に戻す」で復帰できます。

「保守」→「Web GUI（デバッグ用）」でブラウザーを開けます。接続の登録、過去の全履歴、ファイル操作、ターミナルは Web GUI で利用できます。

### コマンドライン

以下のコマンドは ZIP を展開したフォルダーで実行します。

**停止するときは、作業を保存して `stop` を実行し、`status` で `Stopped` を確認します。**

| 操作                  | Windows（PowerShell） | macOS             |
| --------------------- | --------------------- | ----------------- |
| 起動                  | `.\agent.exe start`   | `./agent start`   |
| 停止                  | `.\agent.exe stop`    | `./agent stop`    |
| 状態確認              | `.\agent.exe status`  | `./agent status`  |
| 再起動                | `.\agent.exe restart` | `./agent restart` |
| ログ確認（VM 起動中） | `.\agent.exe logs`    | `./agent logs`    |
| ヘルプ                | `.\agent.exe help`    | `./agent help`    |

- ブラウザーを開き直すには `status` で表示される URL を使います。既定は [http://127.0.0.1:8080](http://127.0.0.1:8080) です。
- ブラウザーの自動起動を省くには `init`、`start`、`restart` に `--no-open` を付けます。

## 初回セットアップ

[GitHub Releases](https://github.com/viasnake/agent/releases/latest) から ZIP をダウンロードして展開します。初回はインターネット接続が必要です。

- **[Windows x64](https://github.com/viasnake/agent/releases/latest/download/Agent-Windows-x64.zip)** では「Windows ハイパーバイザー プラットフォーム」を有効にします。変更した場合は再起動してから `agent-gui.exe` を開きます。
- **[macOS 15 以降（Apple Silicon / Intel）](https://github.com/viasnake/agent/releases/latest/download/Agent-macOS-Universal.zip)** では `Agent.app` を「アプリケーション」に移して開きます。

Windows 版は未署名、Mac 版はアドホック署名・未公証です。OS の設定によって起動が制限される場合があります。

「仮想マシン」→「VM を作成して起動」を選びます。すでに VM がある場合は「起動」を選びます。

動作確認・VM 作成・起動時に QEMU が見つからない場合、[qemu-portable](https://github.com/Giulio2002/qemu-portable-ts) 0.2.1（QEMU 11.0.2）を npm レジストリから取得し、サイズと SHA-256 を確認してユーザーの保存先に展開します。QEMU の展開には管理者権限、npm、Homebrew は不要です。既存の QEMU を使う場合は、`qemu-img` とホスト用の `qemu-system-x86_64` または `qemu-system-aarch64` を PATH か標準のインストール先に置きます。

| 操作            | Windows（PowerShell） | macOS            |
| --------------- | --------------------- | ---------------- |
| 動作確認        | `.\agent.exe doctor`  | `./agent doctor` |
| VM の作成と起動 | `.\agent.exe init`    | `./agent init`   |

`doctor` で `Acceleration available` に続いて `Not initialized` が表示されたら、`init` に進みます。2 回目からは `start` を使います。

- `init` で Fedora Cloud 45 の VM を作成します。仮想ディスクはシステム用 32 GiB、データ用 100 GiB です。
- CPU、メモリ（MiB）、ポートの既定値は `--cpus 4 --memory 8192 --port 8080` です。変更する場合は `init` に指定します。ポートは 3000～3999 を除く 1024～65535 から選びます。

### モデルの設定

初回は「保守」→「Web GUI（デバッグ用）」を開き、Web GUI の「設定」→「モデル」で接続を登録します。管理アプリに戻り、「セッション」で会話を開き、入力欄の「モデル」で選択します。`Auto` では短い依頼文とルールの条件が Cloudflare Workers AI に送信される場合があります。

Web UI は認証なしで開けます。個人端末のループバックでのみ使い、作業用の認証情報は Agent に許可するものだけを登録してください。

## 更新

1. VM を停止して[バックアップ](#バックアップと復元)を取ります。`--hot` の場合は起動したまま手順 2 に進みます。
2. 管理アプリを終了します。[最新版](https://github.com/viasnake/agent/releases/latest) を展開し、管理アプリを入れ替えます。
3. 新しい管理アプリで「保守」→「通常の更新…」または「アプリのみ更新…」を選びます。コマンドラインでは次のコマンドを使用します。

| 更新方法               | Windows（PowerShell）      | macOS                  |
| ---------------------- | -------------------------- | ---------------------- |
| 通常の更新             | `.\agent.exe update`       | `./agent update`       |
| 互換性のあるアプリのみ | `.\agent.exe update --hot` | `./agent update --hot` |

更新後は管理アプリの「セッション」を開きます。`--hot` で通常の更新を求められた場合は、手順 1 から `--hot` を付けずに実行します。

## バックアップと復元

管理アプリでは VM を停止して「保守」→「バックアップを作成」を選びます。復元するときは「保守」でバックアップ名の横の「復元…」を選びます。**バックアップは認証情報を含み、暗号化されません。** 本人だけがアクセスできる場所に保管してください。

| 操作         | Windows（PowerShell）                        | macOS                                    |
| ------------ | -------------------------------------------- | ---------------------------------------- |
| バックアップ | `.\agent.exe backup`                         | `./agent backup`                         |
| 復元         | `.\agent.exe restore backup-20261201-120000` | `./agent restore backup-20261201-120000` |

復元先は同じ CPU アーキテクチャで VM がない環境に限ります。保存先にバックアップを置き、例の `backup-20261201-120000` を実際のフォルダー名に置き換えます。復元後に `start` を実行します。

- Windows の保存先は `%LOCALAPPDATA%\ViasnakeAgent`、macOS は `~/Library/Application Support/ViasnakeAgent` です。
- VM は保存先の `vm` フォルダーにあります。ゲスト内の作業データは `/srv/agent-data` にあります。

### VM の削除

**VM 内のデータもすべて削除されます。** 停止とバックアップの完了を確認し、Windows では `.\agent.exe destroy --yes`、macOS では `./agent destroy --yes` を実行します。バックアップは残ります。

## トラブル対応

| 状況                                          | 操作                                                                              |
| --------------------------------------------- | --------------------------------------------------------------------------------- |
| Fedora のダウンロードが中断した               | 同じオプションで `init` を再実行します。                                          |
| VM 作成後にインストールを中断した             | `start` で再開します。                                                            |
| 初回セットアップで `/usr/sbin/nft` が失敗した | [通常の更新](#更新)を実行します。VM は残してください。                            |
| VM は動いているが Web UI が開かない           | `logs` で直近のエラーを確認します。                                               |
| QEMU が起動しない、または VM の応答がない     | `doctor` を実行し、保存先の `vm/qemu.log` と `vm/console.log` を確認します。      |
| `shutdown not confirmed` と表示された         | `status` を再確認し、`Stopped` になるまでバックアップや削除を行わないでください。 |

## ソースからビルドする場合

Git と rustup を用意し、以下を実行します。Rust 1.96 以上が必要です。

```sh
git clone https://github.com/viasnake/agent.git
cd agent/launcher
rustup update stable
rustup run stable cargo build --release --locked
```

`target/release` に CLI と管理アプリ（Windows は `agent-gui.exe`、macOS は `agent-gui`）が作成されます。アプリ本体には Git の HEAD の内容が組み込まれます。

## テスト

- ランチャーは `launcher/` で `cargo test --locked`（QEMU の診断テストには `qemu-system-x86_64` が必要） を実行します。
- アプリは Linux、Node.js 26.15.0、Python 3 と Chromium の実行環境を用意し、リポジトリ直下で `npm ci --ignore-scripts --no-audit --no-fund`、`npx playwright install chromium`、`npm run verify` の順に実行します。
- 権限と通信制限のテストは、インストール済みの使い捨ての Fedora ゲストでのみ実行します。`agent.service` を停止し、ソースのルートで `sudo env AGENT_GUEST_TEST=1 /opt/agent-node/bin/node tests/guest.mjs` を実行します。終了コード 77 は未実施です。
