# 非言語行動分析：既存システム調査と実装計画

作成日：2026-12-18（JST）。現行状態：2026-12-25に利用者が動作確認済みの実装を今回の到達点として了承。人手正解注釈・精度評価は2027年の課題。

本書の第1〜8節は承認時の設計記録であり、後続の更新を末尾に記載する。現在の実装・確認済み範囲は [現行状態一覧](nonverbal-status.md)、操作方法は各フェーズの手順、実績は [評価記録](nonverbal-analysis-evaluation.md) を参照。非言語行動から同意・理解・感情・心理的負担は推定しない。

## 1. 調査した構成と接続箇所

調査開始時は `local`（`dc875ef`）、未コミット変更なし。途中で共有作業ツリーが `main`（`4b2839d`）へ切り替わったため、以降のlocal固有コードは `git show local:<path>` で確認した。この作業ではcheckout、merge、reset、サービス起動、DB接続・更新、環境ファイルの表示を実施していない。ブランチ一覧はローカルの参照であり、remoteをfetchして最新性を検証したものではない。

| 項目 | 現状と追加する接続 |
| --- | --- |
| 基盤 | Next.js 16.2.4、React 19、TypeScript、Prisma 7系、`@prisma/adapter-pg`、PostgreSQL。App Routerの画面とローカルAPIに追加可能 |
| 対話ライフサイクル | `app/session/page.tsx`、`app/api/session/start/route.ts`、`app/api/session/[id]/route.ts`。カメラは独立したサービス・小さいUIコンポーネントとして接続 |
| PCマイク | `lib/client/pc-transcription.ts`、対話ページの録音ハンドラー。録音区間をWhisperへ送信し、発話として保存 |
| ステレオマイク | `lib/client/stereo-mic/{capture,segmentation,transcription,session-input}.ts`。左右チャンネルを役割へ対応付け、サンプル位置と時間原点から発話区間を取得。休止・再開・処理待ち・欠損検出あり |
| スマホマイク | `app/mic/remote-mic-client.tsx`、`app/api/remote-mic/local/*`、役割別状態管理。別端末の時計誤差は別途扱う |
| 音声認識 | `lib/server/transcription/local-whisper.ts`。既定はloopbackの8178番、ローカルWhisper、同時リクエスト数制限あり。認識完了時刻は発話時刻として使わない |
| LLM | mainはOpenAI中心。localには `lib/ai/provider.ts`、`local-only.ts`、`session-profile.ts` と `npm run dev:gemma26` があり、Ollamaを利用可能。非言語処理はこれらへ入力しない |
| 読み上げ | VOICEVOX。`lib/client/realtime-speech.ts` がWeb Audio開始・終了を返し、対話ページがマイク停止・復帰と再生ログを調整 |
| 保存 | `prisma/schema.prisma`、`lib/prisma.ts`、`lib/db-config.ts`。既存発話は `utterances`、話題はtopicId/topicIndex、AI提示関連は `ai_intervention_logs` 等 |
| 管理画面 | `app/admin/page.tsx`、`app/api/admin/{sessions,session/[id]}/route.ts`。確認したハンドラーに研究者認証はないため、そのままアクセス制御として流用しない |

### 時間軸の重要な既存仕様

`lib/server/utterance-timing.ts` の `pickUtteranceTimingBase()` は `startedAt` を返す。したがって共通原点は **sessions.started_at** とする。`dialogue_started_at`、カメラ開始時刻、テーマ開始時刻を原点に置き換えない。

`app/api/utterance/route.ts` はクライアントのstartedAt/endedAtを相対時刻へ変換するが、欠けた場合には要求受付時刻へフォールバックする。手入力、開始終了が同じデータ、旧データの補完時刻を「実発話区間」とみなさない。既存 `analysis_version` と取得経路を調べ、不確実な区間は分析対象外または研究者注釈待ちにする。

`AIInterventionLog` はrequestedAt/generatedAt/displayedAt/metadataを持ち、読み上げログにはplaybackStartedAt、playbackEndedAt、mutePreparedAt、micsResumedAt等がある。ただし `AISpeechState` は最新の制御状態であり、再生区間の履歴ではない。サーバー上の「再生開始要求」も実際の音声出力開始と異なる。

