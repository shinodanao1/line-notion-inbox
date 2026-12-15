// メモに入っている URL の中身（本文・投稿者・日付）を取りに行く。AI があとで Notion だけ読めば分かるようにするため
//
// - X の投稿: X 公式の埋め込み用 API（鍵不要）で本文を取る。投稿の中のリンク（t.co）も1段だけたどる
//   長い投稿は途中（…）で切れる。第三者のサービスで全文を取ることはしない（README「第三者のサービス」）
// - GitHub のリポジトリ: GitHub 公式（raw.githubusercontent.com・api.github.com）から README を取る
// - それ以外: ページを直接読み、本文と og:title / og:description などを取る
// 外に渡すのは URL だけ（メモの文章・画像は渡さない）。外への通信は get() だけを通る
// どれも失敗してもよい（例外を出さない）。取れなかったことだけ残し、メモの保存は止めない

export type LinkInfo = {
  url: string; // 追跡用のパラメータを外した URL
  source: "X" | "GitHub" | "Web";
  title?: string;
  author?: string;
  date?: string;
  text?: string;
  error?: string;
  foundIn?: number; // 投稿の中のリンクなら、その投稿の番号（1から）
  inner?: string[]; // 投稿の中のリンク（展開済み）
};

export type EnrichOptions = {
  /** 外へ出す通信1件ごとに呼ぶ。false なら出さない（Workers の1回50件の上限を守るため。budget.ts） */
  budget?: () => boolean;
};

// URL に使える ASCII の文字だけ。URL のすぐ後ろに続けて書いた日本語（メモの文章）を URL に含めないため
const URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&*+,;=%]+/g;
const MAX_LINKS = 5;
const TIMEOUT_MS = 6000;
const MAX_HTML = 512 * 1024;
const MAX_README_BYTES = 64 * 1024; // 整える前に読む上限（長い README で CPU を使いすぎないように）
const MAX_TEXT = 6000;
const MAX_README = 8000;
const UA = "Mozilla/5.0 (compatible; line-notion-inbox/1.0)";

/** 文章から URL を外す（タイトルを作るとき用） */
export function withoutUrls(text: string): string {
  return text.replace(URL_RE, "");
}

export function allUrls(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(URL_RE)) {
    seen.add(m[0].replace(/[.,、。!！?？]+$/, ""));
    if (seen.size >= MAX_LINKS) break;
  }
  return [...seen];
}

/** X の投稿なら ID を返す（x.com/twitter.com の /status/数字） */
export function xStatusId(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (!/^(www\.|mobile\.)?(x|twitter)\.com$/.test(u.hostname)) return undefined;
    return u.pathname.match(/\/status(?:es)?\/(\d+)/)?.[1];
  } catch {
    return undefined;
  }
}

// github.com/<ここ>/… はリポジトリではない
const GH_RESERVED = new Set([
  "about", "apps", "collections", "customer-stories", "enterprise", "events", "explore", "features", "login",
  "marketplace", "notifications", "orgs", "pricing", "pulls", "issues", "search", "settings", "signup", "sponsors",
  "topics", "trending", "users",
]);

/** GitHub のリポジトリ（トップか /tree/…）なら owner と repo を返す。Issue や PR は対象外 */
export function githubRepo(url: string): { owner: string; repo: string } | undefined {
  try {
    const u = new URL(url);
    if (u.hostname !== "github.com" && u.hostname !== "www.github.com") return undefined;
    const [owner, repo, kind] = u.pathname.split("/").filter(Boolean);
    if (!owner || !repo || GH_RESERVED.has(owner.toLowerCase())) return undefined;
    if (kind && kind !== "tree") return undefined;
    return { owner, repo: repo.replace(/\.git$/, "") };
  } catch {
    return undefined;
  }
}

