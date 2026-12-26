# ACP対話支援システム

Gemma26専用のローカル構成は [localブランチの起動・検証手順](docs/gemma26-local.md) を参照してください。起動は `npm run dev:gemma26` です。

対話の操作はユーザー画面で行い、マイク・カメラの確認や調整は「研究者ウィンドウを開く」から別ウィンドウで行います。[画面の使い分け](docs/researcher-window.md)を参照してください。

本人と介護者の発話を保存し、質問生成・議事録作成を支援するアプリです。現在の `main` は次の構成です。

| 機能 | 使用するもの |
| --- | --- |
| 画面・API | Next.js（利用するPCで起動） |
| 音声認識 | PC・スマホとも、そのPC内のWhisper |
| 読み上げ | そのPC内のVOICEVOX（四国めたん・ノーマル、標準速度） |
| 質問生成・議事録作成 | OpenAI API |
| 保存先 | ローカルPostgreSQL、またはNeonを環境設定で選択 |

音声認識・読み上げはローカルですが、質問生成・議事録作成にはインターネット接続とOpenAI APIキーが必要です。

以下は **macOSでの開発・利用手順** です。Windows/Linuxでの一式の動作は未検証で、特にWhisperのセットアップスクリプトはPython仮想環境の `bin/` などを前提としています。別OSでは、その環境に合わせたビルド・起動手順の調整が必要です。

## 初回の準備（PCごとに実施）

### 1. 必要なソフトウェアを用意する

- Git
- Node.js 24系とnpm（このプロジェクトで使用している構成）
- Python 3（`venv` が使えるもの）
- C/C++コンパイラ：MacではCommand Line Tools
- ローカルDBを使う場合：PostgreSQL 17（下記はHomebrew版を使用）
- VOICEVOX（または単体のVOICEVOX ENGINE）
- スマホマイクを使う場合：PCとスマホから同じアプリへHTTPS接続できる環境。後述の例はTailscaleを使用

MacでCommand Line Toolsが未導入の場合は、次を実行し、表示される画面でインストールします。

```sh
xcode-select --install
```

導入後、ターミナルで確認します。

```sh
node --version
npm --version
python3 --version
git --version
```

### 2. mainを取得する

初めて取得する場合：

```sh
git clone https://github.com/tatsuki13/ai-chat-app.git
cd ai-chat-app
git switch main
```

取得済みの場合は、作業内容を保存してから更新します。

```sh
cd /path/to/ai-chat-app
git switch main
git pull --ff-only origin main
```

以降のnpm・Prismaコマンドは、このプロジェクトのディレクトリで実行します。`/path/to/ai-chat-app` は自分の保存場所に置き換えてください。

### 3. データベースを準備する

