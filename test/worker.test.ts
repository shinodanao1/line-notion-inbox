import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type Env,
  handleEvent,
  handleEvents,
  isAllowed,
  type LineEvent,
  PUSH_STUCK,
  REPLY_FAILED,
  REPLY_QUEUED,
  retryPending,
  titleOf,
} from "../src/handler";
import worker from "../src/index";
import { verifySignature } from "../src/line";
import { buildPage, chunks } from "../src/notion";
import { setRetryBaseMs } from "../src/retry";
import { Budget } from "../src/budget";
import { allUrls, bodyText, cleanUrl, fetchLink, githubRepo, metaFrom, shortTitle, tidyReadme, xStatusId } from "../src/enrich";

beforeAll(() => setRetryBaseMs(1));

/** Workers KV の代わり。metadata・expiration・cursor（pageSize 件ずつ）も本物と同じ形で返す */
class FakeKV {
  m = new Map<string, string>();
  meta = new Map<string, unknown>();
  exp = new Map<string, number>();
  failPut = false;
  pageSize = 1000;
  async get(k: string) {
    return this.m.get(k) ?? null;
  }
  async put(k: string, v: string, o: { expiration?: number; expirationTtl?: number; metadata?: unknown } = {}) {
    if (this.failPut) throw new Error("kv down");
    if (o.expirationTtl !== undefined) throw new Error("use a fixed expiration");
    if (o.expiration !== undefined && o.expiration * 1000 < Date.now() + 60_000 - 5_000) throw new Error("expiration too soon");
    this.m.set(k, v);
    this.meta.set(k, o.metadata);
    if (o.expiration !== undefined) this.exp.set(k, o.expiration);
  }
  async delete(k: string) {
    this.m.delete(k);
    this.meta.delete(k);
    this.exp.delete(k);
  }
  async list({ prefix, cursor }: { prefix: string; cursor?: string }) {
    const all = [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
    const from = cursor ? Number(cursor) : 0;
    const keys = all.slice(from, from + this.pageSize).map((name) => ({ name, metadata: this.meta.get(name) }));
    const done = from + this.pageSize >= all.length;
    return { keys, list_complete: done, cursor: done ? undefined : String(from + this.pageSize) };
  }
}

function makeEnv(): Env & { kv: FakeKV } {
  const kv = new FakeKV();
  return {
    LINE_CHANNEL_SECRET: "test-secret",
    LINE_CHANNEL_ACCESS_TOKEN: "test-token",
    LINE_ALLOWED_USER_ID: "Uself",
    NOTION_TOKEN: "test-notion",
    NOTION_DATABASE_ID: "db1",
    PENDING: kv as unknown as KVNamespace,
    kv,
  };
}

async function sign(body: string, secret = "test-secret"): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return btoa(String.fromCharCode(...mac));
}

function textEvent(over: Partial<LineEvent> = {}): LineEvent {
  return {
    type: "message",
    webhookEventId: "ev1",
    timestamp: Date.UTC(2026, 11, 2, 3, 0, 0),
    replyToken: "rt1",
    source: { type: "user", userId: "Uself" },
    message: { id: "m1", type: "text", text: "あとで読む\nhttps://example.com/a?b=1 メモ" },
    ...over,
  };
}

type Call = { url: string; body: unknown };

const isApi = (url: string) => /^https:\/\/(api\.notion\.com|api\.line\.me|api-data\.line\.me)\//.test(url);

/** LINE・Notion への呼び出しだけ calls に残す。リンク先（外のサイト）は external で答える */
function mockFetch(
  handler: (url: string, n: number) => Response | Promise<Response>,
  external: (url: string) => Response | Promise<Response> = () => new Response("not found", { status: 404 }),
) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!isApi(url)) return external(url);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      calls.push({ url, body });
      return handler(url, calls.length);
    }),
  );
  return calls;
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const notionOk = (url: string) => (url.endsWith("/query") ? json({ results: [] }) : json({ id: "p" }));
const textOf = (b: any) => b[b.type].rich_text.map((r: any) => r.text.content).join("");
const replies = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/reply")).map((c) => (c.body as any).messages[0].text);

afterEach(() => vi.unstubAllGlobals());

describe("署名", () => {
  it("正しい署名だけ通す", async () => {
    const body = '{"events":[]}';
    expect(await verifySignature(body, await sign(body), "test-secret")).toBe(true);
    expect(await verifySignature(body, await sign(body, "other"), "test-secret")).toBe(false);
    expect(await verifySignature(body + " ", await sign(body), "test-secret")).toBe(false);
    expect(await verifySignature(body, null, "test-secret")).toBe(false);
    expect(await verifySignature(body, await sign(body), "")).toBe(false);
  });
});

describe("受け取る相手", () => {
  it("送り主が自分なら、1対1でもグループでも受け取る", () => {
    expect(isAllowed(textEvent(), "Uself")).toBe(true);
    expect(isAllowed(textEvent({ source: { type: "group", groupId: "C1", userId: "Uself" } }), "Uself")).toBe(true);
    expect(isAllowed(textEvent({ source: { type: "room", roomId: "R1", userId: "Uself" } }), "Uself")).toBe(true);
  });
  it("他人・送り主不明・メッセージ以外は受け取らない", () => {
    expect(isAllowed(textEvent({ source: { type: "user", userId: "Uother" } }), "Uself")).toBe(false);
    expect(isAllowed(textEvent({ source: { type: "group", groupId: "C1", userId: "Uother" } }), "Uself")).toBe(false);
    expect(isAllowed(textEvent({ source: { type: "group", groupId: "C1" } }), "Uself")).toBe(false);
    expect(isAllowed(textEvent({ type: "join", source: { type: "group", groupId: "C1" } }), "Uself")).toBe(false);
    expect(isAllowed(textEvent({ type: "follow" }), "Uself")).toBe(false);
    expect(isAllowed(textEvent(), "")).toBe(false);
  });
});

