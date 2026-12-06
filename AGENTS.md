# line-notion-inbox

LINE に送ったメモとリンク先の本文を、Notion の受信箱データベースに入れる Cloudflare Worker。
使い方と初回の設定は `README.md`。

## 決まり
- 受け取るのは、送り主が `LINE_ALLOWED_USER_ID` のメッセージだけ（1対1・グループとも）。他人・友だち追加・参加は何もしない
- 成功したときは返信しない。失敗したときだけ Messaging API の返信（reply。無料）で知らせる。公式アカウントの定型文の自動応答（応答メッセージ）とは別。プッシュは「24時間たっても入らない」の1通だけ。友だち全員への送信は作らない
- **メモの文章・画像・鍵は、LINE と Notion 以外へ出さない。** 外のサイトに渡すのは URL だけ:
  - 外への通信の出口は2つだけ。LINE・Notion 用は `src/retry.ts` の `fetchRetry`（宛先を2社に限る）、リンク先用は `src/enrich.ts` の `get`（GET・本文なし・決まったヘッダーだけ）。他の場所で `fetch` を呼ばない
  - `enrich.ts` は URL の一覧だけを受け取り、他のファイルを import しない
  - `test/privacy.test.ts` がこれを確かめる。通信まわりを変えたら必ず流す。テストを弱めて通さない
- リンク先は、公式の取り方（X の埋め込み用 API・GitHub の README）とページの直接の読み取りだけで取る。ログインの壁を越える第三者のサービスは本体に入れない
- Workers の無料プランは CPU 時間が1回10ms。ページを読む処理は重くしない（`bodyText` は先頭 120KB だけ）
- 受け取ったメモは LINE に 200 を返す前に KV `PENDING` に預け、Notion に入ったら消す。届き直し（もう KV にあるもの）は cron だけが入れる（二重作成を防ぐ）。流れは `src/handler.ts` の冒頭
- 外への通信は1回の実行で50件まで（無料プラン。やり直し・リダイレクトも1件）。`src/budget.ts` で数え、足りない分は預けて cron に回す。通信を足すときは budget を渡す
- ページの作成（POST）は、結果が分からないとき（通信切れ・5xx）その場で送り直さない。預けたまま cron がイベント ID で確かめてから作る
- 秘密（`LINE_CHANNEL_SECRET` `LINE_CHANNEL_ACCESS_TOKEN` `LINE_ALLOWED_USER_ID` `NOTION_TOKEN`）は `wrangler secret put` だけで入れる。コード・ログ・ファイルに書かない
- ログに出すのはエラーの種類と HTTP の番号だけ。メッセージの中身は出さない
- `wrangler.jsonc` は各自の環境の値なので git に入れない。設定の形を変えたら `wrangler.example.jsonc` を直す
- Notion のデータベースの列を変えるときは、`src/notion.ts` と `scripts/create-notion-db.mjs` を一緒に直す

## 検査
- `npm run check`（型と単体テスト）
- push の前: `gitleaks git . --redact`（秘密が混ざっていないか）。CI（`.github/workflows/check.yml`）も PR ごとに同じことを確かめる
