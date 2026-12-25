# ACPのローカルPostgreSQL

アプリとPrisma CLIは同じDB設定を使います。NeonとローカルPostgreSQLでPrismaスキーマとマイグレーション履歴を共用します。ローカルモードでは、接続失敗時に選択先を切り替えません。

## 環境変数

| 変数 | 用途 |
| --- | --- |
| `DB_PROVIDER` | `local` または `neon`。未設定時は `local` |
| `DB_LOCAL_ONLY` | `1` で `DB_PROVIDER=local` を要求。既定値はローカルで `1`、Neonで `0` |
| `LOCAL_DATABASE_URL` | アプリとCLIが共用するローカルURL。ホストは `127.0.0.1`。追加パラメーターは `schema=public` と `sslmode=disable` に対応 |
| `DATABASE_URL` | 従来のNeon接続URL。アプリではプール経由のURLを使用 |
| `DATABASE_URL_UNPOOLED` | Prisma CLI用のNeon直接接続URL。未設定時は従来どおり `DATABASE_URL` を使用 |

シェルからエクスポートした設定は Next.js の環境変数ファイルより優先されます。Prisma CLIも同じ読み込み順を使います。開発では既定の開発環境、`NODE_ENV=production` のCLIでは本番用ファイルが選ばれます。接続先を変更した後はアプリを再起動してください。起動時の `[app startup]` とCLIの `[prisma target]` には、プロバイダー・ホスト・ポート・DB名・ローカル専用フラグが表示されます。アプリ側は対話用と議事録用のLLMプロバイダー設定も表示します。

`DB_LOCAL_ONLY=1` のとき、プロジェクトのPrisma CLIは `--url` による接続先の上書きを拒否します。ローカルDBの接続先は `LOCAL_DATABASE_URL` で設定してください。

## 日常利用のローカルDB

日常利用には、テスト用の `acp_test` と分けたローカルDBを用意します。例えば、PG17を `127.0.0.1:55433` で起動し、非管理者のアプリ用ロール `acp_local_app` を所有者として `acp_local` を作成します。テスト用と同じSCRAM認証の設定を使い、データディレクトリは一時ディレクトリの外に置きます。

DBブランチのGit管理外の `.env.local` に設定します。通常起動でもローカルURLの設定が必要です。以前の `DATABASE_URL` だけが残っていた場合は、起動時に `LOCAL_DATABASE_URL is not set` が表示されます。

```dotenv
DB_PROVIDER=local
DB_LOCAL_ONLY=1
LOCAL_DATABASE_URL=postgresql://acp_local_app:<URLエンコード済みのパスワード>@127.0.0.1:55433/acp_local?schema=public
```

ブランチの作業ディレクトリで `npx prisma migrate status` を実行し、Prismaが `127.0.0.1:55433/acp_local` を表示することを確認します。空のDBでは未適用マイグレーションが表示されます。その後、マイグレーションを適用してアプリを起動します。

```sh
npx prisma migrate deploy
npm run dev -- --hostname 127.0.0.1 --port 3031
```

`[app startup]` に `provider: 'local'`、`database: 'acp_local'`、`localOnly: true` が表示されていれば、その起動中のACPから登録される発話はこのDBに保存されます。

## テスト用クラスタを作る

HomebrewのPostgreSQL 17を使用します。すでに利用できる場合はインストール手順を省けます。テスト用のデータディレクトリ・ソケット・ポートを既存サービスから分離します。ポート55432が使用中なら、既存サービスの用途を確認してから進めてください。

```sh
brew install postgresql@17
export ACP_PG_BIN="$(brew --prefix postgresql@17)/bin"
export ACP_PG_TEST_DIR="$(mktemp -d /private/tmp/acp-pg17.XXXXXX)"
mkdir -m 700 "$ACP_PG_TEST_DIR/socket"

"$ACP_PG_BIN/initdb" -D "$ACP_PG_TEST_DIR/data" -U acp_test_admin \
  --auth=scram-sha-256 --pwprompt --encoding=UTF8 --locale=C
"$ACP_PG_BIN/pg_ctl" -D "$ACP_PG_TEST_DIR/data" -l "$ACP_PG_TEST_DIR/postgres.log" \
  -o "-h 127.0.0.1 -p 55432 -k $ACP_PG_TEST_DIR/socket -c password_encryption=scram-sha-256" -w start

"$ACP_PG_BIN/psql" -X -h 127.0.0.1 -p 55432 -U acp_test_admin -d postgres
```

管理者で開いた `psql` に以下を入力します。最初の照会で、接続先が `127.0.0.1:55432` の PostgreSQL 17 であることを確認してください。