## 2. 開発ブランチ

推奨起点は **local / dc875ef**、新規ブランチ名は依頼文候補の **feature/nonverbal-analysis** とする。

- localにはステレオマイク修正 `d1414b1` とローカルPostgreSQL対応が含まれる。
- mainとの差分にはOllamaプロバイダー、専用起動、モデル設定のセッション固定、テーマ競合対策がある。今回のローカルLLMとの同時動作検証に適する。
- mac、feature/bookにもステレオ対応があるが、今回必要なlocal固有のLLM構成を直接の起点にできるlocalを優先する。
- `origin/feature/local-llm` のコミットはlocalに対して履歴上未包含だが、localには別の移植実装がある。ブランチ名だけで追加マージしない。multi-llm-comparisonも一括で取り込まない。

Phase 2の承認を受け、`dc875ef` から `feature/nonverbal-analysis` を作成し、`/home/acp/.codex/worktrees/nonverbal-analysis/ai-chat-app` にGit worktreeを作成してこのチャットに添付済み。既存チェックアウトと別ブランチのコードは変更していない。

## 3. 追加・変更予定ファイル

以下は承認時の実装予定。Phase 2で追加した実ファイルはプロトタイプ操作手順に記載し、Phase 3の独立した検出コア・合成データ・再計算CLIは先行準備済み（[検出コアの説明](nonverbal-nod-detector.md)）。[聞き手集計・反応時間・観測区間のコア](nonverbal-analysis-metrics.md) も先行準備した。利用者のPhase 2復帰確認と次段階の指示を経て、カメラ画面への検出結果表示と停止中の閾値調整UIを接続した（[操作方法](nonverbal-nod-prototype.md)）。Phase 3実機精度とPhase 4以降の接続は未完了。

| フェーズ | 追加予定 |
| --- | --- |
| 2 | `app/nonverbal-test/page.tsx`、同ディレクトリのclient/UI/CSS、`lib/nonverbal/{types,pose,tracking,clock}.ts`、`lib/client/nonverbal/{capture,worker-protocol}.ts`、`lib/workers/nonverbal.worker.ts` |
| 2 | `scripts/prepare-nonverbal-assets.mjs`、`public/nonverbal/` のWASM・モデル・manifest、ライセンス記録、pose/tracking/clock/Workerのテスト |
| 3 | `lib/nonverbal/nod-detector.ts`、`scripts/test-nonverbal-nods.mjs`、`tests/fixtures/nonverbal/` の合成姿勢系列・正解イベント |
| 2・4 | 研究者認証 `lib/server/researcher-auth.ts`、`app/api/researcher/session/route.ts` はPhase 2に前倒しし、テストページ内にログイン画面を実装。Phase 4で `lib/nonverbal/config.ts`、`lib/server/nonverbal/{guard,store,validation}.ts` とDB保存用ガードを追加 |
| 4 | `app/api/nonverbal/runs/route.ts`、`app/api/nonverbal/runs/[runId]/{chunks,events,stop}/route.ts`、`app/api/nonverbal/clock/route.ts`、`lib/client/nonverbal/{recorder,event-recorder}.ts`、`app/session/nonverbal-panel.tsx`、加算的migration |
| 5 | `lib/nonverbal/{intervals,summaries,responses}.ts`、`app/admin/nonverbal/[sessionId]/page.tsx` とtimeline UI、`app/api/admin/nonverbal/[sessionId]/{route.ts,analyze/route.ts,annotations/route.ts,csv/route.ts}` |
| 6 | `scripts/evaluate-nonverbal.mjs`、`scripts/measure-nonverbal-load.mjs`、`docs/nonverbal-analysis-evaluation.md`、注釈・計測手順と匿名化した評価結果 |

変更予定：Phase 2でpackage.json/package-lock.jsonに固定した `@mediapipe/tasks-vision` と専用準備・テストコマンド、Phase 4でPrismaスキーマへ新規モデル・Sessionへのrelation、対話ページへ開始終了と提示イベントのフック、Phase 5で管理画面に分析ページへの導線、READMEに起動・フラグ・操作手順を追加する。

