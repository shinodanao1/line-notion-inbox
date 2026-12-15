// LINE のイベント1件を、Notion の受信箱に入れる
//
// 成功したときは何も返さない。失敗したときだけ知らせる:
//   1. その場で数回やり直す（retry.ts）
//   2. それでもだめなら KV に預け、LINE に「あとでやり直す」と返信（無料の応答メッセージ）
//   3. 30分ごとの定期処理が預けた分をやり直す。24時間たっても入らなければ、1回だけプッシュで知らせる
//
// 受け取ったメモは、LINE に 200 を返す前に KV に預ける（途中で Worker が打ち切られても失わないように）。入ったら消す。
// 預けられなければ 500 を返し、LINE に送り直してもらう（Webhook の再送をオンにしておく）。
// すでに預けてあったもの（届き直し）は Webhook では触らず、定期処理だけが入れる（同時に2か所で作らないように）。
// 1回の実行で外へ出せる通信は50件（budget.ts）。一度にたくさん届いて足りなくなった分は、
// 預けたまま定期処理に回す（失敗ではないので知らせない）

import { Budget, isOutOfBudget } from "./budget";
import { allUrls, enrichLinks, type LinkInfo, withoutUrls } from "./enrich";
import { getContent, push, reply } from "./line";
import { CREATE_UNKNOWN, createEntry, existsByEventId, type InboxEntry, type InboxKind, safePrefix, uploadFile } from "./notion";

export type Env = {
  LINE_CHANNEL_SECRET: string;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  LINE_ALLOWED_USER_ID: string;
  NOTION_TOKEN: string;
  NOTION_DATABASE_ID: string;
  PENDING: KVNamespace;
};

export type LineEvent = {
  type: string;
  webhookEventId: string;
  timestamp: number;
  replyToken?: string;
  source?: { type: string; userId?: string; groupId?: string; roomId?: string };
  deliveryContext?: { isRedelivery?: boolean };
  message?: {
    id: string;
    type: string;
    text?: string;
    fileName?: string;
    title?: string;
    address?: string;
    latitude?: number;
    longitude?: number;
    contentProvider?: { type: string; originalContentUrl?: string };
  };
};

export const REPLY_QUEUED = "⚠️ Notion に入れられませんでした。30分ごとに自動でやり直します";
export const REPLY_FAILED = "⚠️ 保存できませんでした。お手数ですが、もう一度送ってください";
export const PUSH_STUCK = (n: number) =>
  `⚠️ 24時間たっても Notion に入っていないメモが ${n} 件あります。Notion の接続か鍵を確かめてください`;

const DAY = 24 * 60 * 60 * 1000;
const KEEP = 14 * DAY; // 預けたものは、最初に失敗してから14日で消える（やり直しても延ばさない）

// 1件の保存に要る通信の数の目安（確認1・添付3・作成と確認5）。これより少なければ始めずに預ける
const SAVE_NEED = 10;
const REPLY_NEED = 1; // 失敗の返信。保存はこの分を使えない
const PUSH_NEED = 1; // 24時間たったときの知らせ。定期処理の保存はこの分を使えない
// リンク先を取るのに使ってよい数（保存の分は必ず残す）
const ENRICH_MAX = 25;
// Webhook は返事のあと30秒で打ち切られる。LINE・Notion の1回は10秒まで（retry.ts）なので、18秒を過ぎたら新しく始めない
const WEBHOOK_TIME = 18_000;
const CRON_TIME = 10 * 60_000;
// Webhook が処理中かもしれないものは、定期処理が同時に触らない（二重作成を防ぐ）
const LEASE = 5 * 60_000;

/** 自分が送ったメッセージだけ。1対1でもグループでも、送り主が自分なら受け取る */
export function isAllowed(ev: LineEvent, allowedUserId: string): boolean {
  return (
    ev.type === "message" &&
    !!allowedUserId &&
    ["user", "group", "room"].includes(ev.source?.type ?? "") &&
    ev.source?.userId === allowedUserId
  );
}

function titleFrom(text: string, fallback: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "")?.trim();
  return line ? safePrefix(line, 100) : fallback;
}

/** URL だけのメモは、リンク先の中身からタイトルを作る（一覧で何のメモか分かるように） */
export function titleOf(text: string, links: LinkInfo[]): string {
  const rest = withoutUrls(text).trim();
  const l = links[0];
  if (rest || !l || l.error) return titleFrom(text, "（空のメモ）");
  // URL だけの行は飛ばし、行の中の URL（t.co など）も外す
  const head = (l.source === "X" ? l.text : (l.title ?? l.text))
    ?.split("\n")
    .map((s) => s.replace(/https?:\/\/\S+|pic\.twitter\.com\/\S+/g, "").trim())
    .find((s) => s);
  if (!head) return titleFrom(text, "（空のメモ）");
  const who = l.source === "X" && l.author ? `${l.author.split(" ").pop()}: ` : "";
  return safePrefix(`${who}${head}`, 100);
}

