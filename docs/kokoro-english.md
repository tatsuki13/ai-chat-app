# ローカルKokoroによる英語読み上げ

日本語は既存のVOICEVOX、英語は同じPC上のKokoroを使用します。端末の標準英語音声は不要です。ブラウザは両言語ともWAVを再生し、`playing` で確定した質問を表示します。質問生成、テーマ進行、カメラ・録音のライフサイクルは変更しません。

## 導入と起動

この環境には導入済みです。他のPCではPython 3.10〜3.13と、公式のespeak-ngライブラリが必要です（Ubuntuでは `sudo apt install espeak-ng`）。管理されたPython環境を壊さないよう、依存パッケージは `.local-kokoro/venv` のみに配置します。初回のオンライン準備を明示的に実行してください。

```sh
npm run speech:english:setup
```

公式のPyTorch CPUパッケージ、Kokoro/Misaki、spaCyの英語モデル、Hugging Faceの公式モデル・音声データを取得します。主要依存版は `scripts/kokoro/requirements.txt` とセットアップスクリプトで固定し、モデルは `hexgrad/Kokoro-82M` のリビジョン `f3ff3571791e39611d31c381e3a41a3af07b4987` を指定しています。解決済み依存一覧と導入情報を `.local-kokoro/installed-requirements.txt`、`installation.json` に記録します。venvとモデルだけで約1.7 GBに加え、ダウンロードキャッシュを使用します。Windowsで `python3` がない場合は、`py -3 scripts/kokoro/setup.py` を使ってください。今回の実動作確認はLinuxです。

まとめて起動する場合は、準備後の `npm run dev:all` / `npm run start:all` がKokoroも起動します。既存の正常なサービスは再利用し、終了時も停止しません。自分で起動したサービスだけ終了時に停止します。Kokoroが未準備・起動失敗・異常終了の場合も、アプリは文字表示で続行します。通常の起動や読み上げ要求ではパッケージ・モデルをダウンロードしません。

アプリを `npm run dev` などで単独起動している場合は、別のターミナルで起動します。

```sh
npm run speech:english
```

`127.0.0.1:8179` の `/health` がreadyになるまで待ちます。モデル読み込みと短いウォームアップが完了してからreadyにします。サービスはCPUの2スレッド、米国英語 `af_heart`、速度1.0、24 kHz・16 bit・モノラルWAVで固定です。質問生成のGPUメモリを消費しません。CPUやメモリ帯域を共有する処理との競合は環境に依存します。

画面でEnglishを選択して、次の質問または次の話題から英語で読み上げます。進行中の確定質問は言語切り替え後もその文面と言語を保持します。失敗した場合は文字を表示し、既存のマイク復帰を行います。サービスの起動・復旧後、「もう一度読み上げる」で同じ確定文を再生できます。再試行で質問生成や会話ログを増やしません。クラウドや端末標準音声への自動切り替えはありません。

## 接続と保存

ブラウザは既存の `/api/ai/read-aloud` にセッションID・再生ID・言語・確定文を渡します。APIは読み上げ中のセッションと再生IDを前後で確認し、英語だけ固定の `http://127.0.0.1:8179/synthesize` にPOSTします。リダイレクトは許可しません。応答のエンジン識別子・WAV形式・サイズを確認し、`Cache-Control: no-store` と `X-Speech-Engine: kokoro` を返します。

Kokoroはループバックだけで待ち受け、ブラウザOriginの付いた要求を拒否します。通常の推論はオフライン設定でローカルモデルと導入済みの英語辞書を読みます。質問本文、音素、生成音声はログやDBへ保存しません。ログは `.local-runtime/logs/kokoro.log`（単独起動ではターミナル）に生成時間・音声サイズだけを出します。アプリの再生ログには `speechEngine: kokoro` を記録します。

入力は1500文字、生成WAVは3 MBまでです。無制限に要求を溜めず、同時合成は1件までとし、処理中は503を返します。APIの生成期限は35秒、既存クライアントの生成〜再生終了期限は90秒です。キャンセルではHTTP要求・再生を停止して遅れた応答を無視します。実行中のCPU合成は切断後も当該処理が完了するまで続く場合があり、その間の再試行は「処理中」となります。

## 検証と試聴

起動後、実参加者の情報を使わない固定英文で、WAV生成と所要時間を確認できます。

```sh
npm run speech:english:check
npm run test:kokoro
npm run test:realtime-speech
npm run test:question-presentation
npm run test:language
npm run test:system-start
npm run lint
```

検証用音声だけを `.local-runtime/samples/kokoro-english.wav` に保存します。これは上のcheckコマンドが明示的に作るもので、通常の会話音声は保存しません。

2026-12-26のこのPCで、5.55秒の英語音声の生成は3回で1.61〜1.69秒でした。既存のローカルGemma 26Bで合成データから英語質問を生成しつつ、同じKokoro音声を合成する試験では、Kokoroが約1.73秒、質問生成が約8.18秒で、双方が完了しました。モデル推論は外部サービス・実セッション・DBを使っていません。少数回の観測であり、待ち時間や競合がないことの保証ではありません。

関連するNodeテストは231件成功し、PostgreSQL実行ファイルがないため実クラスタ起動テスト1件がスキップされました。PythonのHTTPワーカーテスト4件、TypeScript検査、依存整合性検査（pip check）、差分検査も成功しました。

自動テストは言語別の接続先、確定文、音声形式、セッション・再生IDの整合性、生成中止・期限切れ、古い応答の無視、再生開始時の表示、失敗時の文字表示・マイク復帰・同じ質問の再試行、サービスの起動・再利用・異常終了を検証します。実ブラウザの可聴開始、声の聞きやすさ、実マイクでの復帰と認識精度は別途試聴・操作確認が必要です。

モデルとライセンスは [Kokoro公式モデルカード](https://huggingface.co/hexgrad/Kokoro-82M)、実装と使用方法は [Kokoro公式リポジトリ](https://github.com/hexgrad/kokoro) を参照してください。モデルカードのコピーもローカルモデルと一緒に保持します。