/** 共有のときに付く追跡用パラメータを外す */
export function cleanUrl(url: string): string {
  try {
    const u = new URL(url);
    // s や a は他のサイトでは検索条件などに使われるため、X の投稿でだけ外す。
    if (xStatusId(url)) return `https://x.com${u.pathname}`;
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|twclid|igsh|igshid|fqnt|cplk|si$|ref_src)/.test(k)) u.searchParams.delete(k);
    }
    u.hash = "";
    return u.toString();
  } catch {
    return url;
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr|blockquote|pre|section|article)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "- ")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// start は先頭かタグの開始位置。末尾だけがサロゲートペアの途中になり得る。
function safeSlice(text: string, start: number, end: number): string {
  return text.slice(start, (text.codePointAt(end - 1) ?? 0) > 0xffff ? end - 1 : end);
}

/** 見出し用に短くする。英語は単語の途中で切らない */
export function shortTitle(s: string, n: number): string {
  const t = s.trim();
  if (t.length <= n) return t;
  const cut = safeSlice(t, 0, n);
  const sp = cut.search(/\s\S*$/);
  return `${(sp > n / 2 ? cut.slice(0, sp) : cut).replace(/[\s,.;:、。—-]+$/, "")}…`;
}

function clip(s: string | undefined, n = MAX_TEXT): string | undefined {
  if (!s) return undefined;
  const t = s.trim();
  return t.length > n ? `${safeSlice(t, 0, n)}…` : t || undefined;
}

// LINE・Notion の API（メモの中身と鍵を扱う先）には、ここからは何も送らない
const PRIVATE_HOSTS = /^(api\.notion\.com|api\.line\.me|api-data\.line\.me)$/i;
// 鍵らしい名前の URL パラメータは、外に送る前に外す
const SENSITIVE_PARAM = /token|key|secret|pass|auth|sig|session|code|credential|otp|jwt|access|private/i;
const MAX_HOPS = 5;
// パラメータや道の中に埋め込まれた別の URL が、鍵らしいパラメータか「ユーザー名:パスワード@」を持っているか
const NESTED_SECRET = new RegExp(`//[^/?#\\s]*@|[?&;#][^=&;#\\s]*(${SENSITIVE_PARAM.source})[^=&;#\\s]*=`, "i");

/** %XX のうち ASCII のものだけ戻す。壊れた % があっても止まらない（例外で検査を飛ばされないように） */
const decodeAscii = (s: string) => s.replace(/%([0-7][0-9a-f])/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));

/** 埋め込みの URL（?next=https%3A%2F%2F…%3Ftoken%3D…）に鍵が入っていないか。二重・三重にエンコードされていても見る */
function hidesSecret(s: string): boolean {
  for (let i = 0; i < 4; i++) {
    if (NESTED_SECRET.test(s)) return true;
    const d = decodeAscii(s);
    if (d === s) return false;
    s = d;
  }
  return true; // 何重にも隠してあるものは送らない
}

type GetOptions = {
  accept?: string;
  redirect?: "follow" | "manual";
  githubApi?: boolean;
  budget?: () => boolean;
};

/** 内部・ループバック・リテラル IP・単一ラベルのホストを拒否する（URL が数値表記を正規化した後のホスト名で見る） */
function internalHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h.startsWith("[")) return true; // IPv6 リテラルは全部拒否（::1・fc00::/7・fe80::/10・::ffff:… など）
  if (/^[\d.]+$/.test(h)) return true; // IPv4 リテラル（URL が 0x7f.1 などを a.b.c.d に直した後）は全部拒否
  if (!h.includes(".")) return true; // localhost・単一ラベル
  return /\.(local|localhost|internal|lan|home|corp|intranet|arpa)$/.test(h);
}

/** 外に送ってよい形にした URL を返す。だめなら例外 */
export function outboundUrl(url: string): string {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("not http");
  if (u.username || u.password) throw new Error("credentials in url");
  const host = u.hostname.replace(/\.+$/, ""); // 末尾のドット（api.notion.com.）でも同じ先として判定する
  if (PRIVATE_HOSTS.test(host)) throw new Error("blocked host");
  if (internalHost(host)) throw new Error("internal host");
  if (u.port && u.port !== "80" && u.port !== "443") throw new Error("blocked port");
  for (const k of [...u.searchParams.keys()]) if (SENSITIVE_PARAM.test(k)) u.searchParams.delete(k);
  u.hash = "";
  if (hidesSecret(u.pathname + u.search)) throw new Error("credentials in url");
  return u.toString();
}