音声の区間情報を補う必要がある場合のみ、`SessionStereoInput` とマイク制御の通知を追加する。既存の認識・LLM処理のアルゴリズムは今回の対象にしない。非言語テーブルを既存の議事録用includeやLLM入力へ追加しない。

## 4. ライブラリ、カメラ、役割追跡

新規ライブラリは `@mediapipe/tasks-vision` を中心とし、数値処理・SVGタイムライン・CSVは当初TypeScriptで実装する。既存Prisma/pgを利用し、OpenFace、Py-Feat、顔認証、感情推定、追加チャート基盤は導入しない。

MediaPipeの公式資料はVIDEOモード、複数顔、顔変換行列を提供している。Webの推論は同期呼び出しであり、独立Workerに置く。二人の場合は単一顔用の内蔵時間平滑化を前提にせず、役割追跡後に自前で平滑化する。資料：[Face Landmarker公式](https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker?tab=Web)（2026-12-18確認）。採用バージョンはPhase 2のWorker試験で確定し、lockfile・WASM・モデルのSHA-256を揃える。

設定案：videoのみ、1280×720をideal、10Hz、最大二人、CPU/WASM、VIDEO、顔変換行列有効、blendshape無効。ブラウザが内蔵カメラを自動選択する保証はないので、研究者がdeviceを選択できるようにする。解像度・取得fpsはgetSettings、解析Hz・重複フレーム・破棄数は実測して別々に記録する。

requestVideoFrameCallback等でフレームを取得し、**取得時刻をWorker送信前に付与**する。同時推論は一件だけとし、busy中は送信せず破棄数を記録する。ImageBitmapを転送し、成功・失敗・停止時すべてでcloseする。Workerは一時ランドマークから位置と姿勢だけを返し、ランドマーク・画像は保存・ログ出力しない。Worker内でのImageBitmap/OffscreenCanvas/WASM初期化はMac/Linuxの対象ブラウザで検証し、不対応時はカメラ機能のみ停止する。

モデル/WASMは準備コマンドで明示的に取得・検証してローカル配信する。通常起動時のダウンロード、CDNへのfallbackは設けない。フラグ無効時にモデル・Workerをロードしない。

### 座席と役割

2026-12-18の利用者の補足「場所が変わることはない」を受け、座席固定方式へ変更した。未反転画像の左右とelder/caregiverを開始前に手動対応付けし、その後は各顔の現在の左右領域から役割を割り当てる。MediaPipeの配列順序や顔の特徴を人物IDには使わない。

横向きや遮蔽で顔が消えても、時間制限なく左右の設定を保持する。再び顔が映れば、その側の役割で直ちに再開する。見えない間の角度は欠測。中央・重なり・同じ側に複数の顔がある場合は観測不能にするが、設定自体は解除しない。旧方式の0.5秒/2秒期限、位置・サイズ連続性、2フレームの再取得条件は廃止した。

停止・再接続・明示的な座席変更では設定を確認し直す。この運用では座席の人の入替を自動検出できないため、座席変更時は研究者が役割を設定し直す。

姿勢は変換行列の回転成分からEuler角へ変換し、単位をdegreeに統一する。行列の配置・回転順序・鏡映・角度unwrap・特異姿勢をテストする。原行列の座標仕様と実機の上下左右回転を照合し、「下向きを正」とする正規化の符号を実機確認後に固定・バージョン管理する。

品質はvalid/reasonと顔の大きさ、画角端、過大yaw/roll、追跡曖昧性、フレーム間隔等の観測条件から定義する。SDK設定のconfidence閾値を各サンプルの実測信頼度として保存しない。

## 5. 時刻同期と具体的なDB設計

### 時計・提示・欠測

ブラウザでserver時刻を往復測定し、最小RTTの推定offsetと誤差幅、performance.timeOrigin、基準performance.now、session.started_atをrunへ記録する。フレーム時刻は単調時計からsession-relative msへ写像する。Worker用VIDEOの単調timestampとDB保存用session-relative msは別フィールドとして扱う。クライアント時計とサーバー時計を単純に差し引かない。

