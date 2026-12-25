# 非言語Workerのブラウザ通信観測

2026-12-25 JST。Chrome 159.0.8154.58、Playwright 1.62.1、ローカル確認サーバー3012番で実測。**全体の「外部通信なし」は未達・未確認**。アプリの接続先がローカルでも、ブラウザ自身の通信まで止まるとは判定しない。

## 観測結果

[本文・ヘッダー等を含まない結果JSON](nonverbal-browser-network-20261225.json)。すべて別の一時プロファイルを使い、実カメラとマイク、通常セッション、DB保存は開始していない。カメラ条件ではChromeの合成映像を実際のFace Landmarker Workerへ送り、100件の推論応答と停止を確認した。役割確認は行わず、顔認識精度や対話の評価には使わない。

| 条件 | アプリ／Workerの外部リクエスト | 外部TCP接続先記録 | 外部UDP接続先記録 | UDP送信イベント | 推論／停止 |
| --- | --- | --- | --- | --- | --- |
| 空白Chromeのみ20秒 | アプリ未表示 | あり | あり | 未計測 | 対象外 |
| 制限なし・合成カメラ | 観測なし | あり | あり | 未計測 | 100件／正常 |
| HTTP拒否プロキシ・合成カメラ | 観測なし | 観測なし | あり | 未計測 | 100件／正常 |
| 上記＋QUIC／名前解決制限 | 観測なし | 観測なし | あり | 0件（受信も0件） | 100件／正常 |

空白条件だけでも `clients2.google.com`、`accounts.google.com`、`www.gstatic.com`、`www.google.com` がNetLogに現れた。アプリ画面を開いた条件では、Chromeプロセス側に `content-autofill.googleapis.com` も現れた。アプリのリクエスト観測にはこれらがなく、外部リクエストの本文を保存・解析していないため、送信内容やデータ非流出までは断定しない。

最終条件のTCP接続先は `127.0.0.1:3012` と、この検査が所有する一時ローカル拒否プロキシだけ。プロキシはHTTP／CONNECTを19回拒否し、転送しない。外部UDPアドレスのCONNECT記録は5件残ったが、当該ソケットの送受信イベントは0件。接続先の記録とペイロード送信を区別し、UDP記録だけからデータ送信やその目的を推測しない。外部URLへの要求試行は残っているので、`noExternalHttpOriginsObserved` はfalseのままにした。

カメラ条件ではモデル・manifest・4つのWASM関連資産・Workerがローカルから読み込まれた。音声要求はfalse、停止後に映像トラックended、video切離し、Worker終了を確認。これは合成映像・役割未設定の部品試験であり、二人の対話や保存・発話・LLM全体を含む通信検査ではない。OSの全パケットや別プロセスの接続も対象外。通常利用の研究者端末を変更していない。

最初の3条件はCLI v0.1の接続先観測、最終条件はv0.3でUDPイベント数も記録した。最初の3条件の送信数を、最終条件から推測して埋めない。実機の全体受入試験では、Whisper／Ollama／DBを含む通常対話とOS側の接続・パケット記録を合わせて再確認する。

## 再実行

既に導入済みのChromeとPlaywrightを使う。ランタイム依存関係の追加・ブラウザのダウンロードは行わない。`PW_MODULE` は導入済みPlaywrightの `index.mjs` の絶対パス、研究者キーは確認サーバーと同じ値を環境変数で渡す。結果ファイルは上書きしない。

```sh
export PW_MODULE=/absolute/path/to/playwright/index.mjs
export NONVERBAL_RESEARCHER_KEY='確認サーバー起動時と同じキー'
npm run nonverbal:browser-network -- --mode baseline --out /tmp/nv-baseline.json --playwright-module "$PW_MODULE"
npm run nonverbal:browser-network -- --mode camera --out /tmp/nv-camera.json --playwright-module "$PW_MODULE"
npm run nonverbal:browser-network -- --mode camera-proxy --out /tmp/nv-proxy.json --playwright-module "$PW_MODULE"
npm run nonverbal:browser-network -- --mode camera-restricted --out /tmp/nv-restricted.json --playwright-module "$PW_MODULE"
npm run test:nonverbal-browser-network
```

`--app-origin` にはループバックHTTPだけを受け付ける。Chromeが `/usr/bin/google-chrome` にない場合は `--chrome /absolute/path/to/chrome` を渡す。カメラ条件は常にfake-device指定で、実際の参加者のカメラを使う機能はない。CLIの終了コード0は観測処理が終了したことを表し、外部通信なしの合格ではない。JSONの各チェックと制限事項を読む。

生NetLogにはCookie等が含まれ得るため、一時的な非公開ディレクトリでのみ処理し、Chrome終了後にプロファイルと一緒に削除する。出力にはクエリ、外部URLのパス、ヘッダー、本文、Cookie、キー、画像、顔データ、発話を含めない。UDPの送信先が関連付けできない場合はunknownとして保持し、ローカル送信と見なさない。要約の情報削減・接続先判定・HTTPとCONNECTの実際の拒否・UDP接続と送信の区別を5件のテストで確認済み。

制限条件で使った `--disable-quic` とホスト対応規則の仕様は、[Chromiumのネットワークスイッチ](https://chromium.googlesource.com/chromium/src/+/HEAD/components/network_session_configurator/common/network_switch_list.h)、[ホスト対応規則の実装](https://chromium.googlesource.com/chromium/src/+/HEAD/net/base/host_mapping_rules.cc)、[プロキシの仕様](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md) を参照。これらのブラウザ設定をOS全体のファイアウォールと同一視しない。