```sql
SELECT host(inet_server_addr()), inet_server_port(), version();
CREATE ROLE acp_test_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
\password acp_test_app
CREATE DATABASE acp_test OWNER acp_test_app TEMPLATE template0 ENCODING 'UTF8';
\q
```

## マイグレーションと検証

テスト専用のシェルで設定します。新規チェックアウトで `npm ci` を実行する場合も、先にこの接続設定を済ませてください。`postinstall` の Prisma CLI が設定を読み込みます。下のURLには `acp_test_app` のパスワードをURLエンコードして設定してください。ファイルから読み込む場合は、Git管理外の所有者だけが読めるファイルを使用してください。

```sh
export DB_PROVIDER=local DB_LOCAL_ONLY=1
export LOCAL_DATABASE_URL='postgresql://acp_test_app:<URLエンコード済みのパスワード>@127.0.0.1:55432/acp_test?schema=public'

npm run db:test:migrate
npm run test:db-config
npm run test:local-postgres
npm run test:preacp-postgres
```

`db:test:migrate` は、アプリとCLIの接続先の一致、ホストとポート、DB名、PG17、UTF-8、接続ロールが非管理者のDB所有者であることを実際に確認してから、`migrate deploy` と `migrate status` を実行します。既存の `acp_test` に繰り返し実行できます。通常のローカル運用DBに既存マイグレーションを適用するときも、表示された接続先を確認してください。

`test:local-postgres` は実DBとACPのAPIハンドラーを使います。合成データで、日本語発話の往復、ビューとトリガー、行ロックとアドバイザリロック、ロールバック、質問リクエストの再実行、スロット処理、議事録保存を確認します。推論は模擬応答を使い、LLM対応を統合した構成ではOllamaを模擬します。

`test:preacp-postgres` は同じ専用PG17で、共有情報の対応組・横断分類・変更履歴・同時保存、背景ジョブ失敗後の再開、成功済み議事録の保護、最終議事録APIの部分復旧・未確定維持・再送の冪等性を確認します。推論だけを模擬し、Prisma・DB・APIの確定処理は実際に動かします。自分が作成した `SYNTH-PREACP-PG17-...` セッションだけを後処理で削除します。全マイグレーション適用済みのDBが必要です。

Linux x64でシステムにPG17を追加できない場合は、作業用ディレクトリへ `@embedded-postgres/linux-x64@17.7.0-beta.16` のバイナリを取得する方法もあります。この配布パッケージはPostgreSQL 17.7を含み、アプリの依存関係には追加しません。`npm pack` で展開した場合は、そのパッケージディレクトリを作業ディレクトリとして `node scripts/hydrate-symlinks.js` を実行してから、`native/bin` を上記の `ACP_PG_BIN` として使います。クラスタ初期化・SCRAM認証・専用ロールの作成は上記と同じです。

Next.jsを実際に起動したHTTP経由の確認は、同じDB設定を引き継いだターミナルと別ターミナルで実施します。日本語APIテストは合成セッションを `acp_test` に作成します。

```sh
npm run dev -- --hostname 127.0.0.1 --port 3031
```

```sh
API_BASE_URL=http://127.0.0.1:3031 npm run test:japanese-api
```

LLM対応を統合して実機のOllamaを使う場合は、DB設定と併せて `LLM_PROVIDER=ollama`、`LLM_LOCAL_ONLY=1` を指定します。用途別設定がある場合は `LLM_DIALOGUE_PROVIDER` と `LLM_MINUTES_PROVIDER` も `ollama` にします。

## バックアップと復元

PG17のテストDBには、同じメジャーバージョンの `pg_dump` と `pg_restore` を使用します。以下はテストDBの例です。復元時は管理者で新しい空の `acp_test_restore` を作成し、`acp_test_app` を所有者に指定してください。復元先に誤りがないことを確認してから実行します。

```sh
umask 077
"$ACP_PG_BIN/pg_dump" -h 127.0.0.1 -p 55432 -U acp_test_app \
  --format=custom --file=acp_test.dump acp_test
"$ACP_PG_BIN/pg_restore" -h 127.0.0.1 -p 55432 -U acp_test_app \
  --no-owner --no-privileges --single-transaction --exit-on-error -d acp_test_restore acp_test.dump
```

## Neonに切り替える

Neon用の設定で `DB_PROVIDER=neon` と `DB_LOCAL_ONLY=0` を指定し、既存の `DATABASE_URL` を設定してアプリを再起動します。マイグレーション用にはNeonの直接接続URLを `DATABASE_URL_UNPOOLED` に設定し、意図したNeonブランチを確認してください。ローカルとNeonのデータは切り替えによって同期されません。

テスト用PostgreSQLを停止するときは、作成したクラスタのディレクトリを指定します。

```sh
"$ACP_PG_BIN/pg_ctl" -D "$ACP_PG_TEST_DIR/data" -m fast -w stop
```