保存先を **ローカルPostgreSQLまたはNeonのどちらか** に決めます。既定値はローカルPostgreSQLです。以前のPCのDBデータはGitでは移りません。過去ログも移す場合は、[バックアップ・復元](docs/local-postgres.md#バックアップと復元)を行います。

#### ローカルPostgreSQLを使う場合

すでにアプリ用DBがあるPCは、その接続情報を使って次の環境設定へ進みます。新規PCでHomebrewが導入済みの場合は、次の例で専用DBを作成できます。

```sh
brew install postgresql@17
export ACP_PG_BIN="$(brew --prefix postgresql@17)/bin"
export ACP_PG_DIR="$HOME/.acp-local-postgres"
mkdir -p "$ACP_PG_DIR"

"$ACP_PG_BIN/initdb" -D "$ACP_PG_DIR/data" -U acp_admin \
  --auth=scram-sha-256 --pwprompt --encoding=UTF8 --locale=C

"$ACP_PG_BIN/pg_ctl" -D "$ACP_PG_DIR/data" \
  -l "$ACP_PG_DIR/postgres.log" \
  -o "-h 127.0.0.1 -p 55433" -w start

"$ACP_PG_BIN/psql" -X -h 127.0.0.1 -p 55433 -U acp_admin -d postgres
```

`initdb` で管理者用パスワードを設定します。この初期化は新規の空ディレクトリに対して一度だけ実行します。ポート55433を別のDBが使用している場合は、空いているポートに変更し、後述の接続URL・起動コマンドも揃えてください。

`psql` 内でアプリ専用ユーザーとDBを作成します。`\password` でアプリ用パスワードを設定します。

```sql
CREATE ROLE acp_local_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
\password acp_local_app
CREATE DATABASE acp_local OWNER acp_local_app TEMPLATE template0 ENCODING 'UTF8';
\q
```

#### Neonを使う場合

Neonの接続情報を用意します。アプリ用の接続URLと、マイグレーション用の直接接続URLを次の環境設定に記載します。ローカルPostgreSQLのインストール・起動は不要です。

### 4. `.env.local` を作成する

**`npm ci` より先に設定します。** 依存パッケージのインストール後に実行されるPrismaの処理も、DB設定を読み込むためです。

プロジェクト直下に `.env.local` を作成し、選んだDBの設定を記載します。例のAPIキー・パスワード・接続先は自分の値に置き換えます。接続URL内のパスワードに記号がある場合はURLエンコードしてください。

ローカルPostgreSQLの例：

```dotenv
DB_PROVIDER=local
DB_LOCAL_ONLY=1
LOCAL_DATABASE_URL="postgresql://acp_local_app:YOUR_URL_ENCODED_PASSWORD@127.0.0.1:55433/acp_local?schema=public"

OPENAI_API_KEY=YOUR_OPENAI_API_KEY
OPENAI_DIALOGUE_MODEL=gpt-6.1-terra
OPENAI_MINUTES_MODEL=gpt-6.1-terra

LOCAL_WHISPER_URL=http://127.0.0.1:8178
LOCAL_WHISPER_MODEL=small
```

Neonを使う場合は、上のDB設定3行を次に置き換えます。OpenAI・Whisperの設定は共通です。

```dotenv
DB_PROVIDER=neon
DB_LOCAL_ONLY=0
DATABASE_URL="YOUR_NEON_APPLICATION_CONNECTION_URL"
DATABASE_URL_UNPOOLED="YOUR_NEON_DIRECT_CONNECTION_URL"
```

- `.env`・`.env.local` はGit管理外です。別PCで個別に用意してください。
- シェルから設定済みの環境変数は、ファイルの値より優先されます。DB切り替え時は、以前の設定がターミナルに残っていないか確認してください。
- PC音声認識用の `OPENAI_TRANSCRIBE_MODEL`・`OPENAI_TRANSCRIBE_PROMPT` は不要です。読み上げ用のOpenAI設定も不要です。
- 設定変更後は、アプリとWhisperを再起動します。

### 5. パッケージとDBの構造を準備する

```sh
npm ci
npx prisma migrate status
```

表示された接続先が手順3・4で選んだDBであることを確認し、未適用の変更を適用します。新規DBでは未適用と表示されます。

```sh
npx prisma migrate deploy
npx prisma migrate status
```

既存のDBデータはそのまま使い、リポジトリ内のマイグレーションを適用します。詳細は[DBの設定・移行手順](docs/local-postgres.md)を参照してください。

### 6. Whisperを準備する

```sh
npm run mic:setup
```

プロジェクト内の `.local-stt/` にビルドツール、whisper.cpp、smallモデル、Silero VADモデルを取得し、このPC向けにビルドします。初回はダウンロードとビルドに時間がかかり、インターネット接続が必要です。

`.local-stt/` はGit管理外です。PCごとに準備してください。`LOCAL_WHISPER_MODEL` を変更した場合も、もう一度このコマンドを実行します。準備後の音声認識はPC内で動作し、クラウドへ自動で切り替わる処理はありません。

### 7. VOICEVOXを準備する

[VOICEVOX公式サイト](https://voicevox.hiroshiba.jp/)から、そのPCに対応する版をインストールして起動します。利用するPC上で、次が応答することを確認します。

```sh
curl --fail http://127.0.0.1:50021/version
```

アプリは同じPCの `127.0.0.1:50021` に接続します。初回にVOICEVOXを起動し、エンジンのダウンロードと初期設定を済ませたら、エディタは終了して構いません。以後は `npm run dev:all` がENGINEだけを裏で起動します。読み上げ文をエディタへ入力する必要はありません。

ランチャーは、以下から実行ファイルを探します。

- `.env.local` の `VOICEVOX_ENGINE_PATH`（指定した場合は、そのパスのみを使用）
- プロジェクト内の `.local-voicevox/run`（Windowsは `run.exe`）
- Macの旧版VOICEVOXアプリ内の `vv-engine/run`
- Macの `~/Library/Application Support/voicevox/vvpp-engines/` にある公式ENGINE

見つからない場合は、[単体のVOICEVOX ENGINE](https://github.com/VOICEVOX/voicevox_engine/releases)をそのPC向けに取得・展開し、エンジン一式を保持したまま実行ファイルの絶対パスを指定します。自動ダウンロード・インストーラーへの同梱は行いません。

```dotenv
VOICEVOX_ENGINE_PATH="/absolute/path/to/voicevox-engine/run"
```

PostgreSQLも初回準備の配置と異なる場合は、追加で指定します。既定のデータディレクトリは `~/.acp-local-postgres/data`、実行ファイルはHomebrewのPostgreSQL 17とPATHから探します。

```dotenv
LOCAL_POSTGRES_DATA_DIR="/absolute/path/to/postgres/data"
LOCAL_POSTGRES_BIN_DIR="/absolute/path/to/postgresql/bin"
```

`LOCAL_POSTGRES_BIN_DIR` は `postgres` があるディレクトリです。PostgreSQLのバージョンは、そのデータディレクトリを作成したバージョンに合わせてください。MacではPostgreSQLの子プロセスだけ `LC_ALL=C` を指定して起動します。これらはランチャー用の設定で、DB接続先は引き続き `LOCAL_DATABASE_URL` で指定します。

### 8. スマホ接続を準備する（スマホマイクを使うPCのみ）

PCマイクだけを使う場合、この手順は不要です。

Tailscaleを使う例では、PCと本人用・介護者用スマホを同じtailnetへ接続し、PCでHTTPS公開を設定します。必要な権限・HTTPS設定は[公式のTailscale Serve手順](https://tailscale.com/docs/reference/tailscale-cli/serve)を参照してください。

```sh
tailscale serve --bg http://127.0.0.1:3000
tailscale serve status
```

表示された **このPCのHTTPSホスト名** を、`next.config.ts` の `allowedDevOrigins` に追加します。`https://` やパスを含めず、`your-pc.example.ts.net` のようにホスト名だけを記載し、Next.jsを再起動してください。既存の別PCのURLをそのまま使うと、別PCのアプリに接続してしまいます。

スマホでは、このPCのHTTPS URLに以下のパスを付けて開きます。

- 本人用：`https://<このPCのホスト名>/mic/elder`
- 介護者用：`https://<このPCのホスト名>/mic/caregiver`

スマホごとにマイクを許可します。PC・スマホとも同じPCのアプリへ接続してください。WhisperやVOICEVOXのポートをスマホに直接公開する必要はありません。

## 毎回の起動

### 1. 一つのコマンドで起動する

初回準備を終えたPCでは、次だけで起動できます。VOICEVOXエディタやDBを手動で起動する必要はありません。

```sh
cd /path/to/ai-chat-app
npm run dev:all
```

次の順で準備し、アプリが利用可能になったらURLを表示します。このターミナルは開いたままにします。

1. アプリのポートが空いているか確認します（既定は `127.0.0.1:3000`）。
2. ローカルPostgreSQLが停止中なら、初期化済みのDBを起動します。起動済みなら、指定したDBへの接続を確認して再利用します。Neon設定の場合は接続を確認し、ローカルDBは起動しません。
3. WhisperとVOICEVOX ENGINEが停止中なら裏で起動し、認識サービス・使用する声の応答を待ちます。正常に起動済みなら再利用します。
4. Next.jsを起動し、対話画面が応答することを確認して「準備完了」を表示します。

起動の確認は各サービス最大120秒です。初期化されていないDB、未配置のモデル・ENGINE、起動できないサービスがある場合は理由を表示し、このランチャーが起動したサービスを終了します。起動時にDBの初期化・マイグレーションやモデルのダウンロードは行いません。

**既存のアプリは自動で停止しません。** すでに `npm run dev` などで起動している場合は、認識・保存待ちがないことを確認し、その起動元で停止してから `dev:all` を実行してください。同じ作業フォルダの開発サーバーを重複起動することもできません。

ポートやNext.jsのオプションを変える場合：

```sh
npm run dev:all -- --port 3001
```

ポートを変更した場合は、ブラウザのURLとTailscale Serveの転送先も揃えます。

### 2. 対話を開始する

PCで [対話画面](http://127.0.0.1:3000/session) を開き、参加者IDと「使用するマイク」を選びます。

| 選択 | 操作 |
| --- | --- |
| PCマイク | ブラウザとOSでマイクを許可し、「対話を開始」。本人・介護者を選び、Spaceを押している間だけ録音 |
| スマホマイク | PC・スマホのTailscale接続を確認し、本人用・介護者用ページで「マイクを接続」。PCで「対話を開始」を押し、両方の準備完了を確認 |

PCマイクでは録音開始から「…」を表示し、認識・保存後に本文へ置き換えて本人↔介護者を切り替えます。文字入力欄ではSpaceは通常入力に使います。「操作練習」は現在スマホマイク用です。

### 3. 終了する

対話を終了し、認識・保存待ちがなくなったことを確認してから、`dev:all` のターミナルで **Ctrl+C** を押します。

- このランチャーが起動したアプリ・Whisper・ENGINEを終了し、最後にPostgreSQLを正常終了します。
- 起動前から動いていたDB・Whisper・ENGINEは停止しません。初回準備で手動起動したDBや、エディタが起動したENGINEも再利用の対象です。
- 自分で起動した子プロセスが異常終了した場合も、残りの管理対象を終了します。

アプリのアイコン化、OSログイン時の自動起動、Tailscaleの自動接続は含まれません。初回準備とネットワーク・マイク権限の設定はPCごとに必要です。

### ビルド済みアプリを起動する場合

開発版を停止してから、初回またはコード更新時にビルドします。

```sh
npm run build
```

以後は、同じ起動管理でビルド済みアプリを使えます。

```sh
npm run start:all
```

`start:all` は自動ビルドしません。コードを更新したら、起動前に再ビルドしてください。

### ログ・単独起動

各プロセスのログはプロジェクト内の `.local-runtime/logs/` に保存します（Git管理外）。再利用したサービスのログは、元の起動元で確認します。

- `app.log`：アプリ
- `whisper.log`：Whisper
- `voicevox.log`：VOICEVOX ENGINE
- `kokoro.log`：準備済みの場合に起動する英語音声Kokoro（[初回準備・単独起動・試聴](docs/kokoro-english.md)）。端末の標準英語音声は不要です。
- `postgres.log`：ランチャーが起動したPostgreSQL

既存の `npm run dev`（アプリのみ）、`npm run dev:mic`（アプリ＋Whisper）、`npm run mic:local`（Whisperのみ）も従来どおり利用できます。`dev:all` と同時に重複起動しないでください。

別ターミナルで音声サービスを確認できます。

```sh
curl --fail http://127.0.0.1:8178/health
curl --fail http://127.0.0.1:50021/version
```

Whisperは `{"status":"ok"}`、VOICEVOXはバージョン番号が返れば接続できています。`LOCAL_WHISPER_URL` を変更した場合は確認先も合わせます。

## mainを更新したとき

認識・保存待ちがないことを確認して `dev:all` をCtrl+Cで停止し、プロジェクトのディレクトリで更新します。

```sh
git switch main
git pull --ff-only origin main
npm ci
npx prisma migrate status
```

接続先を確認した後、DBの変更を適用します。

```sh
npx prisma migrate deploy
```

Whisperのセットアップスクリプト・モデル指定が変わった場合、またはモデル未準備の案内が出る場合は `npm run mic:setup` も実行します。その後「毎回の起動」で起動し直し、**PC・スマホ両方の画面を再読み込み**してください。古い画面が残っていると、変更前の音声形式で送信してエラーになることがあります。

Gitで共有されるのはコード・DBマイグレーション・手順です。`.env.local`、Whisperモデル・実行ファイル、VOICEVOX本体、OS・ブラウザの権限、ローカルDBのデータ、Tailscale設定はPCごとに管理します。ENGINEの配置先やDBデータディレクトリも、各PCの設定に合わせます。

## 困ったとき

| 症状 | 確認すること |
| --- | --- |
| `LOCAL_DATABASE_URL is not set` | `.env.local` を用意したか。Neonを使うなら `DB_PROVIDER=neon`・`DB_LOCAL_ONLY=0` を指定したか |
| マイクを使用できない／`Permission denied` | サイトのマイク権限と、Macの「プライバシーとセキュリティ → マイク」でブラウザを許可したか |
| PC内で文字起こしができない | `8178/health`、`.local-runtime/logs/whisper.log`、`.local-stt/` の準備状況を確認。初回は `npm run mic:setup` を実行する |
| `音声はモノラルPCM16 WAVで送信してください` | PC画面を再読み込み。改善しなければ強制再読み込み（Macは⌘+Shift+R）し、アプリも更新済みか確認 |
| 読み上げできない | `50021/version`、`.local-runtime/logs/voicevox.log`、`VOICEVOX_ENGINE_PATH` を確認。`dev:all` の起動エラーも確認する |
| スマホが接続できない | HTTPS URLが今回使うPCを指しているか、Tailscale接続、Serveの転送先、`allowedDevOrigins`、マイク権限を確認 |

## 詳細資料

- [マイク選択とPC録音](docs/microphone-selection.md)
- [スマホマイク・Whisperの構成](docs/local-smartphone-mic.md)
- [VOICEVOX読み上げ](docs/realtime-read-aloud.md)
- [PostgreSQL・Neonの設定、バックアップ・復元](docs/local-postgres.md)

起動管理は `npm run test:system-start` で確認できます。コードの基本確認は `npm run lint`、PCのローカル認識は `npm run test:pc-mic-local`、マイク操作は `npm run test:mic-selection`、スマホ側のローカル認識は `npm run test:mic-local` で実行できます。

## 非言語カメラ確認プロトタイプ（既定無効）

今回の開発の到達点、実装・動作確認済みの範囲、今後の実測評価は [現行状態一覧](docs/nonverbal-status.md) にまとめています。正解注釈と精度評価は2027年の課題としています。

研究者向けの独立ページ `/nonverbal-test` を追加しています。セットアップ・起動・二人の役割確認は [Phase 2操作手順](docs/nonverbal-prototype.md)、未実施の評価項目は [評価記録](docs/nonverbal-analysis-evaluation.md) を参照してください。カメラ上でのうなずき検出と閾値変更は [Phase 3操作手順](docs/nonverbal-nod-prototype.md) を参照してください。通常セッションへの統合・DB保存は [Phase 4手順](docs/nonverbal-storage.md)、共通タイムライン・注釈・集計・CSVは [Phase 5手順](docs/nonverbal-timeline.md) を参照してください。保存JSONを処理する独立した [うなずき検出コア](docs/nonverbal-nod-detector.md) と [人手注釈との評価処理](docs/nonverbal-nod-evaluation.md) は準備済みです。聞き手時間・カバレッジ・提示後の反応時間を再計算する [集計コア](docs/nonverbal-analysis-metrics.md) は実画面に接続済みで、合成データと隔離したローカルDBで検証しています。

欠測を含むローカルDB保存と発話同期は [Phase 4操作・SQL確認](docs/nonverbal-storage.md) を参照してください。専用PG17で合成データの保存・再送・再計算・SQL結合を検証しています。分析画面は実保存データで確認済みです。30分の実機同時動作・定量的な精度と負荷評価は未完了です。

非言語分析の30分・A/B/C負荷・保存整合・精度評価は [Phase 6手順](docs/nonverbal-phase6.md) を参照してください。