開始・終了・定期heartbeatで時計ずれを確認する。スリープ、時計の飛び、再読込、カメラ再接続、役割再確認はrunを区切り、未観測区間を残す。ブラウザ強制終了では終了通信を保証できないので、heartbeatの期限切れrunはabortedとし、最後の確定サンプル以降を有効時間へ含めない。

提示イベントは画面の実表示後のcallbackから記録し、DBでtopicを更新した時刻と分ける。質問ID/表示ID、topicId、playbackIdを持たせる。音声提示の反応基準は完了したWeb Audio再生終了callbackの代理時刻、人の提示は注釈した提示発話の終了、画面のみは表示時刻。失敗・キャンセル再生に正常終了と同じ意味を与えない。マイク停止・復帰・echo-guardをイベント履歴で保持し、その間の未取得音声を沈黙とみなさない。

スマホ音声は端末別offsetと精度を検証できなければ、精密な反応時間の算出対象外にする。PCの録音範囲も音響学的発話範囲と同一ではない。区間の取得方法・精度・注釈状態を保持し、音声paddingやASR確定待ちを反応時間へ混入させない。

### モデル案

既存と同じくPrismaのcamelCaseを `@map` でsnake_caseへ対応付け、Jsonは `@db.JsonB` とする。IDはString/cuid、相対msはInt、絶対日時はDateTime、率はnullable Float。既存テーブルは削除・名前変更しない。

| テーブル | 主な列・制約 |
| --- | --- |
| nonverbal_runs | id、session_id FK、status（prepared/running/completed/aborted）、model_name/version/hash、asset_manifest JSONB、requested_camera/actual_camera JSONB、role_assignment JSONB、clock_sync JSONB、detector_parameters JSONB、started_at/ended_at、t_start_ms/t_end_ms、last_heartbeat_at、stop_reason、metrics JSONB（解析Hz・取得fps・推論p50/p95・破棄数）。index(session_id, started_at) |
| nonverbal_chunks | id、run_id FK、role、chunk_seq、t_start_ms/t_end_ms、schema_version、payload_hash、samples JSONB。UNIQUE(run_id,role,chunk_seq)、index(run_id,t_start_ms)。約5秒単位で二役割をまとめてAPI送信、DBでは役割ごとに保存 |
| nonverbal_events | id（クライアント生成可）、run_id FK、event_type、role nullable、t_start_ms/t_end_ms、duration_ms、amplitude_deg nullable、quality JSONB、utterance_id nullable FK、prompt_event_id nullable自己FK、topic_id/topic_index、playback_id、source_event_id、time_method、timing_uncertainty_ms、algorithm_version nullable、parameters JSONB、analysis_revision nullable、annotation_status、metadata JSONB。index(run_id,event_type,t_start_ms) |
| nonverbal_summaries | id、run_id FK、role、scope_key（sessionまたはtopic識別子）、t_start_ms/t_end_ms、nod_count、candidate_listener_ms、valid_listener_ms、nods_per_minute nullable、coverage_percent nullable、aggregation_version、analysis_revision、parameters JSONB、quality_status。UNIQUE(run_id,role,scope_key,analysis_revision)。セッション全体値はrunの率の平均ではなく区間・回数を統合して算出 |
| nonverbal_annotations | id、run_id FK、utterance_id nullable FK、event_id nullable FK、t_start_ms/t_end_ms、role nullable、label（substantive/backchannel/unknown/presentation等）、timing_method、researcher_id、revision、created_at。手動補正を発話本文・元の検出イベントと分離して保存 |

注釈用テーブルは元の四テーブル案に追加する。既存のutterancesに発話種別や手動修正の履歴がないため必要。提示後の反応結果はまず元イベントと注釈から計算して返し、算出時の観測窓・バージョンを結果に含める。

roleをelder/caregiverに制限し、負時刻、end < start、NaN/Infinity、重複・逆順timestamp、過大JSON、チャンク範囲外サンプルをAPIとDBのCHECK等で拒否する。nullable roleは人物に属さないイベントのみ。utterance/prompt/run/sessionの所属一致も検証する。