const MAX_UPLOAD = 5 * 1024 * 1024; // Notion 無料プランの1ファイル上限
const SAVED_TYPES = new Set(["text", "location", "image", "file", "video", "audio"]);

/** 受信箱に入れる内容を作る。保存しないもの（スタンプなど）は null。添付が取れなければ例外（あとでやり直す） */
export async function toEntry(ev: LineEvent, env: Env, budget = new Budget()): Promise<InboxEntry | null> {
  const m = ev.message;
  if (!m) return null;
  const base = { eventId: ev.webhookEventId, receivedAt: new Date(ev.timestamp).toISOString() };

  switch (m.type) {
    case "text": {
      const text = m.text ?? "";
      const urls = allUrls(text);
      // 外に渡すのは URL だけ。文章そのものは enrich に渡さない。失敗しても例外は出ない
      const links = await enrichLinks(urls, {
        budget: budget.part(ENRICH_MAX, SAVE_NEED).take,
      });
      return { ...base, kind: "テキスト", title: titleOf(text, links), text, url: links[0]?.url ?? urls[0], links };
    }
    case "location": {
      const text = [m.title, m.address, `${m.latitude},${m.longitude}`].filter(Boolean).join("\n");
      return { ...base, kind: "位置", title: m.title || m.address || "位置", text };
    }
    case "image":
    case "file": {
      const kind: InboxKind = m.type === "image" ? "画像" : "ファイル";
      const fileName = m.type === "file" ? m.fileName || "file" : `line-${m.id}.jpg`;
      const entry: InboxEntry = { ...base, kind, title: m.type === "file" ? fileName : "画像", text: "", fileName };
      if (m.contentProvider?.type === "external") {
        entry.url = m.contentProvider.originalContentUrl;
        return entry;
      }
      const content = await getContent(env.LINE_CHANNEL_ACCESS_TOKEN, m.id, budget.take, MAX_UPLOAD);
      if (content.tooLarge || content.body.byteLength > MAX_UPLOAD) {
        entry.text = "（5MB を超えたので、ファイルは保存していません）";
        return entry;
      }
      entry.fileUploadId = await uploadFile(env.NOTION_TOKEN, content.body, fileName, content.contentType, budget.take);
      return entry;
    }
    case "video":
    case "audio":
      return { ...base, kind: "その他", title: m.type === "video" ? "動画" : "音声", text: "（動画・音声は保存していません）" };
    default:
      return null; // スタンプなど
  }
}

const saves = (ev: LineEvent) => SAVED_TYPES.has(ev.message?.type ?? "");

/** Notion に入れる。もう入っていれば何もしない（リンク先や添付を取る前に確かめる）。失敗は例外 */
export async function save(ev: LineEvent, env: Env, budget = new Budget()): Promise<void> {
  if (!saves(ev)) return;
  if (await existsByEventId(env.NOTION_TOKEN, env.NOTION_DATABASE_ID, ev.webhookEventId, budget.take)) return;
  const entry = await toEntry(ev, env, budget);
  if (!entry) return;
  await createEntry(env.NOTION_TOKEN, env.NOTION_DATABASE_ID, entry, budget.take);
}

// ---- 預け場所（KV）

/** 預けたもの。firstFailedAt は最初に預けた時刻（受け取った時刻） */
type Pending = { event: LineEvent; firstFailedAt: number; attempts: number; notified?: boolean };
/** KV の一覧で中身を読まずに分かるようにする: 最初に預けた時刻・最後に触った時刻・知らせたか */
type PendingMeta = { f: number; t: number; n?: 1 };

const PREFIX = "pending:";
const key = (eventId: string) => `${PREFIX}${eventId}`;

async function load(env: Env, k: string): Promise<Pending | undefined> {
  const raw = await env.PENDING.get(k);
  return raw ? (JSON.parse(raw) as Pending) : undefined;
}

