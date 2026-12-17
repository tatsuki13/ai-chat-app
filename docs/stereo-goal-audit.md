# 外部ステレオマイク：ゴール要件の照合

2026-12-17。原本は着手時に指定された `goal-objective.md`。実装の存在、合成音声での検証、実機での検証を区別する。以下の表は原本の要件と証拠を照合する。最新の使用者指示によりマイクの追加実機評価・スマホ比較は取りやめであり、元の表に残る未測定項目を以後の進行条件にはしない。その後、使用者が測定全体の終了とGPT不要を明示したため、GPT測定も今回の完了条件から除外する。未実施を合格に変えず、実装と既に得た検証記録をもって使用者が変更した範囲の完了を判定する。

## 方針・構成・制約（原本1〜5・8〜10章）

| 要件 | 現在の証拠 | 判定・残り |
| --- | --- | --- |
| PC1台で本人・介護者を独立取得し、3方式から選択 | `app/session/page.tsx` のsmartphone/pc/stereo選択、`capture.ts`、使用者の片側・同時発話の確認 | 実装・実機の基本動作を確認 |
| 独立ブランチ、main確認、mainへ直接変更しない | 現在 `feature/stereo-mic`。着手時のmain/origin/mainは `b11fccc` と設計記録に記載 | 作業ブランチを確認。マージ・PR作成は要件でなく未実施 |
| 新しい取得処理。過去のサービス・MediaRecorderを基盤にしない | `capture.ts` → `stereo-pcm-processor.js` のAudioWorklet直接PCM経路 | ソース確認済み |
| getUserMediaで厳密な2ch、暗黙のモノラル化・複製をしない | `channelCount.exact:2`、track設定検証、Worklet実配列2ch検証、`discrete`。`test-stereo-mic.mjs` | 実装・合成試験済み。異なる機器全般の実機対応を保証しない |
| 左右独立、共通クロック、16kHzモノラルPCM16、話者付き保存 | Worklet `currentFrame`、`segmentation.ts`、`channel-mapping.ts`、`encodePcmWav`、`saveStereoUtterance` | ソース・単体・実Whisper/HTTP/DB結合試験済み |
| 声紋識別・Whisper話者推定を使わない | 話者は明示的L/R対応から取得。左右の単純音量比較による除外なし | ソース確認済み |
| 完全ローカル音声認識、外部認識・自動フォールバック禁止 | `/api/transcribe-utterance` → `local-whisper.ts`。loopback HTTP限定、redirect禁止。ローカルWASMモデル | ソースとAPI試験済み。GPTへは別途許可された架空の文字列のみを測定送信 |
| 既存機能の選択的再利用 | Whisper接続、WAV検証、音声候補/認識フィルター、発話保存・ログ、読み上げ抑制、質問/議事録前のdrainを再利用 | 設計記録に理由あり。既存segmenter/queueは評価後、新規実装を選択 |
| スマホ・PC・質問・議事録を維持、スキーマ維持 | マイク選択・ルーティング・テーマ・読み上げ・PC/スマホ認識の既存回帰試験。変更対象にDBスキーマなし | ソフトウェア検証済み。GPT成功実行・実機スマホ比較は未完了 |
| 汎用的なステレオ機器対応 | deviceId選択、機器名依存の分岐なし、2chを能力で検証 | 設計・ソース確認。DJI以外を含む複数機種の実機比較は未実施 |
| ブラウザ失敗時の代替方式 | 現在のブラウザで2ch取得・単独/同時認識が確認できている | sounddevice/PortAudioへの移行条件は発生していない |
| 段階的な実機確認・承認 | Phase 2の明示承認、以後の継続指示、分離・単独/同時文字起こしの使用者報告 | 履歴を評価記録に保存。定量評価の不足は後段で維持 |
| 検証用音声を無断保存しない | 手動検証WAVはBlobのみ、任意ダウンロード。自動試験の専用DBには既知の合成文の認識文字列のみ | 音声ファイルのDB/外部保存なし。実利用の認識文字列は既存の対話保存機能へ接続 |

## Phase 0〜5（原本6章）