describe("Worker の入口", () => {
  const ctx = () => {
    const tasks: Promise<unknown>[] = [];
    return { tasks, ctx: { waitUntil: (p: Promise<unknown>) => tasks.push(p), passThroughOnException() {} } as unknown as ExecutionContext };
  };
  const post = async (body: string, sig?: string) =>
    new Request("https://x/webhook", { method: "POST", body, headers: { "x-line-signature": sig ?? (await sign(body)) } });

  it("署名が違えば 401 で、何も送らない", async () => {
    const calls = mockFetch(() => json({}));
    const { ctx: c } = ctx();
    const res = await worker.fetch(await post(JSON.stringify({ events: [textEvent()] }), "bad"), makeEnv(), c);
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("/webhook 以外は 404", async () => {
    const { ctx: c } = ctx();
    const res = await worker.fetch(new Request("https://x/", { method: "POST" }), makeEnv(), c);
    expect(res.status).toBe(404);
  });

  it("グループのメッセージも保存し、成功したら返信しない", async () => {
    const calls = mockFetch(notionOk);
    const ev = textEvent({ source: { type: "group", groupId: "C1", userId: "Uself" } });
    const { ctx: c, tasks } = ctx();
    const res = await worker.fetch(await post(JSON.stringify({ destination: "x", events: [ev] })), makeEnv(), c);
    expect(res.status).toBe(200);
    await Promise.all(tasks);
    expect(calls.map((x) => x.url)).toEqual([
      "https://api.notion.com/v1/databases/db1/query",
      "https://api.notion.com/v1/pages",
    ]);
  });

  it.each([
    ["", "短い記事の本文"],
    ['<meta name="description" content="   ">', "短い記事の本文"],
    ['<meta name="description" content="記事の説明">', "記事の説明"],
  ])("短い記事は説明がないときも本文を保存する: %s", async (meta, expected) => {
    const html = `<html><head>${meta}</head><body><article>短い記事の本文</article></body></html>`;
    const calls = mockFetch(notionOk, () => new Response(html, { headers: { "content-type": "text/html" } }));
    const { ctx: c, tasks } = ctx();
    const res = await worker.fetch(await post(JSON.stringify({ events: [textEvent()] })), makeEnv(), c);
    expect(res.status).toBe(200);
    await Promise.all(tasks);
    const page = calls.find((call) => call.url.endsWith("/pages"))?.body;
    expect(page).toMatchObject({
      children: expect.arrayContaining([expect.objectContaining({
        quote: { rich_text: [{ type: "text", text: { content: expected } }] },
      })]),
    });
  });

  it.each([1, 2])("リンク先の文字数上限まで残り%d単位なら、絵文字を丸ごと外すか残す", async (room) => {
    const prefix = (n: number) => "あ".repeat(n - room);
    const input = (n: number) => prefix(n) + "😀続き";
    const expected = (n: number) => prefix(n) + (room === 1 ? "…" : "😀…");
    const html = `<head><title>${input(300)}</title><meta name="author" content="${input(200)}"></head><article>${input(6000)}</article>`;
    const calls = mockFetch(notionOk, () => new Response(html, { headers: { "content-type": "text/html" } }));
    expect(await fetchLink("https://example.com/a")).toMatchObject({
      title: expected(300), author: expected(200), text: expected(6000),
    });
    expect(shortTitle(input(60), 60)).toBe(expected(60));

    const { ctx: c, tasks } = ctx();
    const res = await worker.fetch(await post(JSON.stringify({ events: [textEvent()] })), makeEnv(), c);
    expect(res.status).toBe(200);
    await Promise.all(tasks);
    const page = calls.find((call) => call.url.endsWith("/pages"))?.body as any;
    expect(page.children.filter((b: any) => b.type === "quote").map(textOf).join("")).toBe(expected(6000));
    expect(page.children.map(textOf).join("\n")).toContain(`サイト: ${expected(200)}\n`);
  });

  it("疎通確認（events が空）は 200 で何もしない", async () => {
    const calls = mockFetch(() => json({}));
    const { ctx: c, tasks } = ctx();
    const res = await worker.fetch(await post(JSON.stringify({ destination: "x", events: [] })), makeEnv(), c);
    await Promise.all(tasks);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(0);
  });
});

describe("保存", () => {
  it("テキストはタイトル・URL・本文を入れる。返信はしない", async () => {
    const calls = mockFetch(notionOk);
    await handleEvent(textEvent(), makeEnv());
    const page = calls[1]?.body as { properties: Record<string, any> };
    expect(page.properties.タイトル.title[0].text.content).toBe("あとで読む");
    expect(page.properties.URL.url).toBe("https://example.com/a?b=1");
    expect(page.properties.状態.select.name).toBe("未整理");
    expect(page.properties.イベントID.rich_text[0].text.content).toBe("ev1");
    expect(replies(calls)).toEqual([]);
  });

  it("一時的な失敗（503 や 429）は、その場でやり直して成功させる", async () => {
    let firstQuery = true;
    const calls = mockFetch((url) => {
      if (url.endsWith("/query") && firstQuery) {
        firstQuery = false;
        return json({}, 503);
      }
      if (url.endsWith("/pages") && calls.filter((c) => c.url.endsWith("/pages")).length === 1) return json({}, 429);
      return notionOk(url);
    });
    const env = makeEnv();
    await handleEvent(textEvent(), env);
    expect(calls.filter((c) => c.url.endsWith("/pages"))).toHaveLength(2);
    expect(replies(calls)).toEqual([]);
    expect(env.kv.m.size).toBe(0);
  });

  it("通信が切れても、やり直して成功させる", async () => {
    let broke = false;
    const calls = mockFetch((url) => {
      if (!broke) {
        broke = true;
        throw new TypeError("network");
      }
      return notionOk(url);
    });
    await handleEvent(textEvent(), makeEnv());
    expect(calls.some((c) => c.url.endsWith("/pages"))).toBe(true);
    expect(replies(calls)).toEqual([]);
  });

  it("同じイベントが再送されても二重に作らない", async () => {
    const calls = mockFetch((url) => (url.endsWith("/query") ? json({ results: [{}] }) : json({ id: "p" })));
    await handleEvent(textEvent(), makeEnv());
    expect(calls.map((x) => x.url)).not.toContain("https://api.notion.com/v1/pages");
  });

  it("やり直しても入らなければ KV に預け、そのことだけ返信する（返信トークンは預けない）", async () => {
    const calls = mockFetch((url) => (url.includes("notion") ? json({}, 500) : json({})));
    const env = makeEnv();
    await handleEvent(textEvent(), env);
    expect(replies(calls)).toEqual([REPLY_QUEUED]);
    const saved = JSON.parse(env.kv.m.get("pending:ev1") ?? "{}");
    expect(saved.event.webhookEventId).toBe("ev1");
    expect(saved.event.replyToken).toBeUndefined();
  });

  it("鍵が違うなど（401）はやり直さず、すぐ預ける", async () => {
    const calls = mockFetch((url) => (url.includes("notion") ? json({}, 401) : json({})));
    const env = makeEnv();
    await handleEvent(textEvent(), env);
    expect(calls.filter((c) => c.url.includes("notion"))).toHaveLength(1);
    expect(env.kv.m.has("pending:ev1")).toBe(true);
  });

  it("KV にも預けられなければ、送り直してと返信する", async () => {
    const calls = mockFetch((url) => (url.includes("notion") ? json({}, 500) : json({})));
    const env = makeEnv();
    env.kv.failPut = true;
    await handleEvent(textEvent(), env);
    expect(replies(calls)).toEqual([REPLY_FAILED]);
  });

  it("返信まで失敗しても、例外で落ちない", async () => {
    mockFetch(() => {
      throw new TypeError("network");
    });
    const env = makeEnv();
    env.kv.failPut = true;
    await expect(handleEvent(textEvent(), env)).resolves.toBe("failed");
  });

  it("他人からのメッセージは何もしない", async () => {
    const calls = mockFetch(() => json({}));
    await handleEvent(textEvent({ source: { type: "user", userId: "Uother" } }), makeEnv());
    expect(calls).toHaveLength(0);
  });

  it("スタンプは保存も返信もしない", async () => {
    const calls = mockFetch(() => json({}));
    await handleEvent(textEvent({ message: { id: "m", type: "sticker" } }), makeEnv());
    expect(calls).toHaveLength(0);
  });

  it("画像は LINE から取って Notion に上げ、添付と画像ブロックに入れる", async () => {
    const calls = mockFetch((url) => {
      if (url.includes("api-data.line.me")) return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
      if (url.endsWith("/file_uploads")) return json({ id: "fu1" });
      return notionOk(url);
    });
    await handleEvent(textEvent({ message: { id: "m9", type: "image", contentProvider: { type: "line" } } }), makeEnv());
    const page = calls.find((x) => x.url.endsWith("/pages"))?.body as any;
    expect(page.properties.添付.files[0].file_upload.id).toBe("fu1");
    expect(page.children.at(-1).type).toBe("image");
    expect(page.properties.種類.select.name).toBe("画像");
  });

  it("画像が取れなければ、空のまま保存せず預ける", async () => {
    const calls = mockFetch((url) => (url.includes("api-data.line.me") ? json({}, 500) : notionOk(url)));
    const env = makeEnv();
    await handleEvent(textEvent({ message: { id: "m9", type: "image", contentProvider: { type: "line" } } }), env);
    expect(calls.some((c) => c.url.endsWith("/pages"))).toBe(false);
    expect(env.kv.m.has("pending:ev1")).toBe(true);
  });
});

describe("定期のやり直し", () => {
  const pending = (env: ReturnType<typeof makeEnv>, id: string, firstFailedAt: number, notified = false) => {
    const { replyToken: _r, ...event } = textEvent({ webhookEventId: id });
    env.kv.m.set(`pending:${id}`, JSON.stringify({ event, firstFailedAt, attempts: 1, notified }));
  };

  it("通知が必要な回も、試行回数と通知済みを同じキーに1回だけ書く", async () => {
    const env = makeEnv();
    const now = Date.now();
    pending(env, "old", now - 25 * 3600_000);
    const put = vi.spyOn(env.kv, "put");
    const calls = mockFetch((url) => url.includes("notion") ? json({}, 401) : json({}));
    const tasks: Promise<unknown>[] = [];
    await worker.scheduled({} as ScheduledController, env, {
      waitUntil: (p: Promise<unknown>) => tasks.push(p),
    } as unknown as ExecutionContext);
    await Promise.all(tasks);
    expect(put).toHaveBeenCalledTimes(1);
    expect(JSON.parse(env.kv.m.get("pending:old")!)).toMatchObject({ attempts: 2, notified: true });
    expect(env.kv.meta.get("pending:old")).toMatchObject({ n: 1 });
    await retryPending(env, now + 1800_000);
    expect(calls.filter((c) => c.url.endsWith("/push"))).toHaveLength(1);
  });

  it("受理後に通信が切れたプッシュは同じキーで再試行し、受理済み409ならそこで止める", async () => {
    const env = makeEnv();
    const now = Date.now();
    pending(env, "old", now - 25 * 3600_000);
    const keys: (string | null)[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!url.endsWith("/push")) return json({}, 401);
      keys.push(new Headers(init.headers).get("X-Line-Retry-Key"));
      if (keys.length === 1) throw new TypeError("network");
      return new Response(null, { status: 409, headers: { "x-line-accepted-request-id": "accepted" } });
    });
    await retryPending(env, now);
    await retryPending(env, now + 1800_000);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(keys[1]).toBe(keys[0]);
    expect(env.kv.meta.get("pending:old")).toMatchObject({ n: 1 });
  });

  it("受理の証拠のない409や429では通知済みにしない。同じ対象だけ次回も同じキーを使う", async () => {
    const env = makeEnv();
    const now = Date.now();
    pending(env, "old", now - 25 * 3600_000);
    const keys: (string | null)[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!url.endsWith("/push")) return json({}, 401);
      keys.push(new Headers(init.headers).get("X-Line-Retry-Key"));
      return json({}, [409, 429, 200][keys.length - 1]);
    });
    await retryPending(env, now);
    expect(env.kv.meta.get("pending:old")).not.toHaveProperty("n");
    await retryPending(env, now + 1800_000);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    pending(env, "another", now - 26 * 3600_000);
    await retryPending(env, now + 3600_000);
    expect(keys).toHaveLength(3);
    expect(keys[2]).not.toBe(keys[0]);
    expect(env.kv.meta.get("pending:old")).toMatchObject({ n: 1 });
  });

  it("プッシュ成功後のKV障害でも次回は同じキー。500の再送も同じキーを使う", async () => {
    const env = makeEnv();
    const now = Date.now();
    pending(env, "old", now - 25 * 3600_000);
    const keys: (string | null)[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!url.endsWith("/push")) return json({}, 401);
      keys.push(new Headers(init.headers).get("X-Line-Retry-Key"));
      if (keys.length === 1) return json({}, 500);
      if (keys.length === 2) return json({});
      return new Response(null, { status: 409, headers: { "x-line-accepted-request-id": "accepted" } });
    });
    env.kv.failPut = true;
    await retryPending(env, now);
    env.kv.failPut = false;
    await retryPending(env, now + 1800_000);
    await retryPending(env, now + 3600_000);
    expect(keys).toHaveLength(3);
    expect(keys[0]).toBeTruthy();
    expect(new Set(keys).size).toBe(1);
    expect(env.kv.meta.get("pending:old")).toMatchObject({ n: 1 });
  });

  it("応答メッセージにはプッシュ専用のキーを付けない", async () => {
    const headers: Headers[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!url.endsWith("/reply")) return json({}, 401);
      headers.push(new Headers(init.headers));
      return json({});
    });
    await handleEvent(textEvent(), makeEnv());
    expect(headers).toHaveLength(1);
    expect(headers[0]?.has("X-Line-Retry-Key")).toBe(false);
  });

  it("入れば KV から消す。知らせは送らない", async () => {
    const calls = mockFetch(notionOk);
    const env = makeEnv();
    pending(env, "a", Date.now());
    expect(await retryPending(env)).toEqual({ done: 1, left: 0 });
    expect(env.kv.m.size).toBe(0);
    expect(calls.some((c) => c.url.endsWith("/push"))).toBe(false);
  });

  it("24時間たっても入らなければ、1回だけプッシュで知らせる", async () => {
    const calls = mockFetch((url) => (url.includes("notion") ? json({}, 500) : json({})));
    const env = makeEnv();
    const now = Date.now();
    pending(env, "old", now - 25 * 3600_000);
    pending(env, "new", now - 3600_000);
    await retryPending(env, now);
    const pushes = calls.filter((c) => c.url.endsWith("/push"));
    expect(pushes).toHaveLength(1);
    expect((pushes[0]?.body as any).messages[0].text).toBe(PUSH_STUCK(1));
    expect((pushes[0]?.body as any).to).toBe("Uself");

    await retryPending(env, now + 1800_000); // 次の回はもう知らせない
    expect(calls.filter((c) => c.url.endsWith("/push"))).toHaveLength(1);
    expect(env.kv.m.size).toBe(2);
  });
});