同じseq・同じhashの再送は成功として返し、同じseqで異なる内容は409にする。チャンクとイベントは有界キュー・再送・ACKで保存し、永続化できなければ欠損表示する。終了時は最終5秒未満もflushしてからrunを閉じる。pagehideはbest effortで、成功したと仮定しない。

再分析は元チャンクを変更せず、新しいanalysis_revisionへイベント・集計をtransactionで作成する。失敗したrevisionを公開しない。二重実行を抑止し、CSVにrun/revision/モデル/パラメータを含める。FK削除時の方針はSession削除→runと従属データをcascade、発話削除→関連参照をSetNullとし、既存発話・議事録を非言語側から削除しない。

### JSONB保存形式の例（提案、実DBの取得結果ではない）

```json
[
  {"t_ms":12000,"pitch":3.2,"yaw":-1.1,"roll":0.4,"valid":true,"reason":null,"quality":"usable"},
  {"t_ms":12100,"pitch":null,"yaw":null,"roll":null,"valid":false,"reason":"role_ambiguous","quality":"unobservable"}
]
```

無効時に0度や前回値で埋めない。予定周期の欠落も欠測区間として扱う。

Phase 4で研究者が確認するSQL例（migration実装後に実行）：

```sql
SELECT id, session_id, status, actual_camera, clock_sync
FROM nonverbal_runs WHERE session_id = $1 ORDER BY started_at;

SELECT role, chunk_seq, t_start_ms, t_end_ms, samples
FROM nonverbal_chunks WHERE run_id = $1 ORDER BY chunk_seq, role;

SELECT event_type, role, t_start_ms, t_end_ms, utterance_id, prompt_event_id
FROM nonverbal_events WHERE run_id = $1 ORDER BY t_start_ms;
```

### ローカル制限と研究者認証

サーバー側 `NONVERBAL_ENABLED=1` の明示時だけ有効とし、既定は無効。getUserMediaの開始にも研究者の明示操作を要求する。全非言語API、テストページ、分析ページ、CSV、再分析・注釈で共通guardを使い、無効時はデータを返さない。

`resolveDatabaseConfig("app")` を使い、実際に利用する接続がprovider=local、localOnly=true、host=127.0.0.1である場合のみ許可する。Neon・クラウド設定時は保存だけでなく読込・計測開始も拒否し、非言語用に別のクラウドfallbackを設けない。既存アプリがNeonへ接続できることは非言語保存の許可にならない。

研究者認証はサーバー環境に設定した秘密値によるログインと期限付き署名HttpOnly/SameSite Cookieを初期案とする。秘密値はNEXT_PUBLICへ出さない。認証未設定では拒否し、変更系にOrigin/CSRF対策、認証に試行制限を設ける。参加者用sessionAccessTokenHashは研究者権限の代用にしない。既存管理API全体の認証刷新は別範囲とし、新しい分析画面は保護した専用APIだけを読む。

特徴量・映像・ランドマークを外部ログ、OpenAI、Ollama、議事録生成へ送らない。非言語ページの通信先を同一originに限定し、ローカルサーバーからの外部送信も検査する。ローカルDBだけではブラウザからサーバーまでのローカル性は保証できないため、初期運用はカメラとNext.jsを同じPCで動かす。遠隔公開経路は初期受入対象外とする。

## 6. うなずき検出・分析アルゴリズム

### 再実行可能な検出

純粋なTypeScriptモジュールに保存samplesとパラメータを渡し、イベント列を返す。WorkerやPrismaへ依存させない。画面上の速報と終了後の確定分析は同じ処理を使い、速報は確定値と区別する。

1. run/roleで分離し、validかつ連続した系列だけを処理する。欠測、run切替、追跡再割当、過大な間隔で状態・フィルターをresetする。
2. timestamp差に基づく時間平滑化と安定区間からの基準姿勢を計算する。動作候補中の基準追従は止める。
3. `idle → descending → returning → cooldown` の状態遷移で、下向き変位の開始、最大変位、基準への復帰を認定する。
4. 振幅・最短/最長時間・復帰幅・yaw/roll・観測条件を確認する。戻らない俯きや長い姿勢変化は成立させない。
5. 連続動作の統合窓と再検出禁止時間を適用し、原動作の内訳も保持する。主要指標の「一回」が個別周期か統合boutかをパラメータとCSVに明記する。

