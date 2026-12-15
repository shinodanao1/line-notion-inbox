// Notion「LINE 受信箱」への書き込み
import type { LinkInfo } from "./enrich";
import { isOutOfBudget, type Take } from "./budget";
import { baseMs, fetchRetry, RETRYABLE, sleep } from "./retry";

const NOTION = "https://api.notion.com/v1";
const VERSION = "2022-06-28";

export type InboxKind = "テキスト" | "画像" | "ファイル" | "位置" | "その他";

export type InboxEntry = {
  title: string;
  text: string;
  kind: InboxKind;
  url?: string;
  eventId: string;
  receivedAt: string; // ISO
  fileUploadId?: string;
  fileName?: string;
  links?: LinkInfo[];
};

function headers(token: string, json = true): Record<string, string> {
  const h: Record<string, string> = { Authorization: `Bearer ${token}`, "Notion-Version": VERSION };
  if (json) h["Content-Type"] = "application/json";
  return h;
}

/** 同じイベントがもう入っているか（LINE の再送で二重にしない） */
export async function existsByEventId(token: string, databaseId: string, eventId: string, budget?: Take): Promise<boolean> {
  const res = await fetchRetry(`${NOTION}/databases/${databaseId}/query`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({ filter: { property: "イベントID", rich_text: { equals: eventId } }, page_size: 1 }),
  }, { budget });
  if (!res.ok) throw new Error(`notion query ${res.status}`);
  const data = (await res.json()) as { results: unknown[] };
  return data.results.length > 0;
}

/** Notion にファイルを上げて、file_upload の ID を返す */
export async function uploadFile(
  token: string,
  body: ArrayBuffer,
  fileName: string,
  contentType: string,
  budget?: Take,
): Promise<string> {
  const create = await fetchRetry(`${NOTION}/file_uploads`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({ filename: fileName, content_type: contentType }),
  }, { budget });
  if (!create.ok) throw new Error(`notion file create ${create.status}`);
  const { id } = (await create.json()) as { id: string };

  const form = new FormData();
  form.append("file", new Blob([body], { type: contentType }), fileName);
  const send = await fetchRetry(`${NOTION}/file_uploads/${id}/send`, {
    method: "POST",
    headers: headers(token, false),
    body: form,
  }, { budget });
  if (!send.ok) throw new Error(`notion file send ${send.status}`);
  return id;
}

// 末尾にサロゲートペアの前半だけが残る場合、切れ目を1つ手前に移す。
function safeEnd(text: string, end: number): number {
  return (text.codePointAt(end - 1) ?? 0) > 0xffff ? end - 1 : end;
}

export function safePrefix(text: string, limit: number): string {
  return text.slice(0, safeEnd(text, limit));
}

/** rich_text の各要素は UTF-16 で最大2000単位。連結すると元の本文に戻る。 */
export function chunks(text: string, size = 2000): string[] {
  if (!Number.isInteger(size) || size < 2 || size > 2000) {
    throw new RangeError("size must be an integer between 2 and 2000");
  }
  const out: string[] = [];
  for (let start = 0; start < text.length;) {
    const end = safeEnd(text, Math.min(start + size, text.length));
    out.push(text.slice(start, end));
    start = end;
  }
  return out;
}

const MAX_BLOCKS = 100;

