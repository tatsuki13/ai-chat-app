# ACP対話支援システム

ローカルLLMの起動と合成対話による評価は[ローカルLLM評価の手順](docs/local-llm-evaluation.md)を参照してください。

## 元の構成に戻す（NeonとOpenAI GPT）

元の構成では、発話や議事録の保存先に既存のNeonを使い、質問生成と議事録生成にはOpenAIの `gpt-6.1-terra` を使います。

このMacでは、元の `main` の作業ディレクトリは `~/ai-chat-app` です。ローカルDB対応の `feature/local-postgres` は `/private/tmp/ai-chat-app-local-postgres` にあります。

### 1. ローカル版のACPを停止する

先に対話を終了して、発話の保存が終わったことを確認します。ターミナルから起動した場合は、そのターミナルで Ctrl+C を押します。

今回セットアップしたバックグラウンドのACPは、次のコマンドで起動時のPIDを確認できます。

```sh
ACP_NEXT_PID="$(cat "$HOME/.acp-local-postgres/next.pid")"
ps -p "$ACP_NEXT_PID" -o pid=,command=
```

表示がポート3031で起動したACPの `next dev` プロセスであることを確認したら停止します。PIDに対応するプロセスがなければ、この停止操作は省けます。

```sh
kill -TERM "$ACP_NEXT_PID"
```

### 2. 元の作業ディレクトリでACPを起動する

元の作業ディレクトリにある `.env` のNeon接続設定と、`.env.local` の `OPENAI_API_KEY` を読み込んで起動します。コマンドでは、シェルに残っている `DATABASE_URL` の上書きを解除し、DBとLLMの設定をこの起動に対して明示します。

```sh
cd ~/ai-chat-app
git branch --show-current
```

ブランチ表示が `main` であることを確認してから起動します。

```sh
env -u DATABASE_URL DB_PROVIDER=neon DB_LOCAL_ONLY=0 \
  LLM_PROVIDER=openai LLM_DIALOGUE_PROVIDER=openai LLM_MINUTES_PROVIDER=openai LLM_LOCAL_ONLY=0 \
  OPENAI_BASE_URL=https://api.openai.com/v1 \
  OPENAI_DIALOGUE_MODEL=gpt-6.1-terra OPENAI_MINUTES_MODEL=gpt-6.1-terra \
  npm run dev -- --hostname 127.0.0.1 --port 3000
```

起動したら、[元のACP画面](http://127.0.0.1:3000/session)を開きます。この画面で新しく登録する発話や議事録はNeonに保存され、質問と議事録の生成はOpenAIのGPTで行われます。ローカルで録った発話はローカルDBに残ります。

### 3. ローカルPostgreSQLを停止する場合

Neonでの利用中に、ACP専用のローカルPostgreSQLを止めておくこともできます。次のコマンドはポート55433のACP専用クラスタを停止します。

```sh
/opt/homebrew/opt/postgresql@17/bin/pg_ctl \
  -D "$HOME/.acp-local-postgres/data" -m fast -w stop
```

## 再びローカル保存に切り替える

1. `main` のACPを起動したターミナルで Ctrl+C を押します。
2. ACP専用のPostgreSQLを停止していた場合は、同じデータディレクトリから起動します。

   ```sh
   LC_ALL=C /opt/homebrew/opt/postgresql@17/bin/pg_ctl \
     -D "$HOME/.acp-local-postgres/data" \
     -l "$HOME/.acp-local-postgres/postgres.log" -w start
   ```

3. DBブランチの作業ディレクトリでACPを起動します。このMacでは作成済みの `.env.local` を使用します。この手順では保存先をローカルDBに切り替えます。質問と議事録の生成先は、別途LLM側の設定で選びます。

   ```sh
   cd /private/tmp/ai-chat-app-local-postgres
   env -u LOCAL_DATABASE_URL DB_PROVIDER=local DB_LOCAL_ONLY=1 \
     npm run dev -- --webpack --hostname 127.0.0.1 --port 3031
   ```

4. 起動ログの `host: '127.0.0.1'`、`port: 55433`、`database: 'acp_local'`、`localOnly: true` を確認し、[ローカル保存版のACP画面](http://127.0.0.1:3031/session)を開きます。

別のMacでの構築、DBマイグレーション、バックアップと復元は[ローカルPostgreSQLの詳細手順](docs/local-postgres.md)に記載しています。
