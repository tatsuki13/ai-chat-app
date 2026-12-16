# ACPのローカルLLM評価

このブランチはmainの一括起動・ローカル音声処理とOllama Providerを統合しています。評価では合成発話を使用し、研究参加者のセッションをコピーしません。起動とテストは、他の作業ツリーや日常利用DBから分離してください。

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
| `npm run dev:gemma26` | `gemma4:26b-a4b-it-q4_K_M`（思考オフ） |
| `npm run dev:qwen9` | `qwen3.5:9b-q4_K_M`（思考オフ） |
| `npm run dev:qwen27` | `qwen3.5:27b-q4_K_M`（思考オフ） |
| `npm run dev:gpt-oss-swallow` | `hf.co/sashisuseso/GPT-OSS-Swallow-20B-RL-v0.1-GGUF:Q4_K_M`（思考レベル `medium`） |
| `npm run dev:llm` | `OLLAMA_DIALOGUE_MODEL` と、必要に応じて `OLLAMA_MINUTES_MODEL` で指定 |

各 `dev:*` コマンドはモデルのローカル専用設定・導入済みモデルのdigest確認を行った後、`dev:all` と同じランチャーでアプリ・Whisper・VOICEVOX ENGINE・ローカルPostgreSQLをまとめて起動します。既定のポート3000、`--port` による変更、Ctrl+Cで自分が起動したサービスだけを終了する動作も共通です。`dev:llm` も同じ起動管理を使います。

Whisperのモデル準備、ENGINEの配置、DBの初期作成は [README](../README.md) の初回準備を行ってください。Ollama本体の起動とモデルの取得は従来どおり事前に必要です。このコマンドはOllamaを自動起動・停止しません。

評価前に使うモデルを取得します。複数モデルの取得には時間とディスク容量がかかります。

```sh
ollama pull gemma4:e4b-it-qat
ollama pull hf.co/mmnga/Llama-3.1-Swallow-8B-Instruct-v0.5-gguf:Q4_K_M
ollama pull hf.co/elyza/Llama-3-ELYZA-JP-8B-GGUF:Q4_K_M
ollama pull gemma4:26b-a4b-it-q4_K_M
ollama pull qwen3.5:9b-q4_K_M
ollama pull qwen3.5:27b-q4_K_M
ollama pull hf.co/sashisuseso/GPT-OSS-Swallow-20B-RL-v0.1-GGUF:Q4_K_M
```

