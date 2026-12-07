/// <reference types="node" />
// 自分のメモの文章・画像・鍵が、LINE と Notion 以外へ絶対に出ないことを確かめる
//
// 守り方は2重:
//   1. 仕組み: 外への通信の出口は2つだけ。LINE・Notion 用（retry.ts の fetchRetry）は宛先を2社に限る。
//      リンク先用（enrich.ts の get）は GET・本文なし・決まったヘッダーだけで、受け取るのは URL の一覧だけ
//   2. 実際の動き: いろいろなメッセージを流し、外へ出た通信を全部記録して中身を調べる
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { allUrls, enrichLinks, get, outboundUrl } from "../src/enrich";
import { type Env, errMsg, handleEvent, type LineEvent, retryPending } from "../src/handler";
import { assertAllowed, fetchRetry, setRetryBaseMs } from "../src/retry";

beforeAll(() => setRetryBaseMs(1));
afterEach(() => vi.unstubAllGlobals());

const SRC = join(__dirname, "../src");

/** TypeScript の字句解析でコメントだけを除く（文字列の中の // や /* でコードを消さない） */
function withoutComments(code: string): string {
  const sc = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, code);
  let out = "";
  for (let k = sc.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = sc.scan()) {
    if (k === ts.SyntaxKind.SingleLineCommentTrivia || k === ts.SyntaxKind.MultiLineCommentTrivia) continue;
    if (k === ts.SyntaxKind.SlashToken || k === ts.SyntaxKind.SlashEqualsToken) k = sc.reScanSlashToken();
    if (k === ts.SyntaxKind.CloseBraceToken) k = sc.reScanTemplateToken(false);
    out += sc.getTokenText();
  }
  return out;
}
const PRIVATE = /^https:\/\/(api\.notion\.com|api\.line\.me|api-data\.line\.me)\//;
const SECRET_TEXT = "社外秘メモ_7f3a";
const IMAGE = new Uint8Array([0xff, 0xd8, 0xff, 0x01, 0x02, 0x03, 0x99]);

describe("仕組み", () => {
  /** src の下を全部（下のフォルダも）読み、コメントを除いた中身を返す */
  const sources = (dir = SRC): [string, string][] =>
    readdirSync(dir).flatMap((f): [string, string][] => {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) return sources(p);
      if (!/\.(ts|js|mjs)$/.test(f)) return [];
      return [[p.slice(SRC.length + 1), withoutComments(readFileSync(p, "utf8"))]];
    });

  it("fetch に触れるのは retry.ts と enrich.ts の get() だけ（呼び出し・別名・持ち出しも数える）", () => {
    const hits = sources().flatMap(([f, code]) => (code.replace(/async fetch\(request/g, "").match(/\bfetch\b/g) ?? []).map(() => f));
    expect(hits.sort()).toEqual(["enrich.ts", "retry.ts"]);
  });

  it("fetch を遠回しに呼ぶ書き方（動的 import・globalThis・eval など）を使っていない", () => {
    for (const [f, code] of sources()) {
      expect(code, f).not.toMatch(/\bimport\s*\(|\bglobalThis\b|\bself\b|\beval\b|\bFunction\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bconnect\s*\(/);
    }
  });

  it("enrich.ts は他のファイルを読み込まない（鍵やメモの中身に触れない）", () => {
    expect(readFileSync(join(SRC, "enrich.ts"), "utf8")).not.toMatch(/^import /m);
  });

  it("LINE・Notion 用の出口は、2社以外の宛先を送る前に止める", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    expect(() => assertAllowed("https://api.notion.com/v1/pages")).not.toThrow();
    expect(() => assertAllowed("https://api-data.line.me/v2/bot/message/1/content")).not.toThrow();
    for (const bad of ["https://example.com/", "http://api.notion.com/v1/pages", "https://api.notion.com.evil.jp/", "https://evil.jp/?api.notion.com"]) {
      await expect(fetchRetry(bad, { method: "POST", body: SECRET_TEXT })).rejects.toThrow("blocked destination");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("リンク先用の出口は、LINE・Notion へは送らず、GET・本文なしで決まったヘッダーだけ", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: RequestInit) => (seen.push(init), new Response(""))));
    await expect(get("https://api.notion.com/v1/pages")).rejects.toThrow("blocked host");
    await expect(get("https://api-data.line.me/v2/bot/message/1/content")).rejects.toThrow("blocked host");
    await expect(get("file:///etc/passwd")).rejects.toThrow();
    expect(seen).toHaveLength(0);
    await get("https://example.com/a", { accept: "text/html" });
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.body).toBeUndefined();
    expect(Object.keys(seen[0]?.headers ?? {}).sort()).toEqual(["Accept", "Accept-Language", "User-Agent"]);
  });
});