export function buildPage(databaseId: string, e: InboxEntry): unknown {
  const properties: Record<string, unknown> = {
    タイトル: { title: [{ text: { content: safePrefix(e.title, 100) } }] },
    種類: { select: { name: e.kind } },
    // 受信は未整理で保存し、済チェック・依頼文は Notion 側で管理する。
    状態: { select: { name: "未整理" } },
    受信日時: { date: { start: e.receivedAt } },
    イベントID: { rich_text: [{ text: { content: e.eventId } }] },
  };
  if (e.url) properties.URL = { url: safePrefix(e.url, 2000) };
  if (e.fileUploadId) {
    properties.添付 = {
      files: [{ type: "file_upload", file_upload: { id: e.fileUploadId }, name: e.fileName ?? "file" }],
    };
  }

  const children: unknown[] = [];
  const links = e.links ?? [];
  // AI が読みやすいよう「送ったメモ」と「リンク先」を見出しで分ける（リンクが無ければ見出しは付けない）
  if (links.length > 0) children.push(heading("送ったメモ"));
  for (const part of chunks(e.text)) children.push(block("paragraph", part));
  if (e.fileUploadId && e.kind === "画像") {
    children.push({ object: "block", type: "image", image: { type: "file_upload", file_upload: { id: e.fileUploadId } } });
  }
  if (links.length > 0) {
    children.push(heading("リンク先"));
    links.forEach((l, i) => children.push(...linkBlocks(l, i + 1)));
  }

  // Notion は1回に100ブロックまで。超えたら黙って切らず、最後に注記を残す
  if (children.length > MAX_BLOCKS) {
    children.length = MAX_BLOCKS - 1;
    children.push(block("paragraph", "（Notion の1ページあたりの上限を超えたため、これ以降は保存していません）"));
  }
  return { parent: { database_id: databaseId }, properties, children };
}

function block(type: "paragraph" | "quote", text: string): unknown {
  return { object: "block", type, [type]: { rich_text: [{ type: "text", text: { content: text } }] } };
}

function heading(text: string, level: 2 | 3 = 2): unknown {
  const type = `heading_${level}`;
  return { object: "block", type, [type]: { rich_text: [{ type: "text", text: { content: text } }] } };
}

/** リンク1件 = 見出し・出典の1行・本文（引用） */
export function linkBlocks(l: LinkInfo, n: number): unknown[] {
  const name = l.source === "X" ? `X の投稿${l.author ? `（${l.author}）` : ""}` : (l.title ?? l.url);
  const meta = [
    `出典: ${l.source}`,
    l.foundIn ? `${l.foundIn}. の投稿の中のリンク` : undefined,
    l.author && l.source === "Web" ? `サイト: ${l.author}` : undefined,
    l.date ? `日付: ${l.date}` : undefined,
    `URL: ${l.url}`,
  ].filter(Boolean) as string[];
  const out: unknown[] = [heading(safePrefix(`${n}. ${name}`, 200), 3), block("paragraph", safePrefix(meta.join("\n"), 2000))];
  if (l.text) for (const part of chunks(l.text)) out.push(block("quote", part));
  if (l.error) out.push(block("paragraph", `（中身は取れませんでした: ${l.error}）`));
  return out;
}

/** 作成の結果が分からない（通信切れ・時間切れ・5xx）。Notion が遅れて作り終えることがあるので、その場では送り直さない */
export const CREATE_UNKNOWN = "notion create unknown";

/**
 * ページを作る。作られていないと分かるとき（429・409）だけ、その場で送り直す。
 * 結果が分からないときは CREATE_UNKNOWN を投げ、預けたまま定期処理（5分以上あと）にイベント ID で確かめてもらう（二重作成を防ぐ）
 */
export async function createEntry(token: string, databaseId: string, e: InboxEntry, budget?: Take): Promise<void> {
  const body = JSON.stringify(buildPage(databaseId, e));
  for (let i = 0; ; i++) {
    let res: Response;
    try {
      res = await fetchRetry(`${NOTION}/pages`, { method: "POST", headers: headers(token), body }, { tries: 1, budget });
    } catch (err) {
      if (isOutOfBudget(err)) throw err;
      throw new Error(CREATE_UNKNOWN);
    }
    if (res.ok) return;
    if (res.status >= 500) throw new Error(CREATE_UNKNOWN);
    if (!RETRYABLE(res.status) || i >= 2) throw new Error(`notion create ${res.status}`);
    await sleep(baseMs() * 3 ** i);
  }
}
