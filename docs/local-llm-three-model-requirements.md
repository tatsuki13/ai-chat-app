# ACP ローカルLLM 3モデルの導入・実機検証要件

## 目的と作業環境

`feature/multi-llm-comparison` で、Gemma 4 26B-A4B IT、Qwen3.5 9B、GPT-OSS-Swallow 20B RLの3モデルを導入する。RTX 5090 Laptop GPU（24 GB）上のOllamaを使い、既存のACP画面からモデルごとに質問生成、スロット分類、議事録生成を操作できるようにする。日本語の質問の柔らかさ・簡潔さ、会話への適合、待ち時間、議事録とSQLに保存されたJSONを比較する。

着手時にブランチと作業ツリーの差分を確認し、現行のLlama 3.1 Swallow用プロンプトなど、作業中の変更を引き継ぐ。既存の起動方法とローカル評価用PostgreSQLを再利用する。取得・検証には合成会話と評価用セッションを使う。[既存の評価手順](local-llm-evaluation.md) · [評価用PostgreSQL](local-postgres.md)

## 対象モデルと初期設定

| モデル | 起動・評価プロファイル名 | 取得元と設定 |
| --- | --- | --- |
| Gemma 4 26B-A4B IT | `gemma26` | `ollama pull gemma4:26b-a4b-it-q4_K_M`。Q4_K_M、思考オフから開始。[Ollamaモデル](https://ollama.com/library/gemma4:26b-a4b-it-q4_K_M) |
| Qwen3.5 9B | `qwen9` | `qwen3.5:9b-q4_K_M`。導入済みモデルを再利用し、不足時は同じタグを取得する。思考オフから開始。[Ollamaモデル](https://ollama.com/library/qwen3.5:9b-q4_K_M) |
| GPT-OSS-Swallow 20B RL v0.1 | `gpt-oss-swallow` | 開発元のモデルに由来するOllama対応GGUFを使う。取得候補は `hf.co/sashisuseso/GPT-OSS-Swallow-20B-RL-v0.1-GGUF:Q4_K_M`。チャットテンプレートと実際に受理される思考設定を確認し、推奨の `medium` で始める。設定上限は32,768トークンとする。[開発元のモデルカード](https://huggingface.co/tokyotech-llm/GPT-OSS-Swallow-20B-RL-v0.1) · [コミュニティ配布のGGUF](https://huggingface.co/sashisuseso/GPT-OSS-Swallow-20B-RL-v0.1-GGUF) · [Ollamaの思考設定](https://docs.ollama.com/capabilities/thinking) |

- ダウンロード前にディスク空き容量、Ollamaのバージョンと稼働環境を確認する。取得後に `ollama list`、`ollama show`、短い日本語のJSON生成を使い、タグ・ダイジェスト・量子化・設定した思考レベルで動くことを確認する。GPT-OSS-Swallowの取得候補に互換性の問題があれば、同一のRLモデルから作られた別のOllama用GGUFを確認し、採用した取得元と形式を記録する。
- 対話・議事録ともモデルごとに実効コンテキスト8,192から始める。変更した場合は理由と実効値を記録する。長めの議事録で入力が収まらない場合は、入力・出力・思考のトークン数と打ち切り箇所を確認し、GPUの空きに合わせて再試行する。
- 常駐は1モデルずつとする。推論中に `ollama ps` と `nvidia-smi` でGPU配置・VRAM使用量を確認する。CPUオフロードが発生した場合は割合と設定を記録し、まずコンテキストや常駐状態を調整する。GPU動作を確認できない条件は計測結果に明記する。

## ACPへの接続

- `scripts/local-llm-profiles.mjs` と既存ランチャーを拡張し、`npm run dev:gemma26`、`npm run dev:qwen9`、`npm run dev:gpt-oss-swallow` で起動できるようにする。既存の `npm run compare:llm` でも3つのプロファイルを選べるようにする。1プロファイル内では質問・分類用と議事録用に同じモデルを指定し、`dev:llm` の用途別上書きも従来どおり使えるようにする。
- 起動時に既存のモデル検証とダイジェスト固定を適用する。複数プロファイルを一つの比較コマンドで評価したとき、直前のモデルや思考設定が次へ引き継がれないことを確認する。モデルを切り替えるときはACPを再起動して新規セッションを作る。
- ACPの既存の対話方針、スロットと根拠の検証、JSON Schema、再生成、議事録保存を共用する。現行のLlama 3.1 Swallow専用プロンプトと整形処理は維持する。GPT-OSS-Swallowは名前の部分一致でこれらが適用され得るため、初回比較は共通の質問プロンプトで実行する。現行モデルと新モデルの振り分けをテストで確認し、個別調整を加えた場合は結果に使用したプロンプトを記録する。
- モデルの取得後は既存のローカル専用設定を使い、推論・文字起こし・DB保存をローカルで完結させる。音声確認は既存のWhisper経路を使う。

## 比較と実機操作

1. 既存の合成ケースを3モデルに同じ順序で渡し、質問、分類、議事録を比較する。現行のLlama 3.1 Swallow 8Bも基準として同条件で計測する。初回ロードを含む試行と常駐時を分け、画面またはCLIでの処理全体、Ollamaのロード・入力処理・生成、再生成、タイムアウトを記録する。
2. 質問は、短く柔らかい一問か、直前の本人発言と対象スロットにつながるか、既出の質問や保留した話題を繰り返さないかを人が確認する。分類は、本人と家族・介護者の発言、対象スロット、根拠となる発話の対応を確認する。モデルごとに質問の原文と採用・却下理由を残す。
3. ユーザーにローカルの `/session` 画面を見せながら、各モデルの新規セッションでテーマ1〜6を進める。台本を読み上げず、その場で合成の会話を入力して、質問の表示、テーマ遷移、議事録の生成結果まで操作する。入力経路を記録し、マイクを使った場合は文字起こし確定までの待ち時間と質問生成の待ち時間を分ける。
4. 議事録は本文を示し、本人の希望・条件・保留事項と話者の区別が原発話に沿うかを確認する。対象セッションの `utterances` で話者と入力元を確認し、画面の結果と `final_minutes` のMarkdown・JSONを照合する。JSONの `acp_minutes_llm_meta` にある生成ステータスとフォールバック使用状況を記録し、フォールバックは対象モデルの議事録生成成功件数から除いて集計する。
5. 長めの合成セッションでも議事録を試し、入力トークン数、実効コンテキスト、出力上限、タイムアウト、JSON検証結果を確認する。短いケースとの違いを根拠付きで報告する。

### PostgreSQLで提示する照会

評価DBへの接続を確認してから、画面で操作したセッションのIDを使って実行する。DBの資格情報やアクセストークンは報告に含めない。

```sql
-- psqlの実行時に -v session_id=対象セッションID を指定する。
BEGIN READ ONLY;

SELECT source, speaker, count(*) AS utterance_count
FROM utterances
WHERE session_id = :'session_id'
GROUP BY source, speaker
ORDER BY source, speaker;

SELECT created_at, action_type, current_topic_id, target_sub_slot_id,
       model, generated_text, result, metadata
FROM ai_action_events
WHERE session_id = :'session_id'
ORDER BY created_at, id;

SELECT id, session_id, created_at, markdown,
       jsonb_pretty(json::jsonb) AS saved_json
FROM final_minutes
WHERE session_id = :'session_id'
ORDER BY created_at, id;

COMMIT;
```

## 完了条件と提出物

- 3モデルそれぞれについて、正確なモデルタグとダイジェスト、起動方法、GPUでの稼働結果を提示できる。質問・分類・議事録が既存の経路を通ることを検証し、通らないケースは処理段階と原因を示す。
- 画面で作成したセッションごとに、質問例、議事録本文、照会SQL、保存されたJSONを示す。CLIの比較結果JSONと、設定・速度・日本語の所見・失敗条件をまとめた比較表を渡す。
- `npm run test:local-llm-launch` と `npm run test:llm-provider` を実行し、プロファイル選択、思考設定の分離、現行Swallowのプロンプト経路を確認する。取得と起動の手順は [既存のローカルLLM評価手順](local-llm-evaluation.md) に追記する。
- 実機確認が終わったら、評価のために起動したACPと関連サービスを停止する。Ollamaの取得済みモデルは次回の起動に使えるように残す。