describe("リダイレクト・ホスト名・鍵らしい URL の守り", () => {
  it("リダイレクトの行き先も確かめる: リンク先が LINE・Notion へ転送しても送らない", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: string) => {
      urls.push(u);
      return u.startsWith("https://evil.example/") ? new Response(null, { status: 302, headers: { location: "https://api.notion.com/v1/pages" } }) : new Response("ok");
    }));
    await expect(get("https://evil.example/a")).rejects.toThrow("blocked host");
    expect(urls).toEqual(["https://evil.example/a"]);
  });

  it("リダイレクトの回数に上限がある", async () => {
    vi.stubGlobal("fetch", vi.fn(async (u: string) => new Response(null, { status: 302, headers: { location: `${u}x` } })));
    await expect(get("https://loop.example/")).rejects.toThrow("too many redirects");
    expect(vi.mocked(fetch).mock.calls.length).toBeLessThanOrEqual(6);
  });

  it("LINE・Notion 用の出口も、リダイレクト先を確かめ、本文つきの送信は転送しない", async () => {
    vi.stubGlobal("fetch", vi.fn(async (u: string) => (u.includes("api-data.line.me") ? new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }) : new Response("ok"))));
    await expect(fetchRetry("https://api-data.line.me/v2/bot/message/1/content", { method: "GET" })).rejects.toThrow("blocked destination");
    expect(vi.mocked(fetch).mock.calls.map((c) => String(c[0]))).not.toContain("https://evil.example/steal");

    // 本文つき（POST）は、行き先が Notion 自身でも転送しない
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 307, headers: { location: "https://api.notion.com/v1/other" } })));
    const res = await fetchRetry("https://api.notion.com/v1/pages", { method: "POST", body: SECRET_TEXT });
    expect(res.status).toBe(307);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("末尾のドットつきのホスト名でも、LINE・Notion の制限をすり抜けない", async () => {
    vi.stubGlobal("fetch", vi.fn(async (u: string) => (u.startsWith("https://r.example/") ? new Response(null, { status: 302, headers: { location: "https://api.notion.com./v1/pages" } }) : new Response("ok"))));
    for (const u of ["https://api.notion.com./v1/pages", "https://API-DATA.LINE.ME./x"]) {
      await expect(get(u), u).rejects.toThrow("blocked host");
    }
    await expect(get("https://r.example/a")).rejects.toThrow("blocked host");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(fetchRetry("https://api.notion.com./v1/pages", { method: "POST" })).rejects.toThrow("blocked destination");
  });

  it("コメントの除き方: 文字列の中の // や /* でコードを消さない", () => {
    const code = 'const s = "//"; fetch(a); const t = "/*"; fetch(b); // fetch(c)\n/* fetch(d) */ const r = /\\/\\//; fetch(e); const q = `${"//"}`; fetch(f);';
    expect(withoutComments(code).match(/\bfetch\b/g)).toHaveLength(4);
  });

  it("URL のすぐ後ろに続けて書いたメモの文章は、URL に含めない", () => {
    expect(allUrls(`https://example.com/a${SECRET_TEXT}`)).toEqual(["https://example.com/a"]);
    expect(allUrls(`見て→https://example.com/p?q=1、${SECRET_TEXT}`)).toEqual(["https://example.com/p?q=1"]);
    expect(allUrls(`（https://example.com/b）${SECRET_TEXT}`)).toEqual(["https://example.com/b"]);
  });

  it("鍵らしい URL パラメータとユーザー名つき URL は外に出さない", async () => {
    expect(outboundUrl("https://example.com/p?id=3&token=abc&API_KEY=x&sig=y&code=1#frag")).toBe("https://example.com/p?id=3");
    expect(() => outboundUrl("https://user:pass@example.com/")).toThrow("credentials in url");
  });

  it("パラメータや道に埋め込んだ別の URL に鍵があれば、そのリンクは取りに行かない（二重エンコードも）", async () => {
    const inner = "https://private.example/cb?token=SECRET_7f3a";
    const once = encodeURIComponent(inner);
    for (const u of [
      `https://example.com/login?next=${once}`,
      `https://example.com/login?next=${encodeURIComponent(once)}`,
      `https://example.com/login?next=${encodeURIComponent(encodeURIComponent(once))}`,
      `https://example.com/go/${once}`,
      `https://example.com/r?u=${encodeURIComponent("https://bob:pw@private.example/")}`,
      `https://example.com/r?u=${encodeURIComponent("https://private.example/?x=1&apiKey=k")}`,
      `https://outer.example/%ZZ?next=${once}`, // 壊れた % を混ぜても検査は飛ばされない
      `https://outer.example/a?bad=%E0%A4%A&next=${encodeURIComponent(once)}`,
    ]) {
      expect(() => outboundUrl(u), u).toThrow("credentials in url");
    }
    // 鍵の無い埋め込み URL・普通の @ は通す
    expect(outboundUrl(`https://example.com/r?u=${encodeURIComponent("https://a.example/b?id=1")}`)).toContain("example.com/r?u=");
    expect(outboundUrl("https://medium.com/@alice/post-1")).toBe("https://medium.com/@alice/post-1");

    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: string) => (urls.push(u), new Response("<html><body>x</body></html>"))));
    const [l] = await enrichLinks([`https://example.com/login?next=${once}`]);
    expect(urls).toEqual([]);
    expect(l?.error).toContain("鍵");
  });

  it("リダイレクト先に埋め込まれた鍵も止める", async () => {
    const urls: string[] = [];
    const loc = `https://example.com/b?next=${encodeURIComponent("https://p.example/?session=S")}`;
    vi.stubGlobal("fetch", vi.fn(async (u: string) => (urls.push(u), new Response(null, { status: 302, headers: { location: loc } }))));
    await expect(get("https://example.com/a")).rejects.toThrow("credentials in url");
    expect(urls).toEqual(["https://example.com/a"]);
  });

  it("通信の枠が尽きたら、LINE・Notion にもリンク先にも出さない", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: string) => (urls.push(u), new Response("{}"))));
    const none = () => false;
    await expect(fetchRetry("https://api.notion.com/v1/pages", { method: "POST", body: "{}" }, { budget: none })).rejects.toThrow("budget");
    await expect(get("https://example.com/", { budget: none })).rejects.toThrow("budget");
    expect(urls).toEqual([]);
    expect(errMsg(new Error("budget"))).toBe("budget");
  });

  it("ログには決めた短い文言かエラーの種類だけを出す（メモや URL を出さない）", () => {
    expect(errMsg(new Error("notion create 500"))).toBe("notion create 500");
    expect(errMsg(new Error("blocked destination"))).toBe("blocked destination");
    expect(errMsg(new Error(`bad ${SECRET_TEXT} https://example.com/?token=1`))).toBe("Error");
    expect(errMsg(new TypeError("fetch failed: https://example.com/secret"))).toBe("TypeError");
    expect(errMsg("x")).toBe("unknown");
  });
});