GPT-OSS-Swallowは [開発元のRLモデル](https://huggingface.co/tokyotech-llm/GPT-OSS-Swallow-20B-RL-v0.1) を量子化した [コミュニティ配布のGGUF](https://huggingface.co/sashisuseso/GPT-OSS-Swallow-20B-RL-v0.1-GGUF) を使用します。上表に思考設定を示したプロファイルは、対話と議事録の両方にその値を適用します。変更する場合は `dev:llm` でモデルと用途別の設定を指定してください。

別のモデルを使う場合は、Ollamaに導入済みのタグをそのまま指定できます。

```sh
OLLAMA_DIALOGUE_MODEL=gemma4:e4b npm run dev:llm
```

既定の画面は [http://127.0.0.1:3000/session](http://127.0.0.1:3000/session) です。通常セッションを新規作成し、合成テキストを登録して既存の質問生成・テーマ遷移・議事録の操作を使います。起動時に実効設定とDBのホスト・DB名が表示されます。別プロファイルに変更した場合は新規セッションを開始してください。既存の評価セッションは、開始時に記録したモデル名・モデルのダイジェスト・パラメータが一致する構成で続けられます。

スマホ用のTailscale Serve URLは、同じPCの `http://127.0.0.1:3000` へ転送します。各モデルの起動コマンドは共通の3000番を使用するので、PC・スマホのURLを変えずにモデルを切り替えられます。モデルを変更するときは、起動中のACPをCtrl+Cで停止し、次のモデルのコマンドを実行してください。PCとスマホのページを再読み込みして、新規セッションを開始します。既存セッションに固定されたモデルを変更することはできません。3000番が使用中の場合はエラーになり、別ポートへの自動移動は行いません。

以前の3032番で起動しているACPも一度停止してから、更新後のコマンドで起動し直してください。`-- --port 3032` のようにポートを指定する場合は、スマホURLの転送先も同じポートに合わせます。初回準備を終えたWhisperは、モデル別の起動コマンドが起動します。起動済みのWhisperが正常に応答する場合は、そのまま再利用します。

対話と議事録それぞれに `OLLAMA_DIALOGUE_`、`OLLAMA_MINUTES_` を接頭辞とする `TEMPERATURE`、`MAX_OUTPUT_TOKENS`、`NUM_CTX`、`THINK`、`KEEP_ALIVE`、`TIMEOUT_MS` を設定できます。共通の初期値は温度0.2、コンテキスト8192、Thinking無効です。出力上限は分類1536・質問512・議事録3072（質問は `OLLAMA_DIALOGUE_QUESTION_MAX_OUTPUT_TOKENS` で変更）、タイムアウトは対話150秒・議事録300秒です。現行のLlama 3.1 Swallowには専用の質問プロンプトを適用し、Gemma 26B、Qwen 9B・27B、GPT-OSS-Swallowは共通プロンプトを使います。Ollamaに伝えるJSON SchemaはProvider側で指定し、アプリは従来の質問制御と根拠検証を適用します。

## 同じ合成入力で再現する

Next.jsとは別に、同じ質問生成・分類・議事録関数を合成データで実行できます。専用モードでOllamaに直接接続し、DBは使用しません。各操作で発話、テーマ、スロット状態、質問履歴を作り直します。

```sh
npm run compare:llm -- gemma --fixture garden-values --stage question
npm run compare:llm -- gemma swallow elyza
npm run compare:llm -- gemma swallow elyza --fixture shopping-support-dialogue
OLLAMA_DIALOGUE_MODEL=gemma4:e4b npm run compare:llm -- custom
```

台本は [合成対話ファイル](../scripts/fixtures/local-llm-dialogues.mjs) にあります。`elder` が本人、`caregiver` が介護者です。`shopping-support-dialogue` では支援の条件と未決定事項、`quiet-morning-dialogue` では話者の区別と話題の保留を確認できます。`--fixture` で一つを選び、`--stage question`、`--stage slot_classification`、`--stage minutes` で測定対象を絞れます。

合成結果と計測値はGit管理外の `logs/local-llm-*.json` に保存します。`--output` でも出力先を指定できます。質問、分類、議事録を分けて、初回採用率、拒否・再生成、推論エラー、応答時間、トークン数、JSON検証、安全上の却下を確認できます。出力上限で途切れたJSONは失敗として数えます。使用できないモデルはレポートに起動エラーを記録し、残りのモデルの評価を続けます。日本語の自然さ、文脈適合、質問・分類・議事録の妥当性は、レポートの期待条件を参照して人が判定します。Ollamaが報告する実行前後の常駐サイズを記録します。ピークメモリは別途計測してください。

レポートの `fixtures` に評価した台本と期待条件、`profiles[].results` にモデルごとの結果が入ります。`result.question` は質問文、`result.decision` は質問・見送りなどの判定、`result.markdown` は議事録本文です。`elapsedMs` は処理全体、`loadTimings` は Ollama の推論単位の時間を記録します。

分類は、生成結果を受け取れて、スロット候補がすべて既存の検証を通った試行を採用として数えます。却下された候補の数と理由は分類結果に記録します。

## Mac全体のリソースと音声認識の余力

各試行で推論前後と推論中2秒ごとに、`ollama ps` の出力、Ollama APIが報告するロードサイズ・GPUサイズ・実際のコンテキスト長、Mac全体のメモリ・プレッシャー・スワップを記録します。GPU割り当て割合は `size_vram / size × 100` です。GPUの計算使用率とは別の値です。Apple SiliconではCPUとGPUがメモリを共有するため、ロードサイズとGPUサイズを足し合わせてはいけません。取得不能の値は `null` とエラーコードを残します。

```sh
npm run compare:llm -- gemma --fixture garden-values --stage question --cold-warm
```

`--cold-warm` は処理ごとに対象モデルをアンロードし、同じ合成入力を続けて2回実行します。最初の試行は初回読み込み、次は常駐時を測定し、モデルのロード時間も保存します。この測定ではKeep aliveを5分に固定します。アプリなど他のOllama利用プロセスを停止した専用の評価環境で実施してください。レポートの `modelResidentBefore` と実際のロード時間で条件を確認します。OSのファイルキャッシュは保持されるため、Macの再起動直後の測定とは条件が異なります。

`systemBefore`、`systemAfter`、`resourceSamples` にOS全体の状態を保存します。メモリ使用量の推計はactive・wired・圧縮メモリの合計、余力の推計は物理メモリとの差です。inactiveなど回収可能なメモリを含む概算であり、今後の割り当てを保証する値ではありません。`memory_pressure -Q` の空き割合、OSのnormal/warning/critical、スワップ、観測中の最小余力も合わせて確認してください。2秒未満のピークは取りこぼす可能性があります。

`compare:llm` による合成入力の測定には音声認識の同時起動を含めません。モデル別の `dev:*` コマンドは音声サービスも起動するため、この測定とは分けて扱います。レポートは `audioRecognitionRunning: false` と人手評価待ちを明示します。モデル選定では、分類・質問・議事録の各処理について、最低余力、プレッシャーの悪化、スワップの増加、初回・常駐時の待ち時間を確認し、次に音声認識を同時起動した条件で測定してください。音声モデルの必要メモリを実測するまで採用可否の自動判定は行いません。測定コマンド自体の負荷とMac上の他アプリも値に含まれます。

## 外部通信と音声

評価用コマンドはDBとLLMをローカル専用に固定します。Ollamaの推論に失敗しても、外部LLMへ切り替えません。PC・スマホの文字起こしはローカルWhisper、読み上げはローカルVOICEVOXを使用でき、モデル別の `dev:*` コマンドで一緒に起動します。旧スマホRealtime接続など、外部サービスへ接続する音声APIは引き続きローカル専用モードで送信前に拒否します。`compare:llm` は従来どおり音声サービスを起動せず、合成テキストだけで測定します。

出力検証は質問の禁止話題や助言の代表的な表現を検出し、既存の再生成またはエラー処理に渡します。合成ケースと人手確認を使い、婉曲表現や長い対話も確認してください。推論ログには発話本文、プロンプト本文、生成本文を追加しません。
