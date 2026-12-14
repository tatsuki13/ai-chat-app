# ACPのローカルLLM評価

このworktreeはローカルDB対応とOllama Providerを統合しています。評価では合成発話を使用し、研究参加者のセッションをコピーしません。起動とテストは、他の作業ツリーや日常利用DBから分離してください。

## 準備と起動

合成データ用のPG17クラスタと `acp_test` の構築は [ローカルPostgreSQLの手順](local-postgres.md) を参照してください。評価用worktreeでそのDBの `LOCAL_DATABASE_URL` を設定し、`npm run db:test:migrate` を実行します。

モデルの取得にはネット接続が必要です。取得したモデルを使う評価時は、Ollamaをループバックだけで待ち受けさせ、クラウド機能を無効にします。16GBのMacでは同時に常駐するモデルを1つにします。

```sh
OLLAMA_HOST=127.0.0.1:11434 OLLAMA_NO_CLOUD=1 OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_NUM_PARALLEL=1 ollama serve
```

| 起動 | 使用モデル |
| --- | --- |
| `npm run dev:gemma` | `gemma4:e4b-it-qat` |
| `npm run dev:swallow` | `hf.co/mmnga/Llama-3.1-Swallow-8B-Instruct-v0.5-gguf:Q4_K_M` |
| `npm run dev:elyza` | `hf.co/elyza/Llama-3-ELYZA-JP-8B-GGUF:Q4_K_M` |
| `npm run dev:llm` | `OLLAMA_DIALOGUE_MODEL` と、必要に応じて `OLLAMA_MINUTES_MODEL` で指定 |

評価前に使うモデルを取得します。複数モデルの取得には時間とディスク容量がかかります。

```sh
ollama pull gemma4:e4b-it-qat
ollama pull hf.co/mmnga/Llama-3.1-Swallow-8B-Instruct-v0.5-gguf:Q4_K_M
ollama pull hf.co/elyza/Llama-3-ELYZA-JP-8B-GGUF:Q4_K_M
```

別のモデルを使う場合は、Ollamaに導入済みのタグをそのまま指定できます。

```sh
OLLAMA_DIALOGUE_MODEL=gemma4:e4b npm run dev:llm
```

既定の画面は [http://127.0.0.1:3032/session](http://127.0.0.1:3032/session) です。通常セッションを新規作成し、合成テキストを登録して既存の質問生成・テーマ遷移・議事録の操作を使います。起動時に実効設定とDBのホスト・DB名が表示されます。別プロファイルに変更した場合は新規セッションを開始してください。既存の評価セッションは、開始時に記録したモデル名・モデルのダイジェスト・パラメータが一致する構成で続けられます。

対話と議事録それぞれに `OLLAMA_DIALOGUE_`、`OLLAMA_MINUTES_` を接頭辞とする `TEMPERATURE`、`MAX_OUTPUT_TOKENS`、`NUM_CTX`、`THINK`、`KEEP_ALIVE`、`TIMEOUT_MS` を設定できます。共通の初期値は温度0.2、コンテキスト8192、Thinking無効です。出力上限は分類1536・質問512・議事録3072（質問は `OLLAMA_DIALOGUE_QUESTION_MAX_OUTPUT_TOKENS` で変更）、タイムアウトは対話150秒・議事録300秒です。プロンプトは共通です。Ollamaに伝えるJSON SchemaはProvider側で指定し、アプリは従来の質問制御と根拠検証を適用します。

## 同じ合成入力で再現する

Next.jsとは別に、同じ質問生成・分類・議事録関数を合成データで実行できます。専用モードでOllamaに直接接続し、DBは使用しません。各操作で発話、テーマ、スロット状態、質問履歴を作り直します。

```sh
npm run compare:llm -- gemma --fixture garden-values --stage question
npm run compare:llm -- gemma swallow elyza
OLLAMA_DIALOGUE_MODEL=gemma4:e4b npm run compare:llm -- custom
```

合成結果と計測値はGit管理外の `logs/local-llm-*.json` に保存します。`--output` でも出力先を指定できます。質問、分類、議事録を分けて、初回採用率、拒否・再生成、推論エラー、応答時間、トークン数、JSON検証、安全上の却下を確認できます。出力上限で途切れたJSONは失敗として数えます。使用できないモデルはレポートに起動エラーを記録し、残りのモデルの評価を続けます。日本語の自然さ、文脈適合、質問・分類・議事録の妥当性は、レポートの期待条件を参照して人が判定します。Ollamaが報告する実行前後の常駐サイズを記録します。ピークメモリは別途計測してください。

分類は、生成結果を受け取れて、スロット候補がすべて既存の検証を通った試行を採用として数えます。却下された候補の数と理由は分類結果に記録します。

## 外部通信と音声

評価用コマンドはDBとLLMをローカル専用に固定します。Ollamaの推論に失敗しても、外部LLMへ切り替えません。外部のPCマイク文字起こし、旧スマホRealtime接続、OpenAI読み上げのAPIは、ローカル専用モードでは送信前に拒否します。スマホ向けローカルWhisperは別プロセスです。この起動コマンドではWhisperを起動しないため、初期評価はテキスト入力で行います。

出力検証は質問の禁止話題や助言の代表的な表現を検出し、既存の再生成またはエラー処理に渡します。合成ケースと人手確認を使い、婉曲表現や長い対話も確認してください。推論ログには発話本文、プロンプト本文、生成本文を追加しません。