平滑化ms、最小角度deg、最短/最長動作ms、復帰幅deg、統合ms、禁止ms、最大許容サンプル間隔、yaw/roll制限を設定可能にする。初期値は模擬データ調整用であり、確定した科学的閾値として提示しない。パラメータを全イベントと分析revisionに紐付ける。

頭部姿勢だけで「メモを見て戻る」「前傾して戻る」をうなずきと完全に区別することはできない。紛らわしい動作は人手の参照ラベルで偽陽性として評価し、観測品質で除外した割合も報告する。

### 聞き手時間とうなずき率

発話をsubstantive/backchannel/unknownに注釈し、まず信頼できる実発話時刻を持つデータだけを利用する。短い相づちを文字数だけで自動確定しない。手入力・時刻補完・種別unknownは分析上明示する。

候補聞き手区間は「相手の実質的発話区間」から「本人の実質的発話」「重複発話」「話者・時刻不明」「マイク停止・取得欠損」を差し引く。有効聞き手区間はさらに本人のrole/poseが観測可能な区間との積集合。半開区間[start,end)で区間和をとり二重計上を防ぐ。10Hzサンプルを単なる点として数えず、サンプル間隔上限と明示欠測から有効観測区間を作る。

うなずき開始が有効聞き手区間に入るイベントだけを数え、回/分 = count / validSeconds × 60。カバレッジ = validSeconds / candidateSeconds × 100。有効時間0の率はnull、候補時間0のcoverageもnull。テーマ境界で区間を分割し、run間の欠測を含めてセッション全体を集計する。

### 提示後の反応

観測窓は暫定15秒、設定可能。提示方法ごとの基準に対し、役割別の発話開始・最初の相づち・実質応答・うなずきを検索する。提示中の反応は負の相対時刻として別区分で表示する。提示イベントの重なりは保持し、どの提示へ関係付けたかを表示する。

`within_window`、`during_presentation`、`no_response`、`unobservable`、`partially_observed` を区別する。窓内に検出がなくても観測不足なら反応なしと確定しない。音声とカメラの観測可否は別々に判定する。心理的負担の尺度には変換しない。

## 7. 技術課題と検証方針

| 課題 | 検証・対処 |
| --- | --- |
| 二人が小さく映る、遮蔽・逆光・横向き | カメラ距離・照明・座席を試験。二人のcoverageとrole曖昧時間を測り、安定しなければPhase 2で配置を調整 |
| Worker/WASMのMac/Linux差 | 対象ブラウザごとに初期化・画像転送・CPU delegate・停止・再開を確認。失敗時は対話を継続 |
| 16GBでOllama/Whisperと競合 | A=既存のみ、B=カメラのみ、C=同時で比較。CPU/RSS/swap、UI遅延、推論Hz/p50/p95、ASR/LLM応答を収集 |
| 推論・保存待ち | フレームは一件、保存キューも上限を設ける。429/DB停止/再送/終了flushを試験し、欠損を隠さない |
| 不正確な発話境界 | 取得方式別に注釈・精度情報を付け、確定時刻やpaddingを使わない。種別・境界不明は集計対象外 |
| 役割の取り違え | 固定座席での遮蔽・再出現、中央・重なりの合成/実機試験。曖昧なフレームはinvalid、座席変更時は研究者が再設定 |
| 欠測とうなずきなしの混同 | UIに欠測帯、分母秒数、coverage、算出不可を表示。欠測またぎでイベントを生成しない |
| 研究条件の誤推定 | 現状conditionは任意Stringで対話画面からmvp等も使う。実験割付情報が未確認なので条件比較は今回行わない |

ユニットテストは合成姿勢で単発/連続うなずき、持続俯き、yaw/roll、姿勢drift、欠測、誤割当、時刻逆転、0分母、重複発話、テーマ/run境界を検証する。DB統合テストは一時ローカルPostgreSQLだけを使用し、再送冪等性、クラウド拒否、認証、所属不一致、再分析、終了flushを確認する。