describe("小物", () => {
  it("URL を拾う", () => {
    expect(allUrls("見る https://x.com/a/status/1?s=20 あと")).toEqual(["https://x.com/a/status/1?s=20"]);
    expect(allUrls("「https://a.jp/b」")).toEqual(["https://a.jp/b"]);
    expect(allUrls("なし")).toEqual([]);
  });

  it("長い本文は2000文字ずつに分ける", () => {
    expect(chunks("a".repeat(4500)).map((c) => c.length)).toEqual([2000, 2000, 500]);
    const page = buildPage("db", { title: "t", text: "a".repeat(4001), kind: "テキスト", eventId: "e", receivedAt: "2026-12-02T00:00:00.000Z" }) as any;
    expect(page.children).toHaveLength(3);
  });
});

describe("Notion の本文分割", () => {
  it("空文字ではブロックを増やさない", () => {
    expect(chunks("")).toEqual([]);
  });

  it("ペアが収まらない長さや不正な上限は拒否する", () => {
    for (const size of [-1, 0, 1, 2.5, NaN, Infinity, 2001]) {
      expect(() => chunks("🙂", size)).toThrow(RangeError);
    }
  });

  it("通常のメモとリンクから作るタイトルでも100単位をまたぐ絵文字を残さない", () => {
    const prefix = "あ".repeat(99);
    const title = prefix + "🙂";
    const url = "https://example.com/";
    expect(titleOf(title, [])).toBe(prefix);
    expect(titleOf(url, [{ url, source: "Web", title }])).toBe(prefix);
    expect(titleOf("あ".repeat(98) + "🙂続き", [])).toBe("あ".repeat(98) + "🙂");
  });

  it("Notion のタイトル・URL・リンク見出し・出典の切り詰めもペアを分断しない", () => {
    const url = "https://example.com/".padEnd(1999, "a");
    const label = "出典: Web\nURL: ";
    const link = "https://example.com/".padEnd(1999 - label.length, "b");
    const page = buildPage("db", {
      title: "字".repeat(99) + "🙂", text: "", url: url + "🙂", kind: "テキスト",
      eventId: "e", receivedAt: "2026-12-02T00:00:00.000Z",
      links: [{ url: link + "🙂", source: "Web", title: "字".repeat(196) + "🙂" }],
    });
    expect(page).toMatchObject({
      properties: { タイトル: { title: [{ text: { content: "字".repeat(99) } }] }, URL: { url } },
      children: [
        expect.anything(),
        expect.anything(),
        { heading_3: { rich_text: [{ text: { content: "1. " + "字".repeat(196) } }] } },
        { paragraph: { rich_text: [{ text: { content: label + link } }] } },
      ],
    });
  });

  it("絵文字が境界をまたぐときだけ次の要素へ送る", () => {
    const prefix = "a".repeat(1999);
    expect(chunks(prefix + "🙂")).toEqual([prefix, "🙂"]);
    const exact = "a".repeat(1998) + "🙂";
    expect(chunks(exact + "次")).toEqual([exact, "次"]);
  });

  it("日本語と絵文字が何度も境界をまたいでも、各要素は単独で有効な文字列になる", () => {
    const input = "あ🙂".repeat(2001);
    const parts = chunks(input);
    expect(parts.join("")).toBe(input);
    for (const part of parts) {
      expect(part.length).toBeGreaterThan(0);
      expect(part.length).toBeLessThanOrEqual(2000);
      expect(part).not.toMatch(/[\uD800-\uDFFF]/u);
    }
    expect(chunks("あ🙂い", 2)).toEqual(["あ", "🙂", "い"]);
  });

  it("メモ本文とリンク先の引用の両方で絵文字を分断しない", () => {
    const prefix = "字".repeat(1999);
    const text = prefix + "🙂";
    const page = buildPage("db", {
      title: "見本", text, kind: "テキスト", eventId: "e", receivedAt: "2026-12-02T00:00:00.000Z",
      links: [{ url: "https://example.com/", source: "Web", text }],
    }) as { children: unknown[] };
    const content = (value: string) => ({ rich_text: [{ type: "text", text: { content: value } }] });
    for (const type of ["paragraph", "quote"]) {
      expect(page.children).toEqual(expect.arrayContaining([
        expect.objectContaining({ type, [type]: content(prefix) }),
        expect.objectContaining({ type, [type]: content("🙂") }),
      ]));
    }
  });
});

