# ACPのローカルLLM

モデル選定用の起動コマンドと合成対話の評価方法は[ローカルLLM評価の手順](local-llm-evaluation.md)を参照してください。

Next.js サーバーが Ollama の `http://127.0.0.1:11434` に接続します。同じマシンで Ollama を起動してください。ブラウザからのアクセス先は既存のACP APIです。以下の設定は質問、スロット分類、議事録、`/api/chat` の文章生成に適用されます。ローカル専用モードでは旧OpenAI音声接続を停止します。現在のPC・スマホ向けWhisperとVOICEVOX読み上げはローカルのため利用できます。

## プロバイダーとモデル

| 変数 | 設定 |
| --- | --- |
| `LLM_PROVIDER` | 共通の既定値。`openai` または `ollama`。未設定時は `openai` |
| `LLM_DIALOGUE_PROVIDER` | 質問、スロット分類、管理用の意味判定、`/api/chat` の上書き |
| `LLM_MINUTES_PROVIDER` | 議事録本文の生成の上書き。生成前に必要な分類には対話用の設定が適用される |
| `LLM_LOCAL_ONLY` | `1` で OpenAI が選ばれたLLM呼び出しを設定エラーにし、Ollama にローカル限定の `:local` 参照を送る。既定値は `0` |

OpenAI では既存の `OPENAI_API_KEY`、`OPENAI_DIALOGUE_MODEL`、`OPENAI_MINUTES_MODEL`、`OPENAI_TIMEOUT_MS`、`FINAL_MINUTES_OPENAI_TIMEOUT_MS` を引き続き使用できます。Ollama を選んだ呼び出しは、接続や出力検証が失敗しても OpenAI に切り替わりません。議事録本文の生成に失敗した場合は、従来のルールベースの議事録が使われます。

## Ollamaの用途別設定

次の表の列名と設定名を組み合わせます。たとえば議事録のコンテキスト長は `OLLAMA_MINUTES_NUM_CTX` です。

| 設定名 | `OLLAMA_DIALOGUE_` の既定値 | `OLLAMA_MINUTES_` の既定値 | 意味 |
| --- | --- | --- | --- |
| `MODEL` | `qwen3.5:4b` | `qwen3.5:9b` | インストール済みのローカルモデル。評価コマンドでは評価対象を指定 |
| `TEMPERATURE` | `0.2` | `0.2` | サンプリング温度 |
| `NUM_CTX` | `4096` | `8192` | コンテキスト長 |
| `THINK` | `false` | `false` | `true` / `false`。対応モデルでは `low` / `medium` / `high` も指定可能 |
| `KEEP_ALIVE` | `5m` | `0` | 常駐時間。例は `5m`、`0` は推論後に解放 |
| `TIMEOUT_MS` | `60000` | `300000` | キュー待ち、モデル確認・切り替え、推論を含む1回分の期限 |

同じNext.jsプロセスからの Ollama リクエストは順番に実行します。モデルを切り替える前に直前のモデルをアンロードし、次の推論で新しいモデルをロードします。議事録の前処理は対話用モデルを使用し、既定値では本文用モデルを生成後に解放します。複数のNext.jsプロセスや別のOllamaクライアントを使う場合も、Ollama 側の `OLLAMA_MAX_LOADED_MODELS=1` で同時に常駐するモデル数を制限してください。

## M1/M2・16GBでの動作確認

1. 新しい Ollama でモデルを準備します。このダウンロードにはネット接続が必要です。モデルがすでにインストールされている場合は `ollama list` で確認できます。

   ```sh
   ollama pull gemma4:e4b
   ```

2. テスト用の Ollama をクラウド無効・モデル常駐上限1で起動します。別の Ollama プロセスがポート11434を使用中の場合は、その実行環境の設定を確認してから切り替えてください。以下の変数は Ollama サーバーを起動するシェルに設定します。

   ```sh
   OLLAMA_HOST=127.0.0.1:11434 OLLAMA_NO_CLOUD=1 OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_NUM_PARALLEL=1 ollama serve
   ```

3. 独立 worktree の `.env.local` に以下を設定し、テスト用DBを使ってアプリを起動します。既存の用途別プロバイダー設定がある場合は、例のように両方を明示してください。

   ```dotenv
   LLM_PROVIDER=ollama
   LLM_DIALOGUE_PROVIDER=ollama
   LLM_MINUTES_PROVIDER=ollama
   LLM_LOCAL_ONLY=1
   OLLAMA_DIALOGUE_MODEL=gemma4:e4b
   OLLAMA_MINUTES_MODEL=gemma4:e4b
   ```

   ```sh
   npm run dev -- --port 3001
   ```

4. テストセッションに合成した短い日本語の会話を入力し、質問生成、スロット更新、議事録生成を実行します。`ollama ps` とサーバーログで、指定したモデルがロードされ、既定値では議事録生成後に解放されることを確認します。続けて長めのテスト会話で、必要な根拠が残るか、初回ロードと分類を含めて画面の待ち時間に収まるか確認します。
5. テスト用 Ollama を停止し、新しい質問を生成します。エラーが記録され、OpenAIにリクエストが送られないことを確認します。クラウド無効をアプリ設定でも確認するには、`LLM_LOCAL_ONLY=1` のまま用途別プロバイダーを `openai` にし、サーバーを再起動します。対象の推論には `cloud_disabled` が記録されます。

`[llm inference]` は推論ごとにプロバイダー、モデル、用途、待ち時間、経過時間、取得できたトークン数と処理時間、アプリによる再生成回数、エラー種別を記録します。`[llm validation]` は同じ `callId` でJSON・スキーマ・用途別の検証結果を記録します。推論ログには発言、プロンプト、生成本文、外部APIのエラー本文を出力しません。

自動テストは `npm run test:llm-provider` で実行できます。テストは OpenAI と Ollama の通信を模擬します。

- [Ollama ローカル運用とクラウド無効化](https://docs.ollama.com/faq)
- [Ollama Chat API](https://docs.ollama.com/api/chat)
- [Gemma 4 のモデルタグ](https://ollama.com/library/gemma4/tags)