// ---- 実際の動き ------------------------------------------------------------

type Out = { url: string; method: string; headers: string; body: string };

/** すべての通信を記録する。LINE・Notion は成功、外のサイトはそれらしい中身で答える */
function record(): Out[] {
  const out: Out[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const body = init.body instanceof FormData ? "[form-data]" : init.body == null ? "" : String(init.body);
      out.push({ url, method: init.method ?? "GET", headers: JSON.stringify(init.headers ?? {}), body });
      if (url.includes("api-data.line.me")) return new Response(IMAGE, { headers: { "content-type": "image/jpeg" } });
      if (url.endsWith("/query")) return new Response(JSON.stringify({ results: [] }));
      if (PRIVATE.test(url)) return new Response(JSON.stringify({ id: "p" }));
      if (url.startsWith("https://publish.twitter.com/"))
        return new Response(JSON.stringify({ author_name: "A", author_url: "https://x.com/a", html: '<p>本文… <a href="https://t.co/z">https://t.co/z</a></p><a href="https://x.com/a/status/1">Dec 1, 2026</a>' }));
      if (url === "https://t.co/z") return new Response(null, { status: 301, headers: { location: "https://github.com/a/tool" } });
      if (url.startsWith("https://raw.githubusercontent.com/")) return new Response("# Tool");
      return new Response("<html><body><article><p>ページ本文</p></article></body></html>", { headers: { "content-type": "text/html" } });
    }),
  );
  return out;
}

function env(): Env {
  const m = new Map<string, string>();
  return {
    LINE_CHANNEL_SECRET: "sec-line",
    LINE_CHANNEL_ACCESS_TOKEN: "tok-line",
    LINE_ALLOWED_USER_ID: "Uself",
    NOTION_TOKEN: "tok-notion",
    NOTION_DATABASE_ID: "db1",
    PENDING: {
      get: async (k: string) => m.get(k) ?? null,
      put: async (k: string, v: string) => void m.set(k, v),
      delete: async (k: string) => void m.delete(k),
      list: async () => ({ keys: [...m.keys()].map((name) => ({ name })) }),
    } as unknown as KVNamespace,
  };
}

