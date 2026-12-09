# MusubiReader

iOS 向けのローカル完結型 RSS リーダーです。Expo (React Native) と SQLite、およびカスタムの iOS ネイティブ `WKWebView` モジュール（`modules/musubi-webview`）で構成されています。

外部のアカウント登録やサーバー同期を前提とせず、フィード取得・記事キャッシュ・広告ブロック・翻訳を端末内で処理します。

## 機能一覧

### フィード購読・一覧表示
- **パック管理**: 同梱カタログのパック（まとめ・テック・ニュース等）の有効/無効切替と、全有効パックを横断する「すべて」タブ
- **カスタム RSS**: 任意の RSS / Atom フィード URL の追加・削除（マイRSS）
- **絞り込み・検索**: カテゴリ別フィルター、タイトル・サイト名・カテゴリによるインクリメンタル検索
- **重複記事除外**: 正規化タイトルと文字バイグラム類似度による重複記事の非表示トグル
- **既読管理**: 閲覧済み記事の薄表示・既読バッジ、「未読のみ」フィルター、一覧 UI への即時反映
- **段階読み込み**: 40 件単位のページングとスクロール末尾での自動追加読み込み

### 記事閲覧
- **ネイティブ WebView**: iOS `WKWebView` をラップした `MusubiWebView` による記事表示
- **すっきりリーダーモード**: ページ内から本文領域を抽出してオーバーレイ表示（文字サイズ 4 段階・行間 3 段階・ON/OFF 設定を SQLite に永続化、抽出不可時は元ページへフォールバック）
- **夜間ダークモード**: WebView 内のダークテーマ適用（`自動` / `ON` / `OFF` を永続化、OS 外観との連動および既存ダークサイトの判定に対応）
- **自動スクロール**: `CADisplayLink` による 5 段階速度（0.5x〜2.5x）の自動スクロール（設定・速度を永続化）
- **バイリンガル対訳**: iOS 18 以降の Apple `Translation` フレームワークを用いたオンデバイス対訳表示
- **外部連携**: iOS 共有シート、Safari で開く

### オフラインキャッシュ
- **Wi-Fi 先読みプリフェッチ**: 記事 HTML のローカル保存、1 回あたりのダウンロード上限件数設定（10〜100 件）、処理キャンセル
- **オフラインフォールバック**: キャッシュ済み記事のローカル表示、Wi-Fi 未接続時の「ダウンロード済みのみ」フィルター自動切替
- **キャッシュ管理**: 期限切れキャッシュ・未保存記事の自動パージ、手動キャッシュ削除、ダウンロード速度ベンチマーク画面

### 広告ブロック
- **コンテンツブロッカー**: `WKContentRuleList` によるドメイン単位の通信遮断（`assets/adblock/default-rules.json` 同梱）
- **コスメティック除去**: `WKUserScript` による広告枠・固定オーバーレイ・相互 RSS 枠の非表示、およびオフライン保存時 HTML からの不要要素除去
- **貫通広告の学習・フィードバック**: 記事画面の要素ピッカーから広告要素を選択してドメイン・CSS セレクタを SQLite に蓄積し、即時非表示化・`WKContentRuleList` 自動再コンパイル・JSON エクスポートに対応

### キュレーション・整理
- **ピックアップ**: 興味キーワードの登録、一致記事の一覧表示、新着一致時のローカル通知
- **ブックマーク**: 記事の保存（パージ保護対象）とフォルダによる分類
- **ミュート・NG ワード**: サイト単位のミュート、タイトル一致による NG ワード除外

## 技術構成

- **フレームワーク**: Expo 58 / React Native 0.88 / Expo Router / TypeScript
- **永続化**: `expo-sqlite`（WAL モード）
- **ネイティブモジュール**: `modules/musubi-webview`（Swift / `WKWebView` / `WKContentRuleListStore` / `Translation`）
- **フィード解析**: `fast-xml-parser` / `iconv-lite`（UTF-8 / Shift_JIS / EUC-JP 対応）
- **テスト**: Jest / `ts-jest` / `node:sqlite`

## ディレクトリ構成

```text
app/                        Expo Router 画面定義（タブ画面・記事リーダー・ベンチマーク）
assets/
  adblock/                  デフォルト WKContentRuleList ルール (default-rules.json)
  catalog/                  デフォルトフィードパック定義 (default-packs.json)
modules/
  musubi-webview/           iOS ネイティブ WKWebView Expo Module (Swift / TS)
src/
  components/               一覧行・パック切替・カテゴリバー等の UI コンポーネント
  data/                     SQLite マイグレーション・リポジトリ層
  domain/                   RSS パーサ・重複除外・パージ方針・AdBlock ルールマージ等の純粋ロジック
  hooks/                    カスタムフック
  services/                 フィード同期・Wi-Fi プリフェッチ・バックグラウンドタスク・リモート設定
  state/                    AppDataProvider (React Context)
  theme/                    ライト/ダーク配色トークン
  utils/                    開発用パフォーマンス計測ロガー
```

## 開発・ビルド

### 前提環境
- Node.js（`node:sqlite` を利用するため Node 22.5 以降）
- Xcode（iOS ビルドおよび `MusubiWebView` ネイティブモジュールのコンパイルに必要）
- CocoaPods

### セットアップと起動

```bash
npm install
npm run ios
```

開発サーバーのみ起動する場合:

```bash
npm run start
```

### 型チェック・テスト

```bash
npm run typecheck
npm test
```

### リモート設定（任意）

カタログおよび広告ブロックルールは、デフォルトで本リポジトリの GitHub Pages から取得し、取得失敗時は `assets/` 同梱の JSON にフォールバックします。以下の環境変数で取得先を変更・無効化できます（空文字または `off` でリモート取得を無効化）。

- `EXPO_PUBLIC_CATALOG_URL`: パック定義 JSON の URL
- `EXPO_PUBLIC_ADBLOCK_RULES_URL`: `WKContentRuleList` JSON の URL