/**
 * 外のサイトへの唯一の出口。送るのは URL だけ:
 * GET 固定・本文なし・ヘッダーはここで決めた3つ（User-Agent・Accept・言語）だけ。呼ぶ側は本文もヘッダーも渡せない。
 * リダイレクトは自分でたどり、行き先ごとに outboundUrl で確かめる
 */
export async function get(url: string, opts: GetOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {
    "User-Agent": UA,
    Accept: opts.accept ?? "*/*",
    "Accept-Language": "ja,en;q=0.8",
  };
  if (opts.githubApi) headers["X-GitHub-Api-Version"] = "2022-11-28";
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let target = outboundUrl(url);
  for (let hop = 0; ; hop++) {
    if (opts.budget && !opts.budget()) throw new Error("budget"); // リダイレクトの1回も1件と数える
    const res = await fetch(target, { method: "GET", headers, redirect: "manual", signal });
    const loc = res.headers.get("location");
    if (opts.redirect === "manual" || res.status < 300 || res.status >= 400 || !loc) return res;
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_HOPS) throw new Error("too many redirects");
    target = outboundUrl(new URL(loc, target).toString());
  }
}

/** t.co の行き先を見る（中身は読まない）。取れなければ undefined */
async function resolveTco(url: string, o: EnrichOptions): Promise<string | undefined> {
  try {
    const res = await get(url, { redirect: "manual", budget: o.budget });
    await res.body?.cancel().catch(() => {});
    return res.headers.get("location") ?? undefined;
  } catch {
    return undefined;
  }
}

/** 投稿の中のリンクのうち、たどる価値のあるもの（自分自身・写真・動画へのリンクは外す） */
function worthFollowing(url: string, selfId: string): boolean {
  if (/^https?:\/\/(pic\.(x|twitter)\.com|pbs\.twimg\.com|video\.twimg\.com)\//.test(url)) return false;
  const id = xStatusId(url);
  if (id === selfId) return false;
  if (id && /\/(photo|video)\/\d+/.test(url)) return false;
  return true;
}

async function getX(url: string, id: string, opts: EnrichOptions): Promise<LinkInfo> {
  const target = `https://twitter.com/i/status/${id}`;
  const res = await get(`https://publish.twitter.com/oembed?url=${encodeURIComponent(target)}&omit_script=1&dnt=true`, { budget: opts.budget });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { url, source: "X", error: res.status === 404 || res.status === 403 ? "消えた・鍵アカウント・表示制限のある投稿" : `HTTP ${res.status}` };
  }
  const data = (await res.json()) as { url?: string; author_name?: string; author_url?: string; html?: string };
  const html = data.html ?? "";
  const body = html.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? "";
  // 末尾の <a>…</a> が投稿日
  const date = [...html.matchAll(/<a [^>]*>([^<]*)<\/a>/gi)].pop()?.[1];
  const handle = data.author_url?.split("/").pop();
  let text = htmlToText(body);

  // 本文の中のリンク（t.co）。「…」のあとの t.co は「続きを読む」なので、行き先で見分ける
  const tco = [...body.matchAll(/<a href="(https:\/\/t\.co\/[A-Za-z0-9]+)"[^>]*>([^<]*)<\/a>/gi)]
    .filter((m) => !m[2]?.startsWith("pic.twitter.com"))
    .map((m) => m[1] as string);
  const links = (await Promise.all(tco.map((u) => resolveTco(u, opts)))).filter((u): u is string => !!u);

  // 本文の t.co は読みやすいよう外す（行き先は inner に残る）
  text = text.replace(/\s*(https:\/\/t\.co|pic\.(x|twitter)\.com)\/\S+/g, "").trim();

  return {
    url: data.url ? cleanUrl(data.url) : url,
    source: "X",
    author: [data.author_name, handle ? `@${handle}` : undefined].filter(Boolean).join(" "),
    date: date ? decodeEntities(date) : undefined,
    text: clip(text),
    inner: [...new Set(links.map(cleanUrl))].filter((u) => worthFollowing(u, id)),
  };
}