describe("リンク先の中身", () => {
  const oembed = {
    url: "https://x.com/alice/status/123",
    author_name: "Alice",
    author_url: "https://x.com/alice",
    html: '<blockquote class="twitter-tweet"><p lang="ja" dir="ltr">Claude の使い方&amp;コツ<br>2行目 <a href="https://t.co/x">https://t.co/x</a></p>&mdash; Alice (@alice) <a href="https://x.com/alice/status/123?ref_src=twsrc%5Etfw">November 25, 2026</a></blockquote>',
  };

  it.each(["<article>", ""])("本文の読み取り上限でも絵文字を半分だけ残さない: %s", (tag) => {
    const prefix = "a".repeat(119_999 - tag.length);
    if (tag) expect(bodyText("前" + tag + prefix + "😀")).toBe(prefix);
    expect(bodyText(tag + prefix + "😀")).toBe(prefix);
  });

  it("X の URL だけのメモは、投稿の本文を取ってタイトルと本文に入れる", async () => {
    const seen: string[] = [];
    const calls = mockFetch(notionOk, (url) => {
      seen.push(url);
      return url.startsWith("https://t.co/") ? new Response(null, { status: 404 }) : json(oembed);
    });
    await handleEvent(textEvent({ message: { id: "m1", type: "text", text: "https://x.com/alice/status/123?a=zz&s=06" } }), makeEnv());
    expect(seen[0]).toContain("publish.twitter.com/oembed?url=https%3A%2F%2Ftwitter.com%2Fi%2Fstatus%2F123");
    expect(seen.slice(1)).toEqual(["https://t.co/x"]); // 投稿の中のリンクの行き先を見るだけ
    const page = calls[1]?.body as any;
    expect(page.properties.タイトル.title[0].text.content).toBe("@alice: Claude の使い方&コツ");
    expect(page.properties.URL.url).toBe("https://x.com/alice/status/123");
    const blocks = page.children.map((b: any) => `${b.type}:${textOf(b)}`);
    expect(blocks).toContain("heading_2:リンク先");
    expect(blocks).toContain("heading_3:1. X の投稿（Alice @alice）");
    expect(blocks).toContain("quote:Claude の使い方&コツ\n2行目");
    expect(blocks.some((b: string) => b.includes("日付: November 25, 2026") && b.includes("URL: https://x.com/alice/status/123"))).toBe(true);
    expect(replies(calls)).toEqual([]);
  });

  it("投稿の中のリンク（t.co）をたどり、GitHub なら README を入れる", async () => {
    const seen: string[] = [];
    const calls = mockFetch(notionOk, (url) => {
      seen.push(url);
      if (url.startsWith("https://publish.twitter.com/")) return json(oembed);
      if (url === "https://t.co/x") return new Response(null, { status: 301, headers: { location: "https://github.com/alice/tool?utm_source=x" } });
      if (url === "https://raw.githubusercontent.com/alice/tool/HEAD/README.md")
        return new Response('# Tool\n\n[![ci](https://b/x.svg)](https://ci)\n<p align="center"><img src="a.png"></p>\n使い方: tool run');
      if (url === "https://github.com/alice/tool")
        return new Response('<meta property="og:title" content="GitHub - alice/tool: 便利な道具">', { headers: { "content-type": "text/html" } });
      return new Response("", { status: 404 });
    });
    await handleEvent(textEvent({ message: { id: "m1", type: "text", text: "https://x.com/alice/status/123" } }), makeEnv());
    const blocks = (calls[1]?.body as any).children.map((b: any) => `${b.type}:${textOf(b)}`);
    expect(blocks).toContain("heading_3:2. alice/tool: 便利な道具");
    expect(blocks.some((b: string) => b.includes("出典: GitHub") && b.includes("1. の投稿の中のリンク"))).toBe(true);
    expect(blocks).toContain("quote:# README\n\n# Tool\n\n使い方: tool run");
  });

  it("本文が途中で切れていても、第三者のサービスには取りに行かない", async () => {
    const cutOembed = { ...oembed, html: oembed.html.replace("2行目 <a", "2行目…<a") };
    const seen: string[] = [];
    mockFetch(notionOk, (url) => {
      seen.push(url);
      if (url.startsWith("https://publish.twitter.com/")) return json(cutOembed);
      return new Response(null, { status: 404 });
    });
    await handleEvent(textEvent({ message: { id: "m1", type: "text", text: "https://x.com/alice/status/123" } }), makeEnv());
    const hosts = [...new Set(seen.map((u) => new URL(u).hostname))].sort();
    expect(hosts).toEqual(["publish.twitter.com", "t.co"]);
  });

  it("外に渡すのは URL だけ（メモの文章は渡さない・どれも GET）", async () => {
    const out: { url: string; method: string; body: unknown }[] = [];
    const original = globalThis.fetch;
    mockFetch(notionOk, () => new Response("<html><body><p>x</p></body></html>", { headers: { "content-type": "text/html" } }));
    const mocked = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (!isApi(url)) out.push({ url, method: init?.method ?? "GET", body: init?.body });
      return mocked(input, init);
    }) as typeof fetch;
    try {
      await handleEvent(textEvent({ message: { id: "m1", type: "text", text: "社外秘のメモ https://example.com/a" } }), makeEnv());
    } finally {
      globalThis.fetch = original;
    }
    expect(out).toEqual([{ url: "https://example.com/a", method: "GET", body: undefined }]);
  });

  it("普通のページは og:title と説明を取る（属性の順番・文字参照も読む）", async () => {
    const html =
      '<html><head><title>予備</title><meta content="&#x30c6;&#x30b9;&#x30c8;記事" property="og:title"><meta name="description" content="説明です &amp; 詳細"><meta property="og:site_name" content="サイト"></head></html>';
    const calls = mockFetch(notionOk, () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }));
    await handleEvent(textEvent({ message: { id: "m1", type: "text", text: "https://example.com/p?utm_source=x&id=7" } }), makeEnv());
    const page = calls[1]?.body as any;
    expect(page.properties.タイトル.title[0].text.content).toBe("テスト記事");
    expect(page.properties.URL.url).toBe("https://example.com/p?id=7");
    const blocks = page.children.map((b: any) => `${b.type}:${textOf(b)}`);
    expect(blocks).toContain("heading_3:1. テスト記事");
    expect(blocks).toContain("quote:説明です & 詳細");
  });

  it("リンク先が取れなくても（通信切れ・404）メモは保存し、返信もしない", async () => {
    const calls = mockFetch(notionOk, () => {
      throw new TypeError("network");
    });
    await handleEvent(textEvent({ message: { id: "m1", type: "text", text: "これ見る https://example.com/a" } }), makeEnv());
    const page = calls[1]?.body as any;
    expect(page.properties.タイトル.title[0].text.content).toBe("これ見る https://example.com/a");
    const blocks = page.children.map((b: any) => textOf(b));
    expect(blocks).toContain("（中身は取れませんでした: 取れなかった）");
    expect(replies(calls)).toEqual([]);
  });

  it("一般サイトでは検索条件 s と a を取得先にも保存先にも残す", async () => {
    const fetched: string[] = [];
    const calls = mockFetch(notionOk, (url) => {
      fetched.push(url);
      return new Response("<title>検索結果</title>", { headers: { "content-type": "text/html" } });
    });
    const text = "https://example.com/?s=cat&utm_source=line&a=7";
    await handleEvent(textEvent({ message: { id: "m1", type: "text", text } }), makeEnv());
    const expected = "https://example.com/?s=cat&a=7";
    expect(fetched).toEqual([expected]);
    expect((calls[1]?.body as any).properties.URL.url).toBe(expected);
  });

  it("URL の掃除と X の判定", () => {
    expect(cleanUrl("https://x.com/i/status/9?s=20")).toBe("https://x.com/i/status/9");
    expect(cleanUrl("https://www.instagram.com/reel/A/?igsh=abc&fqnt=1")).toBe("https://www.instagram.com/reel/A/");
    expect(xStatusId("https://mobile.twitter.com/a/status/42")).toBe("42");
    expect(xStatusId("https://x.com/a")).toBeUndefined();
    expect(allUrls("a https://a.jp/1。 b https://a.jp/1 c https://b.jp/2")).toEqual(["https://a.jp/1", "https://b.jp/2"]);
    expect(allUrls(Array.from({ length: 8 }, (_, i) => `https://a.jp/${i}`).join(" "))).toHaveLength(5);
    expect(metaFrom("<meta property='og:title' content='x'>")["og:title"]).toBe("x");
  });
});