実機評価は同意済み模擬対話を用い、調整/評価をペア単位で分離する。参照映像の収集は通常カメラ機能から分離し、同意・保存期限・削除方法を決める。可能なら二名が独立注釈し、±300msの一対一イベント照合でPrecision/Recall/F1、開始誤差、coverage、役割誤割当を算出する。合成データの成功を実機精度として報告しない。

暫定受入：二人それぞれcoverage 80%以上、F1 0.75以上、誤割当の黙認なし、音声欠落なし、発話終了→文字起こし表示p95の悪化200ms以内、30分連続、ローカル保存再読込、共通時間軸表示、無効時の既存機能維持。WhisperだけでなくVOICEVOX・Ollamaを含めた同時試験を行う。学術的妥当性を保証する基準ではない。

## 8. フェーズと利用者の確認ポイント

| Phase | 実装・成果 | 次に進む条件 |
| --- | --- | --- |
| 1（今回） | 本調査、起点・接続箇所・DB・アルゴリズム・変更予定の提示 | 利用者がこの計画と推奨ブランチを確認する |
| 2 | 独立カメラテスト、ローカルMediaPipe Worker、二人検出、座席割当、角度・実Hz・推論時間・欠測表示、開始停止。DB保存はまだ追加しない | 対象PCで起動URLを提示し、利用者が内蔵カメラで二人・角度を確認。安定しなければ原因と配置改善を先に行う |
| 3 | うなずき検出、閾値編集、合成テスト、同意済み模擬試験 | うなずき・俯き・横向き・前傾の区別と限界を確認 |
| 4 | フラグ・研究者認証・ローカルDB制限、run/チャンク/イベント保存、既存セッションと提示/音声/マイク同期 | 実際のSQL/JSONB、再送、停止、クラウド拒否、再読込を利用者が確認 |
| 5 | 提示・発話・姿勢・うなずき・欠測の共通timeline、選択時の発話本文、注釈、役割別/テーマ別集計、反応時間、最小CSV | 保存データとの整合と0/算出不可の区別を確認 |
| 6 | 二人30分、A/B/C負荷、精度、外部通信検査、既存機能回帰、評価書・操作書 | 暫定基準を実測判定。不達は原因・改善・手動注釈案を報告 |

Phase 2承認後の最初の到達点は `/nonverbal-test` で二人の頭部角度をリアルタイムに確認できる状態。通常セッションの映像保存・顔認証・感情推定・AI介入は追加しない。実験参加者での運用は倫理審査と同意内容の確認後に行う。

Phase 1ではソース・Git履歴・公式API仕様の照合を実施。Phase 2では合成テスト、通常ビルド、研究者認証のHTTP統合テスト、ブラウザ内でのローカルモデル推論まで確認した。詳細と未実施項目は評価記録に記載し、二人の実機検出・精度・負荷評価を完了扱いにしない。

Phase 2のプロトタイプはDB/APIへの特徴量保存を実装しておらず、localhostに限定して動作する。上記DBガードはPhase 4で保存導入前に実装する。研究者認証と既定無効のフラグはPhase 2から適用済み。

## 2026-12-25 Phase 4実装の更新

利用者の指示を受け、欠測の明示保存と既存発話のstarted_at基準へ接続した。現行の実装・操作・実DB証拠は [Phase 4手順](nonverbal-storage.md) を参照。四つの追加モデルを実装し、注釈テーブルと分析revision全体の公開処理はまだ未実装。上記の設計案のすべてを実装済みとみなさない。

## 2026-12-25 Phase 5実装の更新

利用者が実機で保存完了を確認し、Phase 5へ進行した。研究者用 `/admin/nonverbal/[sessionId]` に共通タイムライン、手動注釈履歴、不変の分析revision、役割別・テーマ別集計、提示後の反応時間、CSVを追加した。注釈と分析モデルも追加済みで、上記Phase 4時点の未実装事項を更新する。操作と算出不可の条件は [Phase 5手順](nonverbal-timeline.md) を参照。Phase 6の精度・30分・同時負荷の実測は未完了。
