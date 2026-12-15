// LINE Messaging API の小さな部品（署名の確認・返信・添付の取得）
import type { Take } from "./budget";
import { fetchRetry } from "./retry";

const encoder = new TextEncoder();

/** x-line-signature を確かめる。本文は受け取ったままの文字列を使う（パースし直さない） */
export async function verifySignature(
  rawBody: string,
  signature: string | null,
  channelSecret: string,
): Promise<boolean> {
  if (!signature || !channelSecret) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(channelSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody)));
  const expected = base64(mac);
  return timingSafeEqual(expected, signature);
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** 応答メッセージ（無料・通数に数えない）。失敗しても例外は投げない */
export async function reply(token: string, replyToken: string, text: string, budget?: Take): Promise<boolean> {
  return send(token, "reply", { replyToken, messages: [{ type: "text", text }] }, budget);
}

/** プッシュ（月の無料通数に数える）。同じ対象の再試行は、次の cron でも同じキーにする。 */
export async function push(token: string, to: string, text: string, budget?: Take, eventKeys?: string[]): Promise<boolean> {
  return send(token, "push", { to, messages: [{ type: "text", text }] }, budget, eventKeys);
}

// SHA-256 から UUIDv8 を作る。LINE にはイベント ID 自体は送らない。
async function pushKey(body: string, keys: string[]): Promise<string> {
  const input = JSON.stringify([body, [...keys].sort()]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(input)));
  hash[6] = (hash[6]! & 0x0f) | 0x80;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const h = Array.from(hash.subarray(0, 16), (n) => n.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function send(token: string, kind: "reply" | "push", body: unknown, budget?: Take, eventKeys?: string[]): Promise<boolean> {
  try {
    const payload = JSON.stringify(body);
    const headers: Record<string, string> = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
    // reply はリトライキー非対応。push のみ、初回と再送で同じ UUID を使う。
    if (kind === "push") headers["X-Line-Retry-Key"] = eventKeys ? await pushKey(payload, eventKeys) : crypto.randomUUID();
    const res = await fetchRetry(`https://api.line.me/v2/bot/message/${kind}`, {
      method: "POST", headers, body: payload,
    }, { budget, retryStatus: kind === "push" ? (status) => status >= 500 : undefined });
    if (kind === "push" && res.status === 409 && res.headers.get("x-line-accepted-request-id")) return true;
    if (!res.ok) console.error(`line ${kind} failed`, res.status);
    return res.ok;
  } catch {
    console.error(`line ${kind} failed`, "network");
    return false;
  }
}

export type LineContent = { body: ArrayBuffer; contentType: string; tooLarge?: boolean };

/** 画像・ファイルの中身を取る。LINE 側は一定期間で消すので、受け取ったらすぐ呼ぶ */
export async function getContent(token: string, messageId: string, budget?: Take, maxBytes = Infinity): Promise<LineContent> {
  const res = await fetchRetry(`https://api-data.line.me/v2/bot/message/${encodeURIComponent(messageId)}/content`, {
    headers: { Authorization: `Bearer ${token}` },
  }, { budget });
  if (!res.ok) throw new Error(`line content ${res.status}`);
  const contentType = res.headers.get("content-type") ?? "application/octet-stream";
  // 上限を超えると分かったら、本文を読まずに断る（メモリ・CPU を使わない）
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return { body: new ArrayBuffer(0), contentType, tooLarge: true };
  }
  return { body: await res.arrayBuffer(), contentType };
}
