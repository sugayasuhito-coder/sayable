# Sayable — 言えなかった英語を、隙間時間に口で覚える

仕事でうまく言えなかった英語を登録し、ネイティブ音声で繰り返し聞いて口に馴染ませるための PWA(iPhone / PC 対応)。

## できること

- 文の登録: 1文ずつ入力 / 貼り付け / CSV・Excel 取り込み
- **日本語で「言いたかったこと」を入力 → 汎用性の高いビジネス英語を3案生成**(Gemini API・無料枠)
- 再生順: 日→英 / 英→日 / 英のみ / 日のみ
- ポーズ挿入(英文の長さ × 倍率。その間に自分で言う)
- 1文リピート / フォルダ全体リピート / 1周で停止
- 再生速度 0.5〜2.0x、1・3・5・10 秒戻る(秒数は設定で変更可)
- ロック画面・イヤホンからの操作、バックグラウンド再生(Google 音声モード)
- 無料枠ガード: 月の生成文字数が警告ライン/停止ラインを超えると通知・自動停止
- バックアップ(JSON)/ CSV 書き出し(Anki などへ)

## フォルダ構成

```
app/            アプリ本体(これをそのまま Web に置けば動く)
  index.html
  js/app.js       画面・ルーティング
  js/player.js    再生エンジン(結合トラック / 端末内蔵音声)
  js/tts.js       Google Cloud TTS / Web Speech API
  js/gemini.js    英文生成
  js/db.js        IndexedDB(フォルダ・文・音声キャッシュ)
  js/importer.js  CSV / Excel / 貼り付けの取り込み
  js/settings.js  設定(localStorage)
  sw.js           オフライン対応
tools/serve.js    ローカル確認用サーバー
tools/make-icons.js アイコン生成
```

## ローカルで動かす(PC)

```bash
node tools/serve.js
```

ブラウザで http://localhost:8080 を開く。

## 音声エンジン

| モード | 品質 | バックグラウンド再生 | 費用 |
|---|---|---|---|
| 端末内蔵音声(初期状態) | 端末依存 | iPhone では画面ロックで停止 | 無料 |
| Google Cloud TTS | ネイティブ同等 | ○ | 月 100 万文字まで無料 |

Google モードでは、各文の mp3 を端末内にキャッシュし、フォルダ全体を 1 本の音声に結合して再生します。
一度生成した文は再生成されません(文を編集したときだけ再生成)。

### Google Cloud TTS のキー取得と安全設定

1. https://console.cloud.google.com/ で Google アカウントでログイン → プロジェクトを作成
2. 「お支払い」で請求先アカウントを作成(カード登録。無料枠内なら請求 0 円)
3. 「API とサービス › ライブラリ」で **Cloud Text-to-Speech API** を有効化
4. 「API とサービス › 認証情報 › 認証情報を作成 › API キー」
5. 作成したキーを編集して制限をかける:
   - API の制限: **Cloud Text-to-Speech API のみ**
   - アプリケーションの制限: **HTTP リファラー** → アプリを置く URL(例 `https://ユーザー名.github.io/*`)と `http://localhost:8080/*`
6. 「お支払い › 予算とアラート」で予算 **1 円** を作成 → 50 / 90 / 100 % でメール通知
7. アプリの「設定 › Google Cloud TTS API キー」に貼り付け → 「接続テスト」

アプリ側でも月の文字数を数え、80 % で警告、95 % で生成を自動停止します(設定で変更可)。

### Gemini API のキー取得(英文生成・無料)

1. https://aistudio.google.com/apikey で「API キーを作成」
2. プロジェクトは **請求先アカウント(カード)を紐付けていないもの** を選ぶ(無ければ「プロジェクトを作成」)。
   Cloud TTS 用のプロジェクト(カード登録済み)で作ると「前払い(Prepay)」扱いになり、
   `Your prepayment credits are depleted` エラーで動かない
3. アプリの「設定 › Gemini API キー」に貼り付け
4. モデル名は初期値 `gemini-3.6-flash`。「no longer available」等のエラーが出たら、
   エラー文に示されたモデル名を「設定 › モデル」欄に入力する
5. 「The request is suspicious」でキーが作れない場合: 数分後に再試行 / シークレットウィンドウで開く / VPN を切る

## iPhone で使う

1. アプリを Web に公開する(下記)か、PC と同じ Wi-Fi で `http://PCのIP:8080` を開く
2. Safari で開き、共有ボタン →「ホーム画面に追加」
3. ホーム画面のアイコンから起動するとアプリとして動作します

## Web に公開する(GitHub Pages・無料)

1. GitHub でリポジトリを作成し、`app/` の中身をアップロード
2. Settings › Pages › Branch: main / (root) で公開
3. `https://ユーザー名.github.io/リポジトリ名/` でアクセス

## 取り込み形式

- 貼り付け: 1行1文。`英文<Tab>日本語` または `英文 | 日本語` で和訳も登録可。英語の段落は文ごとに分割
- CSV / Excel: 1行目にヘッダー `en, ja, note`(英語 / 日本語 / メモ でも可)。無い場合は英語の列を自動判定

## 今後の予定

- PC ⇔ iPhone のクラウド同期(Firebase・無料枠)
