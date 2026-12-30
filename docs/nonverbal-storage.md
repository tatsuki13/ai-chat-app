# 欠測保存・発話との同期（Phase 4）

2026-12-25。利用者が深い俯きの欠測を保持する方針を確認し、発話同期とDB保存への移行を指示した。通常のうなずきで二人の検出数が増え、顔が見えない間は欠測になり正面へ戻すと復帰することは利用者確認済み。深い俯きの途中を補間して検出する処理は追加していない。

## 接続と操作

`NONVERBAL_ENABLED=1`、32文字以上の `NONVERBAL_RESEARCHER_KEY`、`DB_PROVIDER=local`、`DB_LOCAL_ONLY=1`、127.0.0.1を指す `LOCAL_DATABASE_URL` が必要。既定は無効。Neonや別ホスト、ローカル限定を解除した設定では、非言語APIの開始・読込・保存を拒否する。

1. 使用するローカルDBをバックアップし、接続先を確認して `npx prisma migrate deploy`、`npx prisma generate` を実行する。既存発話・議事録の削除や書換えを行うマイグレーションはない。
2. 同じ設定でアプリを起動し、通常の `/session` を開く。非言語機能が有効な場合だけ研究者用の準備欄が追加される。研究者キーでログインし、対話開始前にカメラを接続して左右の役割を確認する。
3. 対話開始に合わせて保存ランを作成する。対話中は保存状態と停止操作を表示し、参加者へうなずき回数・角度グラフを表示しない。非言語の失敗は既存対話を中断させない。
4. 停止するとカメラはすぐに止まり、端数の姿勢チャンクとイベントを保存してからランを閉じる。「保存完了」まで画面を閉じない。対話終了時にも停止を要求し、既存の発話・議事録処理に非言語データを渡さない。
5. 保存欄の「保存データと発話の時刻を確認」、または `/nonverbal-data/<sessionId>` でラン・イベント・姿勢JSONB・既存発話を確認する。研究者認証とローカルDBガードを通ったAPIだけがデータを返す。

独立した `/nonverbal-test` でも、実在する未終了セッションIDを入力して「このセッションへ保存を開始」で保存を試せる。通常対話との同時利用は、タブを切り替えるとカメラが止まるため、同じ `/session` 内のパネルを使う。カメラ準備をしなくても対話機能は利用できる。

## 時間軸とデータ

既存の発話 `utterances.start_ms/end_ms` と同じ `sessions.started_at` を原点とする。ブラウザでサーバー時刻を3回往復し、最小RTTの中点をperformance.nowと対応付ける。ランへ時刻原点・同期値・誤差幅を残す。カメラは画像変換・Worker送信前に付けた取得時刻を変換し、推論完了・保存完了時刻は動作時刻に使わない。

5秒ごとのheartbeatで時計差を再確認し、時計検査イベントに往復誤差幅とずれを記録する。大きな時計不連続、非表示、再接続は同じランへ無理につながない。30秒heartbeatがないランは、次の状態取得・新規開始時にabortedへ更新される。未観測区間を有効な観測時間とみなさない。

姿勢は役割別に約5秒・最大50サンプルで送信する。無効サンプルは次の形で保存する。

```json
{"t_ms":97353,"pitch":null,"yaw":null,"roll":null,"valid":false,"reason":"face_missing"}
```

0度や直前の角度で埋めない。上記は合成保存例。リクエストは既知項目だけを受け付け、画像・ランドマーク・任意メタデータを拒否する。モデル名・版・ハッシュ・カメラ設定・実測値・固定座席設定・検出パラメータをランに保持する。DBのCHECKでも負時刻、不正な役割、逆順・不正な欠測JSONを拒否する。

同じ `(run_id, role, chunk_seq)`・同じ内容の再送は成功として返し、異なる内容の再送は409。順番飛ばしや前チャンク以前の時刻を拒否する。ブラウザ待ち行列は最大12バッチ、再試行は最大3回。上限・保存失敗では未保存を表示し、データを捨てて保存成功にはしない。

終了時は最終チャンク番号を照合し、保存済みの元系列からサーバーでうなずきを再計算する。アルゴリズム版・全パラメータ・品質・周期の内訳をイベントに残す。同時刻の発話が一意の場合は発話ID、15秒以内の提示が一意の場合は提示IDを付けるが、関連は `temporal_candidate` であり、同意や因果関係ではない。候補が複数ならIDを決めず候補一覧を残す。手入力の時刻を実発話開始として自動関連付けしない。