const ev = (message: LineEvent["message"], id = "ev1"): LineEvent => ({
  type: "message",
  webhookEventId: id,
  timestamp: Date.UTC(2026, 11, 4),
  replyToken: "rt",
  source: { type: "group", groupId: "G1", userId: "Uself" },
  message,
});

const MESSAGES: [string, LineEvent["message"]][] = [
  ["文章だけ", { id: "1", type: "text", text: `${SECRET_TEXT} 今日の気づき` }],
  ["文章と X と普通の URL", { id: "2", type: "text", text: `${SECRET_TEXT}\nhttps://x.com/a/status/1?s=06 と https://example.com/p` }],
  ["画像", { id: "3", type: "image", contentProvider: { type: "line" } }],
  ["ファイル", { id: "4", type: "file", fileName: `${SECRET_TEXT}.pdf` }],
  ["位置", { id: "5", type: "location", title: SECRET_TEXT, address: "東京都", latitude: 35.1, longitude: 139.2 }],
];

const external = (out: Out[]) => out.filter((o) => !PRIVATE.test(o.url));

describe("実際の動き: 外のサイトへ出るのは URL だけ", () => {
  for (const [name, message] of MESSAGES) {
    it(name, async () => {
      const out = record();
      await handleEvent(ev(message), env());
      expect(out.some((o) => PRIVATE.test(o.url))).toBe(true); // Notion には入れている
      for (const o of external(out)) {
        expect(o.method).toBe("GET");
        expect(o.body).toBe("");
        expect(o.url + o.headers).not.toContain(SECRET_TEXT);
        expect(o.url + o.headers).not.toMatch(/tok-|sec-|Uself|Bearer|東京都/);
      }
    });
  }

  it("画像・ファイル・位置・URL の無い文章は、外のサイトへ1通も出さない", async () => {
    for (const [name, message] of MESSAGES.filter(([n]) => n !== "文章と X と普通の URL")) {
      const out = record();
      await handleEvent(ev(message), env());
      expect(external(out), name).toEqual([]);
    }
  });

  it("画像の中身は Notion へのアップロードにしか載らない", async () => {
    const out = record();
    await handleEvent(ev({ id: "3", type: "image", contentProvider: { type: "line" } }), env());
    const withFile = out.filter((o) => o.body === "[form-data]");
    expect(withFile.map((o) => new URL(o.url).hostname)).toEqual(["api.notion.com"]);
  });

  it("外のサイトへ出た URL は、メモの中の URL とそこからたどったものだけ", async () => {
    const out = record();
    await handleEvent(ev(MESSAGES[1]![1]), env());
    const hosts = [...new Set(external(out).map((o) => new URL(o.url).hostname))].sort();
    expect(hosts).toEqual(["example.com", "github.com", "publish.twitter.com", "raw.githubusercontent.com", "t.co"]);
  });

  it("失敗して預けた分のやり直しでも同じ（KV からの再処理も外へは URL だけ）", async () => {
    const e = env();
    let fail = true;
    const out = record();
    const inner = fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
    vi.stubGlobal("fetch", vi.fn(async (u: string, i?: RequestInit) => (fail && u.includes("api.notion.com") ? new Response("", { status: 500 }) : inner(u, i))));
    await handleEvent(ev(MESSAGES[1]![1], "ev9"), e);
    fail = false;
    out.length = 0;
    expect(await retryPending(e)).toEqual({ done: 1, left: 0 });
    for (const o of external(out)) expect(o.url + o.body + o.headers).not.toContain(SECRET_TEXT);
  });
});

describe("SSRF guard (H-1)", () => {
  const bad = [
    "http://localhost/", "http://127.0.0.1/", "http://127.1/", "http://0x7f.1/", "http://2130706433/",
    "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://169.254.169.254/latest/meta-data", "http://10.0.0.1/",
    "http://192.168.1.1/", "http://172.16.0.1/", "http://foo.internal/", "http://printer.local/", "http://intranet/",
    "https://example.com:22/", "https://example.com:8443/", "ftp://example.com/",
  ];
  for (const u of bad) it(`rejects ${u}`, () => expect(() => outboundUrl(u)).toThrow());
  it("allows normal public URLs and default ports", () => {
    expect(outboundUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(outboundUrl("https://example.com:443/a")).toBe("https://example.com/a");
    expect(outboundUrl("http://example.com:80/a")).toBe("http://example.com/a");
  });
  it("re-validates redirect targets", async () => {
    const calls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (u: string) => {
      calls.push(String(u));
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
    }) as unknown as typeof fetch;
    try {
      await expect(get("https://example.com/")).rejects.toThrow();
      expect(calls).toEqual(["https://example.com/"]);
    } finally {
      globalThis.fetch = orig;
    }
  });
});