describe("タイトル", () => {
  it("URL だけの行と t.co は使わない", () => {
    const x = { url: "https://x.com/a/status/1", source: "X" as const, author: "A @a" };
    expect(titleOf("https://x.com/a/status/1", [{ ...x, text: "https://t.co/z\n本文です https://t.co/y" }])).toBe("@a: 本文です");
    expect(titleOf("https://x.com/a/status/1", [{ ...x, error: "x" }])).toBe("https://x.com/a/status/1");
    expect(titleOf("自分のメモ https://x.com/a/status/1", [{ ...x, text: "本文" }])).toBe("自分のメモ https://x.com/a/status/1");
  });
});

describe("リンクの小物", () => {
  it("GitHub のリポジトリだけを見分ける", () => {
    expect(githubRepo("https://github.com/alice/tool")).toEqual({ owner: "alice", repo: "tool" });
    expect(githubRepo("https://github.com/alice/tool.git")).toEqual({ owner: "alice", repo: "tool" });
    expect(githubRepo("https://github.com/alice/tool/tree/main/src")).toEqual({ owner: "alice", repo: "tool" });
    expect(githubRepo("https://github.com/alice/tool/issues/3")).toBeUndefined();
    expect(githubRepo("https://github.com/topics/ai")).toBeUndefined();
    expect(githubRepo("https://github.com/alice")).toBeUndefined();
    expect(githubRepo("https://example.com/alice/tool")).toBeUndefined();
  });

  it("GitHub の見出しは短く、英語は単語の途中で切らない", () => {
    expect(shortTitle("便利な道具", 60)).toBe("便利な道具");
    const long = "Adoption kit for personal AI agent operations (Muse), plus two generalized skill documents";
    const t = shortTitle(long, 60);
    expect(t.length).toBeLessThanOrEqual(61);
    expect(t).toBe("Adoption kit for personal AI agent operations (Muse), plus…");
  });

  it("本文から、タグ・トピックへのリンクの並びを外す", () => {
    const html = '<article><div><a class="x_item" href="/topics/llm"><div>llm</div></a><a href="/topics/ai">AI</a><a class="V_topicLink" href="/tech-or-idea">tech</a></div><h2>はじめに</h2><p>本文です。<a href="/articles/1">関連記事</a></p></article>';
    expect(bodyText(html)).not.toMatch(/llm|AI|tech/);
    expect(bodyText(html)).toContain("はじめに");
    expect(bodyText(html)).toContain("関連記事");
  });

  it("README のバッジ・画像・HTML を外し、見出しは残す", () => {
    const md = '<h1 align="center">Tool</h1>\n[![a](b)](c) [![d](e)](f)\n![shot](s.png)\n<!-- x -->\n本文';
    expect(tidyReadme(md)).toBe("# Tool\n\n本文");
  });

  it("ページの本文は article を優先し、メニュー・スクリプトは外す", () => {
    const html =
      "<html><head><title>t</title></head><body><nav>メニュー</nav><article><h1>見出し</h1><script>x()</script><p>本文1</p><ul><li>項目</li></ul></article><footer>フッター</footer></body></html>";
    expect(bodyText(html)).toBe("見出し\n本文1\n- 項目");
  });
});