## 提示・音声・マイクの同期範囲

テーマ・質問はReact表示後のrequestAnimationFrameで、AI音声は実際の再生開始コールバック・再生終了結果で記録する。再生失敗・中止は正常終了と分ける。イベントにtopic/playback ID、時刻方式、同期誤差幅を含め、提示文・音声そのものを複製保存しない。

生成した質問の要求IDは `questionId` として送信し、イベントの `metadata.questionId` に保存する。画面提示・音声開始・音声終了をこのIDで対応付ける。`promptEventId` は同じランに保存済みの非言語イベントを参照するためのIDであり、質問の要求IDには使わない。DBの参照先チェックは維持する。`npm run test:nonverbal-storage` は、読み上げON/OFFそれぞれの質問提示を、画面イベント生成・SessionRecorder・保存APIの検証まで通して確認する（通信とDBアダプターはモック）。

PCの押下録音は実際に取得を開始・停止したコールバックを記録する。ステレオは取得状態、AI再生・待機・エラーによる停止を区別する。スマートフォンは接続表示だけから正確な取得境界を推測せずunknownとして記録する。端末側の時計校正を追加するまでは、スマートフォン停止区間を精密な反応時間の根拠にしない。

既存発話はsourceと取得方式を保ったまま読む。ASRの確定時刻は実発話の開始終了には置き換えない。既存データに境界が推定・補完されている可能性は残るため、定量集計には注釈が必要。相づち・実質発話の自動分類も追加していない。

## 実PostgreSQLでの確認結果

専用PG17 `127.0.0.1:55432/acp_test`、非管理者のテスト用ロールで確認。既存の実験DBにマイグレーション・データを書き込んでいない。今回の検証用PGバイナリはnpmの [embedded-postgres](https://www.npmjs.com/package/embedded-postgres) を `/tmp` に分離導入し、アプリの依存には追加していない。通常運用は既設のローカルPostgreSQLを使う。

合成系列で、親世代は一つの完了動作、子世代は動作途中に一つの `face_missing` を含めた。保存後の再計算は親世代1件・子世代0件となり、欠測またぎの復元を行わないことを確認した。発話開始97055ms付近・うなずき開始97155ms付近のように、同じ時間軸でSQL結合できた。実際の値とIDは [実DBから取得した合成保存例](nonverbal-storage-synthetic-example.json) に保存する。実機の精度評価結果ではない。

```sql
SELECT id,session_id,status,clock_sync,role_assignment,detector_parameters
FROM nonverbal_runs WHERE session_id = '<sessionId>' ORDER BY started_at;

SELECT role,chunk_seq,t_start_ms,t_end_ms,samples
FROM nonverbal_chunks WHERE run_id = '<runId>' ORDER BY chunk_seq,role;

SELECT e.role,e.t_start_ms,u.start_ms,u.end_ms,u.text
FROM nonverbal_events e
JOIN nonverbal_runs r ON r.id=e.run_id
JOIN utterances u ON u.session_id=r.session_id
WHERE r.id='<runId>' AND e.event_type='nod'
  AND e.t_start_ms>=u.start_ms AND e.t_start_ms<u.end_ms;
```

再現テストは次のコマンド。DB統合・合成例投入コマンドは既存の専用PG17テストDB検証を通すため、通常DBやクラウドを指定すると拒否する。

```sh
npm run test:nonverbal-storage
npm run test:nonverbal-storage-db
npm run nonverbal:synthetic-storage
npm run lint
npm run build
```

## 残る確認

実カメラ・実音声・LLMを同時に使った保存、終了flushと再読込の利用者確認が必要。ブラウザ強制終了・電源断では最終通信を保証できず、成功表示にも切り替えない。端末別の精密な音声取得校正、注釈履歴、分析タイムライン・集計の永続化・CSV、30分の負荷比較、実機の精度評価は後続の作業。nonverbal_summariesは構造だけを追加しており、この段階では集計済みとして扱わない。

## 任意のローカル録画（2026-12-30追加）

「映像もローカル保存」を選択した場合は、角度保存APIとは別の専用APIで音声なし動画をこのPCへ保存する。録画のDB追加・操作・保存先は [ローカル録画](nonverbal-video.md) を参照。映像保存を選択しない場合は従来どおり映像を保存しない。
