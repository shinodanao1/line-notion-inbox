#!/bin/bash
# line-notion-inbox の初回設定をまとめて行う。途中で止まった場合は README の「途中から再開」を確認する。
#
#   1. Cloudflare にログイン
#   2. KV（失敗分の預け場所）と Notion のデータベースを作り、wrangler.jsonc を書く
#   3. デプロイして、秘密を4つ入れる
#   4. LINE に貼る Webhook URL を出す
#
# 秘密は画面に出さない。Mac ならクリップボードから読み（読んだら消す）、それ以外は入力を伏せて読む。
set -euo pipefail

cd "$(dirname "$0")/.."

say() { printf '\n\033[1m%s\033[0m\n' "$1"; }
ok() { printf '  ✅ %s\n' "$1"; }
die() { printf '  ❌ %s\n' "$1"; exit 1; }

has_clip() { command -v pbpaste >/dev/null 2>&1; }

# 秘密を1つ読む（画面に出さない）。$1 説明 / $2 形の確認用の正規表現。結果は変数 SECRET
read_secret() {
  local label="$1" pattern="$2"
  while true; do
    if has_clip; then
      read -r -p "  → $label をコピーしてから Enter: " _
      SECRET="$(pbpaste)"
    else
      read -r -s -p "  → $label を貼って Enter（画面には出ません）: " SECRET
      echo
    fi
    SECRET="${SECRET//[$'\r\n ']/}"
    if [[ "$SECRET" =~ $pattern ]]; then
      has_clip && printf '' | pbcopy # クリップボードを空にする
      return 0
    fi
    SECRET=""
    echo "  ⚠️ 形が違うようです（$label ではなさそう）。もう一度"
  done
}

put_secret() { # $1 名前 / $2 値
  printf '%s' "$2" | npx wrangler secret put "$1" >/dev/null 2>&1 || die "$1 を入れられませんでした"
  ok "$1 を入れました"
}

node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)' \
  || die "Node.js 22.12 以上が要ります（今は $(node -v)）"

[ -d node_modules ] || { say "準備: npm install"; npm install --silent; }

# --- 1. Cloudflare -----------------------------------------------------
say "1/4 Cloudflare のアカウントを確かめます"
if ! npx wrangler whoami 2>/dev/null | grep -q "associated with the email"; then
  echo "  ログインしていません。ブラウザが開くので「Allow」を押してください"
  npx wrangler login
fi
npx wrangler whoami 2>/dev/null | grep -E "Account Name|│" || true
read -r -p "  → このアカウントに Worker を作ってよければ y + Enter: " yn
[[ "$yn" =~ ^(y|Y|yes)$ ]] || die "中止しました"

# --- 2. KV と Notion のデータベース ------------------------------------
say "2/4 KV と Notion のデータベースを用意します"
NOTION_TOKEN_VALUE=""
if [ -f wrangler.jsonc ]; then
  ok "wrangler.jsonc はもうあるので、そのまま使います"
