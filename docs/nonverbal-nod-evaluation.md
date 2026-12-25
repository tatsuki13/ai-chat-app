# うなずきイベントの一対一評価

`lib/nonverbal/nod-evaluation.ts` と `nonverbal:evaluate` は、検出JSONと人手注釈JSONを照合する独立した処理。カメラや外部API、DBには接続しない。実データによる精度評価は未実施。

## 注釈と照合の単位

注釈は次の形式とし、run・roleを検出データと一致させる。開始時刻は共通のセッション相対ms。注釈と検出が周期単位（cycle）か連続動作のまとまり（bout）かを揃え、`--unit` で明示する。別単位のイベントを混ぜると拒否する。

```json
{
  "countUnit": "bout",
  "events": [
    {"id": "reference-1", "runId": "synthetic-demo", "role": "elder", "tStartMs": 1100, "tEndMs": 1600, "countUnit": "bout"}
  ]
}
```

検出は開始時刻が注釈の±300ms以内（暫定）であれば対応候補とする。許容時間は変更可能。一つの検出を複数の注釈に使わず、一つの注釈も重複して数えない。runや役割をまたいで照合しない。

対応数を最大にし、同じ対応数の中では開始時刻の絶対誤差の合計を最小にする。最も近いイベントから順に割り当てる単純な方法では、対応数を減らすことがあるため、この方針を固定して結果に記録する。

## 出力

対応あり＝TP、検出のみ＝FP、注釈のみ＝FNとしてPrecision、Recall、F1を計算する。開始時刻の符号付き平均誤差、絶対平均誤差、絶対誤差p50/p95、対応IDと未対応IDを返す。全体値はrun別の率の平均ではなく、TP/FP/FNの合計から計算する。

分母が0のPrecision/Recall、検出・注釈がともにない場合のF1、対応がない場合の時刻誤差はnull。空のデータを完全な検出精度として扱わない。

観測カバレッジと役割取り違え数は、イベント時刻だけでは分からないのでnullとして返す。カバレッジは観測可能区間、取り違え数は別の人手注釈が必要。対応しなかったイベントをそのまま役割の取り違えとはみなさない。

## 合成例を再実行する

```sh
npm run --silent nonverbal:replay -- \
  --input tests/fixtures/nonverbal/nod-v1.json \
  --case single-down-return --run-id synthetic-demo --role elder \
  > /tmp/nonverbal-synthetic-detected.json

npm run --silent nonverbal:evaluate -- \
  --detected /tmp/nonverbal-synthetic-detected.json \
  --reference tests/fixtures/nonverbal/reference-single-bout.json \
  --unit bout --tolerance-ms 300

npm run test:nonverbal-nod-evaluation
```

例の注釈は合成系列の設計値であり、人手による実映像の評価結果ではない。再現例は `docs/nonverbal-nod-synthetic-evaluation.json` に保存する。この例の一致を実機のF1 0.75以上達成の根拠にしない。

入力JSONと検出アルゴリズム・パラメータのスナップショットも一緒に保存する。注釈の作成方法、評価者、修正履歴は別途記録する。

## 実機評価に必要なこと

同意済みの模擬対話を用い、調整用と評価用はペア単位で分離する。本ツールはデータ割付の妥当性や同意を自動検証しない。可能なら二名が独立して注釈し、照合単位・許容時間・評価対象区間を事前に固定する。

参照映像の保存は通常のカメラ機能とは別に、同意・保存期限・削除方法を定めて行う。この実装に映像の録画・送信機能は追加していない。