/** 預ける（上書き）。消える日は最初に預けた日から決まっていて延びない。もう過ぎていれば消す */
async function keep(env: Env, k: string, p: Pending, now: number): Promise<void> {
  const expiration = Math.floor((p.firstFailedAt + KEEP) / 1000);
  if (expiration < Math.floor(now / 1000) + 60) {
    await env.PENDING.delete(k); // KV は60秒より先しか指定できない。14日を過ぎたものは諦める
    return;
  }
  const metadata: PendingMeta = { f: p.firstFailedAt, t: now, ...(p.notified ? { n: 1 as const } : {}) };
  await env.PENDING.put(k, JSON.stringify(p), { expiration, metadata });
}

export type Accepted = { ev: LineEvent; p: Pending; fresh: boolean };

/**
 * 受け取った時点で預ける。失敗は例外。
 * もう預けてあれば（届き直し）触らずに fresh: false を返す。最初の時刻・回数・知らせたかはそのまま残る
 */
async function accept(env: Env, ev: LineEvent, now: number): Promise<Accepted> {
  const k = key(ev.webhookEventId);
  const old = await load(env, k);
  if (old) return { ev, p: old, fresh: false };
  const { replyToken: _drop, ...event } = ev; // 返信トークンは使い捨てなので預けない
  const p: Pending = { event, firstFailedAt: now, attempts: 0 };
  await keep(env, k, p, now);
  return { ev, p, fresh: true };
}

/** Webhook の受け口: 自分のメモを全部預ける。1件でも預けられなければ例外（LINE に 500 を返して送り直してもらう） */
export async function acceptEvents(events: LineEvent[], env: Env, now = Date.now()): Promise<Accepted[]> {
  return Promise.all(events.filter((ev) => wanted(ev, env)).map((ev) => accept(env, ev, now)));
}

/** ログに出してよい形にする。自分で決めた短い文言（例: "notion create 500"）だけ通し、他はエラーの種類だけ */
export function errMsg(err: unknown): string {
  if (!(err instanceof Error)) return "unknown";
  return /^(notion|line) [a-z ]+ \d{3}$|^(blocked destination|network|redirect|budget|notion create unknown)$/.test(err.message) ? err.message : err.name;
}

type Outcome = "saved" | "deferred" | "failed" | "skipped";

/** 預けたあとの1件を処理する。枠が足りなければ預けたままにする（定期処理に回す） */
async function process(ev: LineEvent, env: Env, budget: Budget, p: Pending | undefined, now: number): Promise<Outcome> {
  const k = key(ev.webhookEventId);
  if (budget.remaining >= SAVE_NEED + REPLY_NEED) {
    try {
      await save(ev, env, budget.part(Number.POSITIVE_INFINITY, REPLY_NEED));
      if (p) await env.PENDING.delete(k).catch((err) => console.error("unqueue failed", errMsg(err))); // 残っても次の確認で消える
      return "saved"; // 成功は黙っている
    } catch (err) {
      console.error("save failed", errMsg(err));
      if (isOutOfBudget(err) && p) return "deferred";
      if (err instanceof Error && err.message === CREATE_UNKNOWN && p) {
        // 入ったかもしれない。知らせず、定期処理に確かめてもらう（入っていなければそこで作る）
        p.attempts++;
        await keep(env, k, p, now).catch((e) => console.error("queue failed", errMsg(e)));
        return "deferred";
      }
    }
  } else if (p) {
    return "deferred"; // 失敗ではないので知らせない
  }

  if (p) {
    p.attempts++;
    await keep(env, k, p, now).catch((err) => console.error("queue failed", errMsg(err)));
  }
  if (ev.replyToken) {
    await reply(env.LINE_CHANNEL_ACCESS_TOKEN, ev.replyToken, p ? REPLY_QUEUED : REPLY_FAILED, budget.take);
  }
  return "failed";
}

const wanted = (ev: LineEvent, env: Env) => isAllowed(ev, env.LINE_ALLOWED_USER_ID) && saves(ev);

/** 1件を受け取って処理する（預けられなくても、入れられれば入れる）。他人・友だち追加・スタンプなどは何もしない */
export async function handleEvent(ev: LineEvent, env: Env, budget = new Budget(), now = Date.now()): Promise<Outcome> {
  if (!wanted(ev, env)) return "skipped";
  let a: Accepted | undefined;
  try {
    a = await accept(env, ev, now);
  } catch (err) {
    console.error("queue failed", errMsg(err));
  }
  if ((a && !a.fresh) || (a && ev.deliveryContext?.isRedelivery)) return "deferred"; // 届き直しは定期処理に任せる
  return process(ev, env, budget, a?.p, now);
}

/**
 * 預けたあとの分を、1件ずつ順に処理する（同時に動かすと通信の数が読めないため）。
 * 途中で打ち切られても、預けた分は定期処理が入れる
 */