else
  kv_id="${SETUP_KV_NAMESPACE_ID:-}"
  if [ -n "$kv_id" ]; then
    [[ "$kv_id" =~ ^[0-9a-f]{32}$ ]] || die "SETUP_KV_NAMESPACE_ID は小文字の16進数32桁で指定してください"
    ok "指定された初回設定用の KV を使います"
  else
    kv_out="$(npx wrangler kv namespace create PENDING 2>&1)" || {
      echo "$kv_out"
      die "KV を作れませんでした。初回設定で既に作った KV がある場合は README の「途中から再開」を確認してください"
    }
    kv_id="$(printf '%s' "$kv_out" | grep -oE '"?id"?[[:blank:]]*[:=][[:blank:]]*"[0-9a-f]{32}"' | grep -oE '[0-9a-f]{32}' | head -1 || true)"
    [ -n "$kv_id" ] || { echo "$kv_out"; die "KV の ID が読み取れませんでした"; }
    ok "KV を作りました（ID: ${kv_id}）"
  fi

  echo "  Notion で、データベースを置くページを開き「…」→「接続」でインテグレーションをつないでおいてください"
  read -r -p "  → そのページの URL を貼って Enter: " page_url
  read_secret "Notion のインテグレーションのシークレット" '^(ntn_|secret_)[A-Za-z0-9]{20,}$'
  NOTION_TOKEN_VALUE="$SECRET"
  db_id="$(NOTION_TOKEN="$NOTION_TOKEN_VALUE" node scripts/create-notion-db.mjs "$page_url")" || die "Notion のデータベースを作れませんでした"
  ok "Notion にデータベース「LINE 受信箱」を作りました"

  sed -e "s/__NOTION_DATABASE_ID__/$db_id/" -e "s/__KV_NAMESPACE_ID__/$kv_id/" wrangler.example.jsonc >wrangler.jsonc
  ok "wrangler.jsonc を書きました"
fi

# --- 3. デプロイと秘密 -------------------------------------------------
say "3/4 デプロイして、秘密を入れます"
deploy_out="$(npx wrangler deploy 2>&1 </dev/null)" || {
  echo "$deploy_out"
  echo "  初めての Cloudflare アカウントだと、workers.dev の名前を聞かれて止まることがあります。"
  echo "  その場合は一度だけ npx wrangler deploy を手で流して名前を決め、このスクリプトをもう一度流してください"
  die "デプロイできませんでした"
}
url="$(printf '%s' "$deploy_out" | grep -oE 'https://[a-z0-9.-]+\.workers\.dev' | head -1 || true)"
[ -n "$url" ] || { echo "$deploy_out"; die "Worker の URL が読み取れませんでした"; }
ok "Worker を出しました"

echo "  LINE Developers の自分のチャネルを開いておいてください"
read_secret "チャネルシークレット（チャネル基本設定）" '^[0-9a-f]{32}$'
put_secret LINE_CHANNEL_SECRET "$SECRET"
read_secret "チャネルアクセストークン（長期）（Messaging API設定の一番下）" '^[A-Za-z0-9+/=]{100,}$'
put_secret LINE_CHANNEL_ACCESS_TOKEN "$SECRET"
read_secret "あなたのユーザーID（チャネル基本設定の下の方・U から始まる）" '^U[0-9a-f]{32}$'
put_secret LINE_ALLOWED_USER_ID "$SECRET"
if [ -z "$NOTION_TOKEN_VALUE" ]; then
  read_secret "Notion のインテグレーションのシークレット" '^(ntn_|secret_)[A-Za-z0-9]{20,}$'
  NOTION_TOKEN_VALUE="$SECRET"
fi
put_secret NOTION_TOKEN "$NOTION_TOKEN_VALUE"
SECRET="" NOTION_TOKEN_VALUE=""

code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$url/webhook" || true)"
[ "$code" = "401" ] && ok "Worker は動いています（署名の無い通知を正しく断りました）" || echo "  ⚠️ Worker の返事が $code でした"

# --- 4. LINE に貼る URL ------------------------------------------------
say "4/4 LINE に Webhook URL を設定します"
echo "  $url/webhook"
has_clip && printf '%s' "$url/webhook" | pbcopy && echo "  （コピーしました）"
cat <<'EOF'

  LINE Developers →「Messaging API設定」で:
   1. Webhook URL に上の URL を貼って「更新」→「検証」で成功を見る
   2.「Webhookの利用」と「Webhookの再送」をオン
   3.「応答メッセージ」（定型文の自動応答）をオフ（LINE Official Account Manager の応答設定）
      オフにしても、保存に失敗したときの知らせは届きます

  そのあとスマホから、URL を1つ含むメモと画像を1枚送ってください。
  返信は来ません（成功したときは黙っている）。Notion に2件入っていれば完了です。
EOF
