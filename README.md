# line-notion-inbox

LINE に送ったメモを Notion のデータベースに貯め、あとで AI に Notion を読ませて整理するための Cloudflare Worker。

スマホで見かけた記事や投稿の URL を、自分の LINE 公式アカウントに送るだけで Notion の「受信箱」に入る。
URL の先の本文（記事の本文・GitHub の README・X の投稿）も、取れた範囲でページに入れる。元のページが消えても、保存した分は残る。
整理は、Notion を読める AI（Claude・ChatGPT など）に任せる。

```
スマホの LINE ──▶ この Worker ──▶ Notion「LINE 受信箱」 ◀── AI が読んで整理する
                   （リンク先の本文も取る）
```

- 無料の範囲で動く（Cloudflare Workers・LINE・Notion の無料プラン）
- 1人で使う前提。受け取るのは、設定したユーザー ID から送ったメッセージだけ
- 成功したときは返信しない。保存に失敗したときだけ LINE で知らせ、30分ごとに自動でやり直す
- メモの文章・画像は、LINE と Notion 以外へ送らない。外のサイトに渡すのは URL だけ

## できること
---

| 送るもの | Notion に入るもの |
|---|---|
| テキスト | 本文。URL があればリンク先の中身（最大5件） |
| 画像・ファイル | 添付（1ファイル 5MB まで。Notion 無料プランの上限） |
| 位置情報 | 名前・住所・緯度経度 |
| 動画・音声 | 「保存していません」と1行だけ |

1対1のトークのほか、自分と公式アカウントだけのグループに送ってもよい（グループの他の人の発言は保存しない）。

### ■ Notion のページの形

```
タイトル: @someone: 投稿の1行目      ← URL だけのメモは、リンク先からタイトルを作る
種類: テキスト / 状態: 未整理 / 受信日時 / URL / イベントID

## 送ったメモ
https://x.com/someone/status/123

## リンク先
### 1. X の投稿（Someone @someone）
出典: X
日付: December 3, 2026
URL: https://x.com/someone/status/123
> 投稿の本文
```

- 普通のページは、ページを直接読んで本文（`<article>` → `<main>` → `<body>`）とタイトルを取る。JavaScript で描くページは説明文だけ
- GitHub のリポジトリは、GitHub 公式（`raw.githubusercontent.com`。名前が README.md でなければ `api.github.com`）から README を取る
- X の投稿は、X 公式の埋め込み用 API（`publish.twitter.com/oembed`、鍵不要）で本文・投稿者・日付を取る。投稿の中のリンク（`t.co`）は行き先を調べ、その中身も1段だけ取る
- 本文は長さに上限がある。記事の本文と X の投稿は 6,000 文字、GitHub の README は 8,000 文字まで（ページと処理を軽くするため。`src/enrich.ts` の `MAX_TEXT`・`MAX_README`）。それより長い分は「…」で切る
- 取れなくても保存は止めない（「中身は取れませんでした: 理由」と残す）
- URL の追跡用パラメータ（`utm_*` など）は外して保存する

## 取れないもの
---

- ログインが要るページ（X のページそのもの、Instagram、Facebook、会員制のサイトなど）
- X の長い投稿の続き。公式の埋め込み用 API は、長い投稿を途中（…）で切って返す
- 上限より長い記事・README の後半（上の「Notion のページの形」）
- 鍵アカウント・消えた投稿・画像や動画の中身

中身を残したいときは、本文をコピーして一緒に送るか、スクリーンショットを送る。

この Worker は、公式に用意された取り方とページの直接の読み取りだけを使う。ログインの壁を越えるための仕組みは入れない（下の「第三者のサービス」）。

## 第三者のサービスを足すとき
---

全文を取れる非公式の API や、ページの読み取りを代行するサービスはいろいろあるが、この Worker には入れていない。

- 多くのサービス（X など）は、利用規約で許可のない自動取得を禁じている
- 第三者のサービスに URL を渡すと、何を読んだかがそのサービスに伝わる

自分の環境で足すときは、元のサービスと第三者のサービスの両方の利用規約を自分で確かめ、自分の責任で使ってほしい。
足すときは、外への通信の出口（`src/enrich.ts` の `get`）を通し、`npm run check`（`test/privacy.test.ts`）が通ることを確かめる。

## 用意するもの
---

- LINE Developers のアカウントと、Messaging API のチャネル（公式アカウント）1つ
- Notion のワークスペース
- Cloudflare のアカウント（無料プランでよい）
- Node.js 22.12 以上（Wrangler の要件）

## 初回の設定
---

### ■ 1. LINE のチャネルを作る