export async function processAccepted(accepted: Accepted[], env: Env, start = Date.now()): Promise<void> {
  const budget = new Budget(undefined, start + WEBHOOK_TIME);
  for (const { ev, p, fresh } of accepted) {
    // 届き直しは定期処理に任せる（LINE の再送の印か、もう預けてあったもの。同じメモを2か所で同時に作らないように）
    if (!fresh || ev.deliveryContext?.isRedelivery) continue;
    await process(ev, env, budget, p, Date.now()).catch((err) => console.error("event failed", errMsg(err)));
  }
}

/** 預けてから処理する（テスト・まとめて呼ぶとき用。Webhook の受け口は index.ts で2段に分けている） */
export async function handleEvents(events: LineEvent[], env: Env, start = Date.now()): Promise<void> {
  await processAccepted(await acceptEvents(events, env, start), env, start);
}

/** KV の一覧を最後まで読む（KV への問い合わせは外への通信に数えない） */
async function listPending(env: Env): Promise<{ name: string; meta?: PendingMeta }[]> {
  const out: { name: string; meta?: PendingMeta }[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const r = await env.PENDING.list<PendingMeta>({ prefix: PREFIX, cursor });
    for (const k of r.keys) out.push({ name: k.name, meta: k.metadata ?? undefined });
    if (r.list_complete || !("cursor" in r) || !r.cursor) break;
    cursor = r.cursor;
  }
  return out;
}

/**
 * 定期処理: 預けた分をやり直す。
 * 最後に触ったのが古い順に、通信の枠（50件）が続くかぎり進める。全部を毎回は試せなくても、順番に回るので取り残さない。
 * 5分以内に触ったもの（Webhook が処理中かもしれない）は飛ばす
 */
export async function retryPending(env: Env, now = Date.now()): Promise<{ done: number; left: number }> {
  const all = await listPending(env);
  all.sort((a, b) => (a.meta?.t ?? 0) - (b.meta?.t ?? 0));
  const budget = new Budget(undefined, Date.now() + CRON_TIME);
  const saved = new Set<string>();
  // KV は同じキーに毎秒1回まで。失敗回数と通知済みの印をまとめて書く。
  const failed = new Map<string, Pending>();

  for (const { name, meta } of all) {
    if (meta && now - meta.t < LEASE) continue;
    if (budget.remaining < SAVE_NEED + PUSH_NEED) break;
    try {
      const p = await load(env, name);
      if (!p) continue;
      try {
        await save(p.event, env, budget.part(Number.POSITIVE_INFINITY, PUSH_NEED));
        saved.add(name);
        await env.PENDING.delete(name);
        continue;
      } catch (err) {
        console.error("retry failed", errMsg(err));
        if (!isOutOfBudget(err)) p.attempts++;
      }
      failed.set(name, p);
    } catch (err) {
      console.error("queue failed", errMsg(err)); // KV の失敗で残りと知らせを止めない
    }
  }

  // 24時間たっても入らないものがあれば、まとめて1回だけ知らせる（ふつうは一覧の情報だけで判定できる）
  const stuck: string[] = [];
  for (const k of all) {
    if (saved.has(k.name)) continue;
    const meta = k.meta ?? (await metaOf(env, k.name).catch(() => undefined));
    if (meta && !meta.n && now - meta.f >= DAY) stuck.push(k.name);
  }
  const sent = stuck.length > 0 &&
    await push(env.LINE_CHANNEL_ACCESS_TOKEN, env.LINE_ALLOWED_USER_ID, PUSH_STUCK(stuck.length), budget.take, stuck);
  if (sent) {
    for (const name of stuck) {
      // 通信の枠切れで今回試せなかった分も対象。全件のメモをメモリに載せない。
      const p = failed.get(name) ?? (await load(env, name).catch(() => undefined));
      if (!p) continue;
      p.notified = true;
      if (!failed.has(name)) await keep(env, name, p, now).catch((err) => console.error("queue failed", errMsg(err)));
    }
  }
  for (const [name, p] of failed) {
    await keep(env, name, p, now).catch((err) => console.error("queue failed", errMsg(err)));
  }

  return { done: saved.size, left: all.length - saved.size };
}

/** 一覧に情報が無い古い形の預けものは、中身から読む */
async function metaOf(env: Env, name: string): Promise<PendingMeta | undefined> {
  const p = await load(env, name);
  return p ? { f: p.firstFailedAt, t: 0, ...(p.notified ? { n: 1 as const } : {}) } : undefined;
}
