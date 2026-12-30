# localブランチのGemma26構成

統合版プレACP開発では、`ACP_SHARED_CONTEXT=1` で共有文脈方式、`ACP_OLLAMA_MAX_CONCURRENCY=1|2` でアプリの要求枠を選べる。既定は従来文脈・直列。共有方式は追加マイグレーションが必要。
議事録用モデルの既定保持時間は5分、コンテキスト容量は質問用と同じ値。明示した設定は維持する。Ollama側の2並列と実機性能は別途確認する。
詳細は `preacp-local-llm-development-plan-v3.md` と `preacp-phase4-report.md`、`preacp-phase5-report.md` を参照。

## 起動

```sh
npm run dev:gemma26
# 別ポートを使う場合
npm run dev:gemma26 -- --port 3001
```

起動完了後、`http://127.0.0.1:3000/session` を開く。終了は起動元でCtrl+C。
Ollamaは既存のローカルデーモンを再利用し、モデルのpullは行わない。
PostgreSQL、Whisper、VOICEVOX、Next.jsはmainの `scripts/start-system.mjs` で管理する。
ランチャーが起動したサービスは停止し、起動前から動いていたサービスは停止しない。
DB・音声エンジンの配置と `.env.local` はREADMEの既存設定を使う。

起動時に以下を強制する。

- モデル：質問・分類・管理用意味判定・補助文章生成・議事録とも `gemma4:26b-a4b-it-q4_K_M`。
- `LLM_PROVIDER`、`LLM_DIALOGUE_PROVIDER`、`LLM_MINUTES_PROVIDER` は `ollama`。
- `LLM_LOCAL_ONLY=1`、`DB_PROVIDER=local`、`DB_LOCAL_ONLY=1`。OpenAIキーは子プロセスへ渡さない。
- 対話用・議事録用の `THINK=false`。ローカルOllamaの固定ループバック接続を使用する。
- `/api/show` で導入済みローカル重みを確認し、`/api/tags` のダイジェストを両用途で固定する。起動中に同じタグの重みが変わると `model_revision_changed` で拒否する。固定は起動ごとで、別起動では再確認する。
- セッションにモデル設定のfingerprintを保存し、異なる設定のセッション混用を拒否する。この構成で新しいセッションを作成する。

| 設定 | 対話（質問・分類など） | 議事録本文 |
| --- | --- | --- |
| コンテキスト長 | 8192 | 8192 |
| 出力上限 | 質問512、分類1536 | 3072 |
| タイムアウト | 150000ms | 300000ms |
| 常駐時間 | 5m | 5m |

統合版では議事録のコンテキスト長と保持時間を対話用の既定値に合わせた。`OLLAMA_DIALOGUE_MAX_OUTPUT_TOKENS`、`OLLAMA_DIALOGUE_QUESTION_MAX_OUTPUT_TOKENS`、`OLLAMA_MINUTES_MAX_OUTPUT_TOKENS` などの用途別変数で調整できる。NVIDIA GPUの選択は既存Ollamaデーモンが担う。以下の2026-12-17の検証実機ではRTX 5090 Laptop GPUを確認したが、今回のCloud環境にはGPUがなく、統合版のGPU性能は未測定である。

## 取り込み範囲

現行の `local` ブランチではAI入力と議事録の根拠文のマスキングを廃止し、氏名・住所・連絡先を含む原文を保持します。共有分析・議事録の保存結果は入力形式の版で区別し、旧形式の分析は次回分析時に原文から再生成します。ローカル専用起動は引き続き `npm run dev:gemma26` を使います。`npm run test:ai-input` で原文保持を検証できます（旧コマンド `test:anonymization` は同じ検証への互換エイリアスです）。

起点はmain `b11fccc`。参照元は `feature/multi-llm-comparison` の `73c771e`。
開始時は比較ブランチで、未コミット差分・既存localブランチはなかった。`git switch -c local main` で作成し、ファイル単位・必要差分単位で移植した。マージは行っていない。

- `lib/ai/provider.ts`：Ollamaへの用途別ルーティング、ローカル限定確認、ダイジェスト検査、JSON Schema、キュー制御、推論・検証ログ。
- `lib/llm.ts`、`lib/ai/acp-output-{formats,safety}.ts`：質問・分類・議事録・意味判定の生成結果をACP側で検証し、根拠と保存状態を既存ロジックで確定する。
- `lib/ai/session-profile.ts`、セッション作成・取得：モデル設定とセッションの対応をDBへ保存。
- 質問・分類・議事録API：リクエストIDとセッションIDを推論ログに対応付け。
- `app/api/chat/route.ts`：`manual_reflection` の文章生成もGemma26へ。silenceなどの固定文分岐は従来どおり。
- 管理画面の `semantic=1`：`buildSemanticSlotControlDebugState` も同じ対話用Gemma26へ。
- 旧OpenAI Realtimeセッション発行APIはローカル専用時に拒否。Whisper・VOICEVOXは利用可能。
- PCマイク：一度登録されたハンドラーが古いReactクロージャのテーマを使わず、認識開始時の `sessionRef.current` からテーマを取得する。
- テーマPATCH：会話ロック内で最新状態を確認し、現在テーマまたは次のテーマだけを許可。古いタブは409 `topic_conflict`、画面はDBの最新テーマへ復帰する。

他モデルの起動プロファイル、Swallow専用プロンプト、モデル比較スクリプト、比較用リソース計測機能は取り込んでいない。プロンプトの全面変更・分類方式の変更も行っていない。共有プロバイダーのOpenAI実装は既存コード・テストとの互換用に残るが、専用起動ではローカル限定ガードにより呼べない。