1. [LINE Developers](https://developers.line.biz/console/) でプロバイダーを作り、「Messaging API」のチャネルを作る
2. 「Messaging API設定」の一番下で、チャネルアクセストークン（長期）を発行する
3. 次の3つは、あとでスクリプトが聞いてくる
   - 「チャネル基本設定」→ チャネルシークレット
   - 「チャネル基本設定」→ あなたのユーザーID（`U` から始まる）
   - 「Messaging API設定」→ チャネルアクセストークン（長期）
4. 「Messaging API設定」の QR コードで、自分のスマホから友だち追加する

### ■ 2. Notion のインテグレーションを作る

1. https://www.notion.so/profile/integrations →「新しいインテグレーション」（種類: 内部）
2. 機能は「コンテンツを読み取る」「コンテンツを挿入」だけにする（更新・コメント・ユーザー情報は要らない）
3. データベースを置きたいページを開き、右上の「…」→「接続」→ 作ったインテグレーションを選ぶ

### ■ 3. スクリプトを流す

```bash
git clone https://github.com/shinodanao1/line-notion-inbox.git
cd line-notion-inbox
npm install
./scripts/setup.sh
```

スクリプトが次を順に行う。秘密の値は画面に出さない（Mac はクリップボードから読み、読んだら消す。それ以外は入力を伏せて読む）。

1. Cloudflare にログイン
2. KV（失敗分の預け場所）と、Notion のデータベース「LINE 受信箱」を作る。ID は `wrangler.jsonc` に書く
3. デプロイして、秘密を4つ（`LINE_CHANNEL_SECRET` `LINE_CHANNEL_ACCESS_TOKEN` `LINE_ALLOWED_USER_ID` `NOTION_TOKEN`）を `wrangler secret put` で入れる
4. LINE に貼る Webhook URL を出す

初めての Cloudflare アカウントで workers.dev の名前を聞かれて止まったときは、一度だけ `npx wrangler deploy` を手で流して名前を決め、スクリプトをもう一度流す。

### 途中から再開

`wrangler.jsonc` ができた後は、同じフォルダで `./scripts/setup.sh` をもう一度流すとその設定を使う。

KV を作った後に Notion の接続エラーなどで止まり、まだ `wrangler.jsonc` がない場合は、初回設定で作った KV の ID を使って再開できる。スクリプトが表示した ID を使うか、同じ Cloudflare アカウントで `npx wrangler kv namespace list` を開いて確認する。

```bash
SETUP_KV_NAMESPACE_ID=<初回設定で作ったKVのID> ./scripts/setup.sh
```

`<初回設定で作ったKVのID>` は実際の小文字16進数32桁に置き換える。別の Worker が使っている KV は指定しない。Notion 側にも受信箱が作成済みの場合は、下の手動設定で既存のデータベース ID と KV ID を `wrangler.jsonc` に入れてから再開する。

### ■ 4. LINE に Webhook をつなぐ

1. LINE Developers →「Messaging API設定」→ Webhook URL に `https://line-notion-inbox.<あなたの名前>.workers.dev/webhook` を貼り、「検証」で成功を見る
2. 「Webhookの利用」と「Webhookの再送」をオン
3. LINE Official Account Manager →「応答設定」で「応答メッセージ」をオフ（公式アカウントの定型文の自動応答。オンのままだと、送るたびに定型文が返ってくる）

この「応答メッセージ」をオフにしても、Worker からの失敗の知らせは届く。知らせは Worker が Messaging API で送る返信で、定型文の自動応答とは別の仕組み。

スマホから URL を含むメモと画像を1枚送り、Notion に2件入れば完了。ローカルの型・テスト・プライバシー検査を確かめたい場合は `npm run check` を実行する。

### ■ 手で設定する場合

```bash
npx wrangler kv namespace create PENDING
NOTION_TOKEN=... node scripts/create-notion-db.mjs <親ページの URL>
cp wrangler.example.jsonc wrangler.jsonc   # 2つの ID を書き換える
npx wrangler deploy
npx wrangler secret put LINE_CHANNEL_SECRET
npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
npx wrangler secret put LINE_ALLOWED_USER_ID
npx wrangler secret put NOTION_TOKEN
```

`NOTION_TOKEN=...` はシェルの履歴に残るので、`read -s NOTION_TOKEN && export NOTION_TOKEN` で読んでから流すとよい。


## AI に整理させる
---

受信箱は、Notion を読める AI に任せる前提で作っている。たとえば次の形で使える。

- Claude・ChatGPT などで Notion のコネクター（MCP）をつなぎ、受信箱のデータベースを読ませる
- 状態が「未整理」の行を読ませ、種類分け・要約・残す先（読書メモ・ToDo など）を提案させる
- 自分で確かめたら「済」にチェックし、AI に頼みたいことがある行は「AIへの依頼」に書いておく

頼み方の例:

```
Notion の「LINE 受信箱」で、状態が「未整理」の行を古い順に読んでください。
1行ずつ「何のメモか（1行）」「残す価値」「次にやること」を出し、
私が OK したものだけ状態を「整理済み」に変えてください。
```

AI に Notion への書き込みまで任せる場合は、AI のコネクターに渡す権限を必要な範囲にしぼる。
この Worker 自身は AI を呼ばない（メモの中身を AI のサービスへ送らない）。

## 自分だけが使うようにする
---

LINE には友だち追加そのものを止める設定は無い。他人が追加して送っても Worker は何もしないが、気になるなら次をしておく。

- QR コードと ID を人に見せない（未認証アカウントは LINE の検索に出ない）
- LINE Official Account Manager で、あいさつメッセージと応答メッセージ（定型文の自動応答）を切る

## 失敗したとき
---

0. 受け取ったメモは、LINE に返事をする前に KV に預ける（Worker が途中で打ち切られても失わない）。Notion に入ったら消す。預けられなければ LINE に送り直してもらう（「Webhookの再送」をオンにしておく）
1. その場で数回やり直す（通信切れ・429・5xx）
2. それでもだめなら KV に預け、Worker から LINE に返信して「30分ごとに自動でやり直す」と知らせる（Messaging API の返信。送ってきたメッセージへの返事なので無料で、月の送信数にも数えない。定型文の自動応答をオフにしていても届く）
3. 30分ごとの cron が預けた分をやり直す（最後に試したのが古い順）。24時間たっても入らなければ、1回だけプッシュメッセージで知らせる（無料プランの月200通のうち1通）

Cloudflare の無料プランは、1回の実行で外へ出せる通信が50件まで。一度にたくさん送って入りきらなかった分は、返信せずに預け、次の cron で入れる（失敗ではないので知らせない）。

同じメッセージが二重に入らないよう、LINE の Webhook イベント ID を Notion の「イベントID」列に入れて確かめている。

## 送る先とプライバシー
---

メモの中身が渡るのは次だけ。

| 送り先 | 渡るもの |
|---|---|
| Notion | メモ・添付・リンク先の中身 |
| Cloudflare | 処理中のメモ（KV に。入ったら消す。入らなければ最大14日） |
| `publish.twitter.com`・`t.co`（X 公式） | メモの中の X の URL・投稿の中の短縮 URL |
| `raw.githubusercontent.com`・`api.github.com`（GitHub 公式） | GitHub のリポジトリ名 |
| メモの中の URL のサイト | そのページへのアクセス（User-Agent `line-notion-inbox/1.0`） |

外に渡すのは URL だけで、メモの文章と画像は Notion 以外に渡さない。URL の中の鍵らしいパラメータは外して送り、別の URL を埋め込んだ URL（`?next=…`）の中に鍵らしいものがあれば、そのリンクは取りに行かない。

メモの文章・画像・鍵が LINE と Notion 以外へ出ないことは、`test/privacy.test.ts` で確かめている（外への通信の出口を2つに限り、実際にいろいろなメッセージを流して外へ出た通信を全部調べる）。

ログに出すのはエラーの種類と HTTP の番号だけで、メッセージの中身は出さない。

## 開発
---

```bash
npm run check      # 型と単体テスト
npm run dev        # ローカルで動かす（.dev.vars.example を .dev.vars に写して値を入れる）
```

| ファイル | 役割 |
|---|---|
| `src/index.ts` | Webhook の受け口と cron |
| `src/handler.ts` | 1件の処理・失敗時の預けとやり直し |
| `src/enrich.ts` | リンク先の中身を取る |
| `src/notion.ts` | Notion への書き込み |
| `src/line.ts` | 署名の確認・返信・添付の取得 |
| `src/retry.ts` | その場のやり直し |
| `src/budget.ts` | 1回の実行で外へ出す通信の数を数える |
| `scripts/create-notion-db.mjs` | Notion のデータベースを作る |

## 止め方
---

- すぐ止める: LINE Developers で「Webhookの利用」をオフ
- 消す: `npx wrangler delete`（KV は `npx wrangler kv namespace delete --binding PENDING`）

## 方針・カスタマイズについて

このリポジトリは、**安全でシンプルな最小構成**（LINE → Notion の受信箱）だけを提供します。

- 機能は増やしません。重複 URL の検知、独自のメタ情報の抽出、細かい設定オプションなどは入れない方針です
- 用途に合わせた拡張・カスタマイズは、各自でフォークして編集して使ってください
- 守るもの（署名の検証・送信先の制限・内部アドレスへの接続拒否・ログに中身を出さない）は、フォークしても外さないでください。`npm run check` がその一部を確かめます
- リンク先の取得は、内部アドレス（localhost・プライベート IP・リンクローカル・`*.internal` など）と 80/443 以外のポートを拒否します
- 脆弱性は公開の Issue に書かず、GitHub の Private vulnerability reporting で知らせてください

## ライセンス
---

MIT（`LICENSE`）。LINE・Notion・Cloudflare・X・GitHub の各サービスの利用は、それぞれの利用規約に従う。