/** 先頭から最大 cap バイトだけ読む（重いページで止まらないように） */
async function readCapped(res: Response, cap = MAX_HTML): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  while (size < cap) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  const all = new Uint8Array(Math.min(size, cap));
  let off = 0;
  for (const p of parts) {
    const take = Math.min(p.byteLength, all.length - off);
    all.set(p.subarray(0, take), off);
    off += take;
    if (off >= all.length) break;
  }
  return new TextDecoder().decode(all);
}

export function metaFrom(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  const b = html.search(/<body[\s>]/i);
  const head = b > 0 ? html.slice(0, b) : html;
  for (const [tag] of head.matchAll(/<meta\s[^>]*>/gi)) {
    const attr = (name: string) => tag.match(new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
    const key = attr("property") ?? attr("name");
    const content = attr("content");
    const k = (key?.[2] ?? key?.[3])?.toLowerCase();
    const v = content?.[2] ?? content?.[3];
    if (k && v && !(k in out)) out[k] = decodeEntities(v);
  }
  const title = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  if (title && !out.title) out.title = decodeEntities(title).trim();
  return out;
}

/** ページの本文らしいところ（<article> → <main> → <body>）を文字にする。飾り（メニュー・フッターなど）は外す */
// タグ・トピック・カテゴリへのリンク（Zenn の /topics/、Qiita の /tags/、ブログの /category/ など）。本文の頭に単語が並ぶのを防ぐ
const TAG_LINK =
  /<a\b(?=[^>]*(?:href="[^"]*\/(?:tags?|topics?|categor(?:y|ies)|hashtags?|labels?)\/|class="[^"]*(?:^|[\s_-])(?:tags?|topics?|categor|hashtag)))[^>]*>[\s\S]*?<\/a>/gi;

export function bodyText(html: string): string {
  // 無料プランの CPU 時間（1回10ms）に収めるため、読むのは見つけた場所から先の 120KB だけ
  const pick = (tag: string) => {
    const start = html.search(new RegExp(`<${tag}[\\s>]`, "i"));
    if (start < 0) return undefined;
    const part = safeSlice(html, start, start + 120_000);
    const end = part.toLowerCase().lastIndexOf(`</${tag}>`);
    return end > 0 ? part.slice(0, end) : part;
  };
  const part = pick("article") ?? pick("main") ?? pick("body") ?? safeSlice(html, 0, 120_000);
  const cleaned = part
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|iframe|template|button|select)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(TAG_LINK, " ");
  return htmlToText(cleaned.replace(/<!--[\s\S]*?-->/g, ""));
}

async function getWeb(url: string, o: EnrichOptions): Promise<LinkInfo> {
  const res = await get(url, { accept: "text/html,application/xhtml+xml", budget: o.budget });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { url, source: "Web", error: `HTTP ${res.status}` };
  }
  if (!(res.headers.get("content-type") ?? "").includes("html")) {
    await res.body?.cancel().catch(() => {});
    return { url, source: "Web", error: "HTML ではない（PDF・画像など）" };
  }
  const html = await readCapped(res);
  const m = metaFrom(html);
  const title = m["og:title"] ?? m["twitter:title"] ?? m.title;
  const desc = m["og:description"] ?? m["twitter:description"] ?? m.description;
  const body = bodyText(html);
  // 本文がそれなりにあれば本文、無ければ（JavaScript で描くページなど）説明文
  // 説明のない短い記事も、読み取れた本文は残す。
  const text = body.length >= 200 ? body : desc?.trim() || body;
  if (!title && !text) return { url, source: "Web", error: "タイトルも本文も無い（ログインが要るページなど）" };
  return {
    url,
    source: "Web",
    title: clip(title, 300),
    author: clip(m["og:site_name"] ?? m.author, 200),
    date: m["article:published_time"],
    text: clip(text),
  };
}