describe("通信の枠・二重作成・やり直しの順番", () => {
  const fetches = () => (globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
  const many = (n: number, text = "メモ") =>
    Array.from({ length: n }, (_, i) => textEvent({ webhookEventId: `e${String(i).padStart(2, "0")}`, message: { id: `m${i}`, type: "text", text } }));

  it("一度にたくさん届いても、外への通信は1回50件を超えない。入りきらない分は黙って預ける", async () => {
    const calls = mockFetch(notionOk);
    const env = makeEnv();
    await handleEvents(many(30), env);
    expect(fetches()).toBeLessThanOrEqual(50);
    expect(calls.filter((c) => c.url.endsWith("/pages")).length + env.kv.m.size).toBe(30); // 取りこぼしなし
    expect(env.kv.m.size).toBeGreaterThan(0);
    expect(replies(calls)).toEqual([]); // 預けただけなので知らせない
  });

  it("リンク先がリダイレクトだらけでも、枠の中に収まり、メモは保存する", async () => {
    let n = 0;
    const calls = mockFetch(notionOk, () => new Response(null, { status: 302, headers: { location: `https://example.com/r${n++}` } }));
    const urls = Array.from({ length: 5 }, (_, i) => `https://example.com/start${i}`).join("\n");
    const env = makeEnv();
    await handleEvents(many(3, urls), env);
    expect(fetches()).toBeLessThanOrEqual(50);
    const pages = calls.filter((c) => c.url.endsWith("/pages"));
    expect(pages.length + env.kv.m.size).toBe(3);
    expect(pages.length).toBeGreaterThanOrEqual(1);
  });

  it("リンク先に使うのは1件あたり25件まで。保存と返信の分は必ず残す", async () => {
    let n = 0;
    const external: string[] = [];
    const calls = mockFetch(notionOk, (u) => (external.push(u), new Response(null, { status: 302, headers: { location: `https://example.com/r${n++}` } })));
    const urls = Array.from({ length: 5 }, (_, i) => `https://example.com/start${i}`).join("\n");
    expect(await handleEvent(textEvent({ message: { id: "m", type: "text", text: urls } }), makeEnv())).toBe("saved");
    expect(external.length).toBeLessThanOrEqual(25);
    expect(calls.filter((c) => c.url.endsWith("/pages"))).toHaveLength(1);
  });

  it("ページ作成の応答が切れたら、その場では送り直さず、黙って預ける。定期処理が入っていると確かめて消す", async () => {
    let created = false;
    const calls = mockFetch((url) => {
      if (url.endsWith("/query")) return json({ results: created ? [{}] : [] });
      created = true; // Notion は作ったが、応答が届かない
      throw new TypeError("network");
    });
    const env = makeEnv();
    const t0 = Date.now();
    expect(await handleEvent(textEvent(), env, undefined, t0)).toBe("deferred");
    expect(calls.filter((c) => c.url.endsWith("/pages"))).toHaveLength(1);
    expect(replies(calls)).toEqual([]);
    expect(await retryPending(env, t0 + 6 * 60_000)).toEqual({ done: 1, left: 0 });
    expect(calls.filter((c) => c.url.endsWith("/pages"))).toHaveLength(1); // 二重にしない
  });

  it("作成が 500 なら預け、定期処理で入っていなければそこで作る", async () => {
    let pages = 0;
    const calls = mockFetch((url) => (url.endsWith("/pages") && pages++ === 0 ? json({}, 500) : notionOk(url)));
    const env = makeEnv();
    const t0 = Date.now();
    expect(await handleEvent(textEvent(), env, undefined, t0)).toBe("deferred");
    expect(await retryPending(env, t0 + 6 * 60_000)).toEqual({ done: 1, left: 0 });
    expect(calls.map((c) => c.url.split("/v1/")[1])).toEqual(["databases/db1/query", "pages", "databases/db1/query", "pages"]);
  });

  it("LINE が送り直したイベント（isRedelivery）は、Webhook では作らず預けるだけ", async () => {
    const calls = mockFetch(notionOk);
    const env = makeEnv();
    await handleEvents([textEvent({ deliveryContext: { isRedelivery: true } })], env);
    expect(calls).toHaveLength(0);
    expect(env.kv.m.has("pending:ev1")).toBe(true);
  });

  it("もう入っているイベントは、リンク先も添付も取りに行かない", async () => {
    const calls = mockFetch(() => json({ results: [{}] }), () => {
      throw new Error("must not fetch");
    });
    await handleEvent(textEvent({ message: { id: "m9", type: "image", contentProvider: { type: "line" } } }), makeEnv());
    await handleEvent(textEvent(), makeEnv());
    expect(calls.every((c) => c.url.endsWith("/query"))).toBe(true);
    expect(fetches()).toBe(2);
  });

  it("定期のやり直しは、古い順に回し、最初の50件より後ろも取り残さない", async () => {
    mockFetch((url) => (url.includes("notion") ? json({}, 500) : json({})));
    const env = makeEnv();
    env.kv.pageSize = 3; // 一覧が何ページにも分かれる
    const now = Date.now();
    for (const ev of many(40)) {
      const { replyToken: _r, ...event } = ev;
      await env.kv.put(`pending:${ev.webhookEventId}`, JSON.stringify({ event, firstFailedAt: now, attempts: 1 }), {
        expiration: Math.floor(now / 1000) + 3600,
        metadata: { f: now, t: 0 },
      });
    }
    const tried = new Set<string>();
    for (let run = 1; run <= 6 && tried.size < 40; run++) {
      const before = new Map([...env.kv.meta].map(([k, m]) => [k, (m as { t: number }).t]));
      await retryPending(env, now + run * 1800_000);
      for (const [k, m] of env.kv.meta) if ((m as { t: number }).t !== before.get(k)) tried.add(k);
    }
    expect(tried.size).toBe(40); // 1回では全部を試せない数でも、数回で全部に順番が回る
  });

  it("やり直しても、消える日は最初に預けた日から延びない", async () => {
    mockFetch((url) => (url.includes("notion") ? json({}, 500) : json({})));
    const env = makeEnv();
    const t0 = Date.now();
    await handleEvent(textEvent(), env, undefined, t0);
    const exp = env.kv.exp.get("pending:ev1");
    expect(exp).toBe(Math.floor((t0 + 14 * 86400_000) / 1000));
    await retryPending(env, t0 + 3 * 86400_000);
    expect(env.kv.exp.get("pending:ev1")).toBe(exp);
    expect(JSON.parse(env.kv.m.get("pending:ev1") ?? "{}").attempts).toBe(2);
  });

  it("14日を過ぎたものは、やり直しで消す", async () => {
    mockFetch((url) => (url.includes("notion") ? json({}, 500) : json({})));
    const env = makeEnv();
    const t0 = Date.now() - 15 * 86400_000;
    const { replyToken: _r, ...event } = textEvent();
    env.kv.m.set("pending:ev1", JSON.stringify({ event, firstFailedAt: t0, attempts: 3, notified: true }));
    await retryPending(env);
    expect(env.kv.m.size).toBe(0);
  });

  it("README は先頭の一部だけ読む（とても大きくても全部は読まない）", async () => {
    let pulled = 0;
    const endless = () =>
      new Response(
        new ReadableStream({
          pull(c) {
            pulled++;
            c.enqueue(new TextEncoder().encode("# Title\n" + "x".repeat(16 * 1024)));
          },
        }),
      );
    const calls = mockFetch(notionOk, (url) => (url.includes("raw.githubusercontent.com") ? endless() : new Response("no", { status: 404 })));
    await handleEvent(textEvent({ message: { id: "m", type: "text", text: "https://github.com/alice/tool" } }), makeEnv());
    expect(pulled).toBeLessThanOrEqual(6);
    expect(calls.some((c) => c.url.endsWith("/pages"))).toBe(true);
  });
});

describe("打ち切り・枠の取り置き・再送", () => {
  const image = () => textEvent({ message: { id: "m9", type: "image", contentProvider: { type: "line" } } });
  const failing = () => mockFetch((url) => (url.includes("notion") || url.includes("api-data") ? json({}, 500) : json({})));

  it("外へ出る前に、まず KV に預けている（途中で打ち切られても失わない）", async () => {
    const env = makeEnv();
    const seen: boolean[] = [];
    mockFetch((url) => (seen.push(env.kv.m.has("pending:ev1")), notionOk(url)));
    await handleEvents([textEvent()], env);
    expect(seen[0]).toBe(true);
    expect(env.kv.m.size).toBe(0); // 入ったら消す
  });

  it("時間を過ぎたら新しい通信を始めず、預けたままにする", async () => {
    const calls = mockFetch(notionOk);
    const env = makeEnv();
    await handleEvents([textEvent()], env, Date.now() - 60_000);
    expect(calls).toHaveLength(0);
    expect(env.kv.m.has("pending:ev1")).toBe(true);
  });

  it("子の枠は、親に取り置いた分を使えない", () => {
    const b = new Budget(11);
    const save = b.part(Number.POSITIVE_INFINITY, 1);
    let n = 0;
    while (save.take()) n++;
    expect(n).toBe(10);
    expect(b.take()).toBe(true);
    expect(b.take()).toBe(false);
  });

  it("保存が何度やり直しても、失敗の返信の分は残る", async () => {
    const calls = failing();
    const env = makeEnv();
    expect(await handleEvent(image(), env, new Budget(11))).toBe("failed");
    expect(replies(calls)).toEqual([REPLY_QUEUED]);
    expect(calls.length).toBeLessThanOrEqual(11);
  });

  /** Notion・LINE の添付は、どの宛先も2回失敗してから通る（やり直しで枠をたくさん使う） */
  const flaky = () => {
    const seen = new Map<string, number>();
    return mockFetch((url) => {
      if (url.endsWith("/reply") || url.endsWith("/push")) return json({});
      const n = (seen.get(url) ?? 0) + 1;
      seen.set(url, n);
      if (n % 3 !== 0) return json({}, 500);
      if (url.includes("api-data")) return new Response(new Uint8Array([1]), { headers: { "content-type": "image/jpeg" } });
      if (url.endsWith("/file_uploads")) return json({ id: "fu" });
      return notionOk(url);
    });
  };

  it("KV に預けられず、保存が枠を使い切っても、「送り直して」の返信は送れる", async () => {
    const calls = flaky();
    const env = makeEnv();
    env.kv.failPut = true;
    expect(await handleEvent(image(), env, new Budget(11))).toBe("failed");
    expect(replies(calls)).toEqual([REPLY_FAILED]);
  });

  it("定期処理で、やり直しの多い保存が枠を使い切っても、24時間後の知らせは送れる", async () => {
    const calls = flaky();
    const env = makeEnv();
    const now = Date.now();
    // 先頭に軽いメモを1件置き、3件目の保存が始まるときに残りが「始めてよいが足りない」数になるようにする
    const { replyToken: _t, ...text } = textEvent({ webhookEventId: "a0" });
    env.kv.m.set("pending:a0", JSON.stringify({ event: { ...text, message: { id: "m", type: "text", text: "メモ" } }, firstFailedAt: now - 25 * 3600_000, attempts: 1 }));
    for (let i = 0; i < 6; i++) {
      const { replyToken: _r, ...event } = image();
      env.kv.m.set(`pending:img${i}`, JSON.stringify({ event: { ...event, webhookEventId: `img${i}` }, firstFailedAt: now - 25 * 3600_000, attempts: 1 }));
    }
    await retryPending(env, now);
    expect(calls.filter((c) => c.url.endsWith("/push"))).toHaveLength(1);
  });

  it("定期処理が保存で枠を使い切っても、24時間後の知らせは送れる", async () => {
    const calls = failing();
    const env = makeEnv();
    const now = Date.now();
    for (let i = 0; i < 30; i++) {
      const { replyToken: _r, ...event } = textEvent({ webhookEventId: `old${i}` });
      env.kv.m.set(`pending:old${i}`, JSON.stringify({ event, firstFailedAt: now - 25 * 3600_000, attempts: 1 }));
    }
    await retryPending(env, now);
    expect(calls.filter((c) => c.url.endsWith("/push"))).toHaveLength(1);
  });

  it("同じイベントが届き直したら、Webhook では触らず定期処理に任せる（最初の時刻と「知らせた」もそのまま）", async () => {
    const calls = failing();
    const env = makeEnv();
    const t0 = Date.now() - 2 * 86400_000;
    const { replyToken: _r, ...event } = textEvent();
    env.kv.m.set("pending:ev1", JSON.stringify({ event, firstFailedAt: t0, attempts: 4, notified: true }));
    expect(await handleEvent(textEvent(), env)).toBe("deferred");
    await handleEvents([textEvent()], env);
    expect(calls).toHaveLength(0); // 定期処理と同時に作らない
    const p = JSON.parse(env.kv.m.get("pending:ev1") ?? "{}");
    expect(p).toMatchObject({ firstFailedAt: t0, attempts: 4, notified: true });
  });

  it("Webhook は、KV に預けられなければ 500 を返し（LINE が送り直す）、外へは何も送らない", async () => {
    const calls = mockFetch(notionOk);
    const env = makeEnv();
    env.kv.failPut = true;
    const body = JSON.stringify({ events: [textEvent()] });
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => tasks.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
    const res = await worker.fetch(new Request("https://x/webhook", { method: "POST", body, headers: { "x-line-signature": await sign(body) } }), env, ctx);
    await Promise.all(tasks);
    expect(res.status).toBe(500);
    expect(calls).toHaveLength(0);
  });

  it("Webhook は、200 を返す前に預け終えている", async () => {
    mockFetch(notionOk);
    const env = makeEnv();
    const body = JSON.stringify({ events: [textEvent()] });
    const ctx = { waitUntil: () => {}, passThroughOnException() {} } as unknown as ExecutionContext; // 後処理は動かさない
    const res = await worker.fetch(new Request("https://x/webhook", { method: "POST", body, headers: { "x-line-signature": await sign(body) } }), env, ctx);
    expect(res.status).toBe(200);
    expect(env.kv.m.has("pending:ev1")).toBe(true);
  });

  it("定期処理は、KV の書き込みが失敗しても止まらず、24時間後の知らせを送る", async () => {
    const calls = failing();
    const env = makeEnv();
    const now = Date.now();
    for (const id of ["a", "b"]) {
      const { replyToken: _r, ...event } = textEvent({ webhookEventId: id });
      env.kv.m.set(`pending:${id}`, JSON.stringify({ event, firstFailedAt: now - 25 * 3600_000, attempts: 1 }));
    }
    env.kv.failPut = true;
    await retryPending(env, now);
    expect(calls.filter((c) => c.url.endsWith("/query")).length).toBeGreaterThanOrEqual(6); // 2件とも試した
    expect(calls.filter((c) => c.url.endsWith("/push"))).toHaveLength(1);
  });

  it("5分以内に触ったもの（Webhook が処理中かもしれない）は、定期処理が同時に触らない", async () => {
    const calls = mockFetch(notionOk);
    const env = makeEnv();
    const now = Date.now();
    const { replyToken: _r, ...event } = textEvent();
    await env.kv.put("pending:ev1", JSON.stringify({ event, firstFailedAt: now, attempts: 0 }), {
      expiration: Math.floor(now / 1000) + 3600,
      metadata: { f: now, t: now - 60_000 },
    });
    expect(await retryPending(env, now)).toEqual({ done: 0, left: 1 });
    expect(calls).toHaveLength(0);
    expect(await retryPending(env, now + 6 * 60_000)).toEqual({ done: 1, left: 0 });
  });
});