| 段階 | 証拠 | 判定・残り |
| --- | --- | --- |
| 0：既存main・Whisper起動・既存入力/保存調査 | 設計記録の調査項目、`npm run mic:setup` / `mic:local`、既存APIの再利用理由 | 調査済み |
| 0：受信機設定・OS2ch・TX1/TX2/両方の独立性 | 使用者が個別録音と同時の分離を報告。対話ページでWireless Mic Rx・2ch/48kHz接続確認 | 機能上の独立性を支持。OS/Audacityの記録、受信機モード・USB経路・バージョンは未収集。macOS/Chrome優先環境の検証を完了とはしない |
| 1：一覧・選択・許可・2ch/レート・波形・RMS/peak・個別/ステレオWAV・切断/エラー | `/stereo-mic-test`、`diagnostics.ts`、`test-stereo-mic.mjs`、ブラウザ表示記録 | 実装・ソフトウェア試験済み。使用者による分離録音確認あり |
| 1：補正3種無効要求、2ch以外を開始しない | `capture.ts` の制約とtrack/Workletの二段階検証、モノラル等の拒否テスト | 確認済み。後段の補正は左右分離後の独立処理 |
| 2：割り当て/交換、左右検出、開始終了時刻、前保持、無音終了、長時間分割、WAV | `channel-mapping.ts`、`segmentation.ts`、`test-stereo-segmentation.mjs` 17件 | 合成試験済み。Space不要、連続分割のPCM欠損なし。必要な追加候補がある小声のみ前保持750ms、普通250ms |
| 2：既存segmenter/WAV評価、閾値を実機調整可能 | 既存segmenterとの差分評価テスト、再利用WAVの44.1/48kHz検証、左右別UI | 確認済み |
| 3：health、共通キュー1個、ID/話者/開始順、空/失敗、待ち/時間、上限/再試行 | `transcription.ts`、`utterance-diagnostics.tsx`、`test-stereo-transcription.mjs` 11件、UI試験15件 | 実装・ソフトウェア試験済み。モデル1個へ逐次要求、取得は継続 |
| 3：本人/介護者が検証画面に自動表示 | 検証UI・実サービス疎通、使用者による左右文字起こしの報告 | 基本動作確認済み |
| 4：片側・交互・同時・小声・相づち・長文・無音・環境音・AI読み上げ | 使用者の単独/同時の確認、合成9条件・長文・小声・連続試験、読み上げゲートの単体試験 | 条件ごとの実機件数・CER・誤割当・重複・欠損の定量記録が不足。全項目の実機合格は未証明 |
| 4：装着/ゲイン調整優先、小声/同時を単純比較で除外しない | 左右独立の検出/増幅UI、実機で−28/−27 dBFS、+18/+18 dB設定。比較による片側削除なし | 実装・操作確認済み。微小回り込みの既存誤認識は合成条件にも残る |
| 5：3方式、入力選択・状態・両者レベル・割当・Whisper確認 | `page.tsx` / `stereo-microphone-panel.tsx`、ブラウザ記録 | 実装・画面確認済み。未接続での再接続、プレビュー、開閉設定、…表示も対応 |
| 5：対話開始で自動文字起こし、音声ゲート、再開 | `session-input.ts` と既存AI読み上げ処理、`test-session-stereo.mjs` | 通常/準備中/800ms残響待ちのソフトウェア試験済み。実機の読み上げ混入件数は未測定 |
| 5：質問・テーマ・終了前に認識/保存を完了 | `withPersistedConversation`、`pause()` によるDSP→検出→認識→保存の確定、失敗時の遷移中止 | ソース・19件の対話入力試験。GPT成功結果への反映は認証エラーで未確認 |
| 5：切断警告、旧セッション混入防止、スマホ二重入力防止 | 切断/中断時エラー、世代/セッション照合、スマホ保存先解除、冪等な発話ID | 単体・結合試験済み。切断後の実機再接続記録あり。復旧時間の定量測定は未実施 |
| 5：スマホなしでACPの全機能を利用 | ステレオで対話開始・文字起こし・保存を確認。質問/議事録の呼び出し経路も維持 | GPT成功応答が未確認のため「全機能を実証済み」とはできない |

## Phase 6：30分模擬ACP対話とスマホ方式との比較

| 評価項目 | 現在の証拠 | 完了に必要な追加証拠 |
| --- | --- | --- |
| 同じ台本・モデル・環境で30分比較 | ローカルsmall・固定台本のステレオ自動30分を修正前に完了。冒頭修正初回構成も337/337件保存で完了。最終の追加保護後は64秒12/12件で確認 | 実機で30分模擬対話、スマホ方式の同条件記録 |
| 接続準備時間 | 操作手順・接続/再接続動作あり | 両方式の開始可能までの実測秒数 |
| 話者識別精度 | L/R明示対応、合成入力で期待話者へ保存、実機の分離報告 | 台本の真の話者と保存話者の照合件数 |
| CER | 雑音付き前後比較、長文、冒頭修正初回構成の30分周期入力（CER0%）と最終保護後64秒（小声R6.7%） | 同条件の実機音声で正解文/認識文を照合 |
| 重複認識率 | 修正前・修正後30分とも予定外出力0。微小回り込み条件では前後とも誤出力あり | 実際の回り込みによる余分な認識の件数/全発話数 |
| 発話欠損率 | 修正前・冒頭修正初回構成とも合成337/337、最終保護後64秒12/12。長文区間間のPCM欠損0 | 実機で話した発話の総数・欠損数、冒頭/語尾の欠け |
| 遅延 | キュー/認識/保存の計測、`[stereo timing]`、JSONの中央値/p95 | 両方式の実機での発話終了→表示時間 |
| キュー滞留 | 自動連続試験の最大2、上限8・停止/再試行試験 | 実機模擬対話での最大件数と停止回数 |
| CPU・メモリ | 修正後30分の平均CPU（1コア100%）：評価28.1%、Whisper151.1%、Next2.3%。Linuxプロセス計測・集計 | ブラウザ/機器を含む実機とスマホ比較。Node代替取得の値をブラウザ値としない |
| 音声取得安定性 | 2ch/gap/切断/停止テスト、実機の切断復旧確認 | 実機30分での欠損・切断回数、復旧時間 |
| AI読み上げ混入 | drainと読み上げゲート、残響待ちの単体試験 | 実機スピーカー出力時の余分な文字起こし件数 |
| 質問・議事録への影響 | 確定待ち・テーマ整合の試験。架空会話の各3回測定は401 invalid_api_key | 有効なAPIキーで成功応答、最後の発話反映・話者・事実・反復を人が確認 |
| 開発文書に記録 | 設計・評価・手順・台本・JSONを作成 | 上記実機測定とGPT結果の追記 |