/** README の飾り（バッジ・画像・HTML タグ）を外す */
export function tidyReadme(md: string): string {
  return md
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "") // リンク付きバッジ
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // 画像
    .replace(/<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n: string, t: string) => `${"#".repeat(Number(n))} ${t.replace(/<[^>]+>/g, "").trim()}`)
    .replace(/<\/?(img|p|div|a|picture|source|br|sup|sub|span|details|summary|kbd|h[1-6]|b|strong|em|i)\b[^>]*>/gi, "")
    .replace(/^[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function getReadme(owner: string, repo: string, o: EnrichOptions): Promise<string | undefined> {
  const raw = await get(`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/README.md`, { budget: o.budget });
  if (raw.ok) return readCapped(raw, MAX_README_BYTES);
  await raw.body?.cancel().catch(() => {});
  // README.md 以外の名前（readme.md・README.rst など）は GitHub の API に聞く（鍵なしは1時間60回まで）
  const api = await get(`https://api.github.com/repos/${owner}/${repo}/readme`, {
    accept: "application/vnd.github.raw",
    githubApi: true,
    budget: o.budget,
  });
  if (api.ok) return readCapped(api, MAX_README_BYTES);
  await api.body?.cancel().catch(() => {});
  return undefined;
}

async function getGitHub(url: string, owner: string, repo: string, o: EnrichOptions): Promise<LinkInfo> {
  const [page, readme] = await Promise.all([
    getWeb(url, o).catch(() => undefined),
    getReadme(owner, repo, o).catch(() => undefined),
  ]);
  if (!readme) return page ? { ...page, source: "GitHub" } : { url, source: "GitHub", error: "README が取れなかった" };
  // ページのタイトルは「GitHub - owner/repo: 説明」。見出しは短くし、説明が長ければ全文を本文の頭に置く
  const name = `${owner}/${repo}`;
  const desc = page?.error ? undefined : page?.title?.replace(/^GitHub - /, "").replace(/^[^:\s]+\/[^:\s]+:\s*/, "").trim();
  const short = desc ? shortTitle(desc, 60) : undefined;
  return {
    url,
    source: "GitHub",
    title: short ? `${name}: ${short}` : name,
    author: "GitHub",
    text: clip(`${desc && short !== desc ? `説明: ${desc}\n\n` : ""}# README\n\n${tidyReadme(readme)}`, MAX_README),
  };
}

export async function fetchLink(raw: string, opts: EnrichOptions = {}): Promise<LinkInfo> {
  const url = cleanUrl(raw);
  const id = xStatusId(url);
  const gh = githubRepo(url);
  const source = id ? "X" : gh ? "GitHub" : "Web";
  try {
    if (id) return await getX(url, id, opts);
    if (gh) return await getGitHub(url, gh.owner, gh.repo, opts);
    return await getWeb(url, opts);
  } catch (err) {
    const e = err instanceof Error ? err : undefined;
    const why =
      e?.name === "TimeoutError" || e?.name === "AbortError"
        ? "時間切れ"
        : e?.message === "budget"
          ? "1回に取れる数を超えた"
          : e?.message === "credentials in url"
            ? "URL に鍵らしいものが入っているので取りに行かなかった"
            : "取れなかった";
    return { url, source, error: why };
  }
}

/**
 * URL の中身を調べ、X の投稿の中のリンクも1段だけたどる（合わせて最大5件）。例外は出さない
 * 受け取るのは URL の一覧だけ。メモの文章はこのファイルに入ってこない（外に渡しようがない）
 */
export async function enrichLinks(urls: string[], opts: EnrichOptions = {}): Promise<LinkInfo[]> {
  const first = await Promise.all(urls.slice(0, MAX_LINKS).map((u) => fetchLink(u, opts)));
  const seen = new Set(first.map((l) => l.url));
  const next: { url: string; from: number }[] = [];
  first.forEach((l, i) => {
    for (const u of l.inner ?? []) {
      if (seen.has(u) || first.length + next.length >= MAX_LINKS) continue;
      seen.add(u);
      next.push({ url: u, from: i + 1 });
    }
  });
  const second = await Promise.all(
    next.map(async ({ url, from }) => ({ ...(await fetchLink(url, { budget: opts.budget })), foundIn: from, inner: undefined })),
  );
  return [...first, ...second];
}
