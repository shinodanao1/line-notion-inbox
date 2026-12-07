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

/** プッシュ（月の無料通数に数える）。定期のやり直しが続けて失敗したときだけ使う */
export async function push(token: string, to: string, text: string, budget?: Take): Promise<boolean> {
  return send(token, "push", { to, messages: [{ type: "text", text }] }, budget);
}

async function send(token: string, kind: "reply" | "push", body: unknown, budget?: Take): Promise<boolean> {
  try {
    const res = await fetchRetry(`https://api.line.me/v2/bot/message/${kind}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }, { budget });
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