使用者が最終版で両マイクの小声冒頭取得を確認し、スマホ2台を用意できると回答した。同条件の実機比較準備へ進行。APIキーの値を評価記録へ保存しない。キー設定の変更や実機での発話は、エージェントが結果を推測して代替できない。

## 成果物・実行コマンド（原本7章）

原本の新規候補 `app/stereo-mic-test/page.tsx`、`public/worklets/stereo-pcm-processor.js`、`capture.ts`、`channel-mapping.ts`、`diagnostics.ts`、`segmentation.ts`、`transcription.ts`（すべて `lib/client/stereo-mic/`）、`scripts/test-stereo-mic.mjs`、`docs/stereo-mic-design.md`、`docs/stereo-mic-evaluation.md` は存在する。本番統合は `app/session/page.tsx` と新しい調整パネルを使い、`session-ui.tsx` の変更は不要だった。マイク選択資料とpackage scriptsも更新済み。

起動：`npm run dev`、Whisper `npm run mic:local`（準備は `npm run mic:setup`）。現在のローカルNext/Whisper/PostgreSQL/VOICEVOXは起動済み。音声合成は自動評価用であり認識APIではない。

直近の小声修正の検証：`npm run test:stereo-enhancement`（12）、`test:stereo-segmentation`（17）、`test:session-stereo`（19）、`test:stereo-utterance-ui`（15）、`test:stereo-transcription`（11）、`npm run lint`、`git diff --check`。合計74件通過。既存回帰の実施履歴は評価記録のPhase 5を参照。各件数は実施時点のものとして扱う。

冒頭修正初回構成（最終の開始前保持の追加条件を入れる前）の30分 [集計](stereo-quiet-onset-30min-summary.json)・[詳細](stereo-quiet-onset-30min.json) を保存済み。最終構成は [64秒の集計](stereo-quiet-onset-final-continuous-summary.json) で確認。最初/最後5分のキュー中央値2.160/2.140秒、最大待ち2件で、今回の試験中の滞留増加は見られなかった。

任意のローカル実推論評価：`npm run evaluate:stereo-onset`、`node scripts/evaluate-stereo-long-quiet.mjs`、`node scripts/verify-session-stereo-local.mjs`、`node scripts/evaluate-stereo-endurance.mjs --seconds=1800 --output=<path>`、`node scripts/summarize-stereo-endurance.mjs <result> <summary>`。GPTは `node scripts/evaluate-gpt-latency.mjs`。詳細な手順と計測限界は [Phase 6手順](stereo-phase6-protocol.md)、音読用の固定文は [台本](stereo-phase6-read-aloud.md)。

最終候補は標準−48 dBFSと高閾値−28 dBFSの各9条件で、小声のCER非悪化、普通のPCM一致、通常/同時のCER非悪化、新たな誤出力なしを確認した。[標準設定](stereo-quiet-onset-final-evaluation.json)・[高閾値](stereo-quiet-onset-final-high-threshold.json)。小声の代表文の冒頭欠落は改善したが、別の声や声量差同時の冒頭語の誤認識は残る。

現在の判定：使用者が変更した範囲で完了。マイク実装・対話ページ統合・小声冒頭の改善と既実施の検証を記録済み。追加マイク評価・スマホ比較・GPT測定は明示指示で対象外。対象外項目は未評価のままとし、測定の成功や性能保証へ読み替えない。

## 後続の使用者指示

2026-12-17、使用者がマイクを使わず評価は不要と指示したため、未実施のマイク実機評価・スマホ比較は取りやめる。上記の未測定項目は履歴であり、以後の進行条件として使用者へ要求しない。未実施を合格へ変更せず、比較用セッションも未測定のまま記録する。この指示のみでGPT評価の成功を確認したとは扱わない。

最終指示：2026-12-17「測定をやめようGPTも使わなくていい」。GPT評価の継続確認も取り消し、APIキー設定の更新・スマホ接続・追加測定を進行条件として求めない。成果物12点の存在、最終の標準/高閾値9条件の既存JSON、補正コアのSHA-256一致、自動試験の保存件数の既存記録、`git diff --check` を再確認した。コード・結果記録の変更は評価中止の文書化のみで、新しいマイク測定・GPT呼び出しは実施していない。
