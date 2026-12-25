# うなずき検出コアとオフライン再計算

状態：利用者によるPhase 2の横向き後の役割・角度復帰確認を経て、Phase 3のカメラ確認画面へ接続済み。[画面での操作方法](nonverbal-nod-prototype.md) を参照。既存対話画面・DBには未接続で、うなずきの実機精度は未評価。

## 入力と出力

`lib/nonverbal/nod-detector.ts` はブラウザ・Worker・ネットワーク・Prismaに依存しない。単一run・単一roleに属する、セッション開始からの相対時刻とPitch/Yaw/Rollの系列を受け取る。`NodDetector.push()` による逐次処理と、`detectNods()` による一括再計算で同じ結果を返す。runやroleをまたいで状態を共有しない。

`nod-replay.ts` は保存JSONの `t_ms` とメモリ上の `tMs` を読み替える。重複・逆順の時刻、不正な角度、run/roleの不一致は拒否し、自動でソート・補間・人物推定はしない。

```json
{
  "run_id": "synthetic-run",
  "role": "elder",
  "samples": [
    {"t_ms": 0, "pitch": 0, "yaw": 0, "roll": 0, "valid": true},
    {"t_ms": 100, "pitch": null, "yaw": null, "roll": null, "valid": false, "reason": "face_missing"}
  ]
}
```

これは形式例であり、実際のDB取得結果ではない。発話ID・提示イベントとの関連付け、DB保存はPhase 4で追加する。

出力イベントにはrun・role、開始/終了/継続時間、角度変化、各周期のピーク・サンプル数・最大サンプル間隔、アルゴリズムのバージョン、使用パラメータを含む。`quality.status=observed` は有効な姿勢系列で動作を観測したという意味であり、検出の正しさの確率や心理状態を表さない。

## 検出方法と欠測

時刻差に基づくEMAでPitchを平滑化し、安定した姿勢の時間窓から基準角度を作る。基準より下向きに動き、十分な振幅と時間を経て元の方向へ戻ったときに一周期を確定する。動作候補中は基準角度を固定する。長すぎる俯き、戻りのない動き、小さな揺れは確定させない。

無効サンプル、過大なYaw/Roll、設定以上の取得間隔では、フィルター・基準・動作候補をリセットする。欠測をまたいだ角度差分や一周期を作らない。確定済みの動きは保持するが、欠測を挟んで同じまとまりに統合しない。再検出禁止時間は欠測で短縮しない。

基準姿勢の校正中は `assessments.usable=false`、理由 `calibrating` を返す。欠測や横向きも理由を返す。後続の集計では、これらを有効な検出時間へ安易に含めない。

`finish()` は確定済みの保留イベントを返し、未完了の動きを推測して完成させない。二度目のfinishは空配列。finish後に同じ検出器へ入力はできない。

## 設定（すべて暫定）

| パラメータ | 初期値 | 意味 |
| --- | --- | --- |
| smoothingMs | 150ms | 時間平滑化 |
| minAmplitudeDeg | 6° | 基準からの最小下向き変位 |
| onsetDeg | 1.5° | 動作候補の開始幅 |
| minDurationMs / maxDurationMs | 160 / 1500ms | 一周期の動作時間 |
| returnToleranceDeg | 2° | 基準姿勢へ戻ったとする幅 |
| mergeWindowMs | 300ms | 隣接した周期を同じまとまりにする時間 |
| refractoryMs | 200ms | 再検出禁止時間 |
| maxSampleGapMs | 250ms | 連続した姿勢系列と扱う最大間隔 |
| baselineWindowMs / baselineStableDeg | 600ms / 1.5° | 基準姿勢の校正窓と安定幅 |
| baselineAdaptMs | 3000ms | 静止時の緩やかな姿勢変化への追従 |
| maxYawDeg / maxRollDeg | 45° / 30° | 検出対象とする観測角度の範囲 |
| pitchDownSign | 1 | 下向きの符号。実機照合後に1または-1を選ぶ |

これらは合成データ用の工学的な出発点であり、文献・実測で妥当性を確立した値ではない。実機での上下符号、模擬対話、ペア単位で分離した評価データによる調整が必要。

連続動作を統合した場合、`countUnit=bout`、`cycleCount` に内訳を残す。個別周期を数える場合は `mergeWindowMs=0` とし、`countUnit=cycle` を返す。主要なうなずき率をどちらの単位で計算したかを、パラメータとともに明示・固定する。まとまり数と周期数を混同しない。

## 再計算する

合成系列は `tests/fixtures/nonverbal/nod-v1.json`。実映像・写真・参加者データは含まない。

```sh
npm run test:nonverbal-nods
npm run --silent nonverbal:replay -- \
  --input tests/fixtures/nonverbal/nod-v1.json \
  --case single-down-return \
  --run-id synthetic-demo --role elder
```

この例は、時刻1100〜1600ms、継続500ms、変位10°のイベント一件を出力する。開始時刻は取得時刻由来の系列上の時刻であり、推論・保存完了時刻ではない。

保存済みのJSONへは `--case` を付けずに実行する。別のパラメータJSONを `--parameters parameters.json` で渡せる。コマンドは入力ファイルを変更せず、結果を標準出力へ書く。ファイルに残す場合は、例えば末尾に `> nod-result.json` を付ける。npmの説明行を混ぜないため `--silent` を指定する。

逐次APIの例：

```ts
const detector = new NodDetector({ runId, role }, parameters);
const events = samples.flatMap(sample => detector.push(sample));
events.push(...detector.finish());
```

## 検証の範囲と限界

単発/連続のうなずき、上向き、小さな揺れ、持続した俯き、ゆっくりした俯き、過大な横向き・傾き、欠測、時刻飛びなど12種類の合成系列を検証した。さらに符号反転、時間境界、再検出禁止時間、まとまりの単位、run分離、JSONの入力検証、逐次/一括処理の一致、CLI実行をテストしている。

頭部のPitchだけで「すばやくメモを見て戻る」「前傾して戻る」とうなずきを完全に区別することはできない。同じ姿勢系列を持つ動作には同じ結果を返す。実機のPrecision/Recall/F1、開始時刻誤差、観測カバレッジは未測定であり、合成テスト成功を精度評価の代わりにしない。

このコアは同意・理解・心理的負担を判定せず、LLMや議事録へ非言語情報を渡さない。

人手注釈との一対一照合は [イベント評価の説明](nonverbal-nod-evaluation.md) を参照。