## 合成データによる実機確認（2026-12-17 JST）

導入済みダイジェスト：`5571076f3d70050487b26b341705799e0ab29b808164f90d20d4cf84f699d251`。

- `npm run dev:gemma26` で全サービスの起動完了。ブラウザでACP画面とVOICEVOX表示を確認。
- RTX 5090 Laptop GPU：推論中GPU使用率95%、VRAM 18,676MiB。`ollama ps` はGemma26・100% GPU・コンテキスト8192。`/api/ps` のモデルsizeとsize_vramはともに17,703,423,179 bytes。
- `SYNTH-GEMMA26-*` 専用セッションに「毎朝、庭の花を見るのが楽しみです。」を入力。質問生成は1回の推論で成功し、`question_policy.result_source=llm`、validation_failuresなし。
- テーマ2へ進め、「娘と毎週電話で話しています。困ったときは娘に相談します。」を保存。DBのtopic_id/topic_indexはテーマ2。古いテーマ1へのPATCHは409で、DBのテーマは2を維持。
- 両テーマの分類が成功。DBに発話2件、メインスロット6件、サブスロット50件。初回確認では根拠付きサブスロット4件が発話IDに対応。
- 議事録生成とDB保存が成功。`source=ollama`、`llmSucceeded=true`、`narrativeGenerationStatus=success`、`fallbackUsed=false`。初回の本文生成は501トークン、議事録API全体は約6.0秒。
- 管理APIの `semantic=1` はGemma26の `slot_debug` 呼び出しを確認（213トークン）。補助chatの `manual_reflection` は `moderator` 呼び出し、`source=ollama` を確認。silenceは `source=fixed` であり、LLM生成成功とは数えない。
- 比較ブランチの `quiet-morning-dialogue`（本人・介護者の合成8発話、拒否・条件・帰属の区別を含む）も別の専用セッションで確認。分類796トークン、本文588トークン、いずれも `stopReason=stop`。議事録API全体約15.7秒、フォールバックなしで保存。

実機のPCマイク録音そのものは未実施。PCマイクのテーマ修正はハンドラー回帰テストと、API経由のテーマ切り替え・DB保存確認を組み合わせて検証した。

再確認用：

```sh
# ACP起動後、別ターミナルで実行。専用合成セッションを新規作成しDBに残す。
node scripts/verify-gemma26.mjs
```

結果・DBスナップショットはgit対象外の `logs/gemma26-smoke.json`。HTTP結果だけでなく、質問のLLM成功、テーマ競合拒否、DB根拠、議事録の非フォールバック、APIとDBのMarkdown一致を検証する。
追加の今回の実測は `logs/gemma26-{gpu,long,auxiliary,chat}.json`、起動ログは `.local-runtime/logs/`。

## 最終調整の優先順位と制限

1. **高：6テーマ全体・長時間の入力で分類出力上限を評価する。** 今回の8発話では停止しなかったが、分類1536トークンは長い応答を保証しない。上限で不完全JSONになると `incomplete_response` / `stopReason=length`、分類側で `slot_classification_failed` になり、議事録APIは本文生成前の全テーマ分類で停止する。この経路は本文のルールベースフォールバックと異なる。失敗時はリクエストID・operation・outputTokens・stopReason・設定値を合わせて記録する。今回この失敗は未再現。
2. **高：分類・議事録の意味の精度を人手評価する。** JSONと根拠IDの検証成功だけでは意味の一致を保証しない。初回2発話では「娘へ相談する」という発言が議事録のconditionsに再表現された。8発話では「過去の話をしたくない」という拒否がundecided_thingsにも置かれた。拒否と未決定、条件と日常の事実、テーマ横断の位置付けを最終調整で評価する。
3. **中：実際のPCマイクでテーマ切り替えと長時間操作を確認する。** 今回は合成発話とハンドラーの自動テスト。物理マイク入力、複数タブの同時操作、6テーマ通しの音声体験を追加確認する。
4. **中：応答時間を評価する。** 初回質問約14.3秒（ロード込み）、常駐時の再確認は約2.7秒。分類と議事録の待ち時間は入力量で変動する。プロンプト・方式の大幅変更はこの移植の後で行う。

## 自動検証結果

- `npm run lint`：型チェック成功。
- 質問、処理整合性、テーマ、マイク選択、読み上げ、PCローカル文字起こし、実行時整合性、専用起動、LLMプロバイダー、DB設定、日本語API、復旧、匿名化の既存13スクリプト：すべて成功（node:test集計213件に加え日本語API検証）。
- `test-local-postgres.mjs`：実PostgreSQL上の2件成功。LLM通信を模擬する既存統合テストであり、上記の実Gemma26推論確認とは区別する。
- `test-system-start.mjs`：13件成功、スキップなし。Linux配布物の既定 `/var/run/postgresql` が存在しない環境でも実PostgreSQLテストを動かせるよう、テスト専用一時ソケット先を指定した。
- DBテストは `/tmp` の独立PG17クラスタ（55432/acp_test）にmigrationを適用して実施し、終了後に停止。アプリの55433/acp_localとは分離。
- `git diff --check`：成功。

起動確認に使用したACP・PostgreSQL・Whisper・VOICEVOXは専用ランチャーのSIGINTで正常停止済み。3000・55433・8178・50021の各ポートが閉じたことも確認した。既存Ollamaデーモンは再利用のため停止していない。
