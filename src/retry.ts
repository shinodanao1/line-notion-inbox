// 一時的な失敗（通信切れ・429・5xx）だけを、少し待って数回やり直す

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let defaultBaseMs = 500;
export const baseMs = () => defaultBaseMs;
/** テスト用: 待ち時間を縮める */
export function setRetryBaseMs(ms: number): void {
  defaultBaseMs = ms;
}

const TIMEOUT_MS = 10_000;

export const RETRYABLE = (status: number) => status === 409 || status === 429 || status >= 500;

/** やり直しても変わらない失敗（宛先の禁止・通信の枠切れ）。その場で投げ直す */
const FINAL = new Set(["blocked destination", "budget"]);

// メモの文章・画像・鍵を送ってよいのは LINE と Notion の API だけ。それ以外の宛先は送る前に止める
const ALLOWED_HOSTS = new Set(["api.notion.com", "api.line.me", "api-data.line.me"]);

export function assertAllowed(url: string): void {
  const u = new URL(url);
  if (u.protocol !== "https:" || !ALLOWED_HOSTS.has(u.hostname)) throw new Error("blocked destination");
}

/** リダイレクトは自分でたどる。行き先も LINE・Notion に限り、本文を持つ送信（POST など）は転送しない */
async function fetchAllowed(url: string, init: RequestInit, take?: () => boolean): Promise<Response> {
  let target = url;
  for (let hop = 0; ; hop++) {
    if (take && !take()) throw new Error("budget"); // 1回の実行で外へ出せる通信の数（budget.ts）
    // 1回10秒まで（Webhook は返事のあと30秒で打ち切られるため、待ち続けない）
    const res = await fetch(target, { ...init, redirect: "manual", signal: init.signal ?? AbortSignal.timeout(TIMEOUT_MS) });
    const loc = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !loc) return res;
    if ((init.method ?? "GET") !== "GET" || init.body != null || hop >= 3) return res; // 呼ぶ側では失敗として扱われる
    await res.body?.cancel().catch(() => {});
    target = new URL(loc, target).toString();
    assertAllowed(target);
  }
}

export async function fetchRetry(
  url: string,
  init: RequestInit = {},
  opts: { tries?: number; baseMs?: number; budget?: () => boolean; retryStatus?: (status: number) => boolean } = {},
): Promise<Response> {
  assertAllowed(url);
  const tries = opts.tries ?? 3;
  const baseMs = opts.baseMs ?? defaultBaseMs;
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetchAllowed(url, init, opts.budget);
      if (!(opts.retryStatus ?? RETRYABLE)(res.status) || i === tries - 1) return res;
      const after = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 3000, baseMs * 6) : baseMs * 3 ** i);
    } catch (err) {
      if (err instanceof Error && FINAL.has(err.message)) throw err;
      lastErr = err;
      if (i === tries - 1) break;
      await sleep(baseMs * 3 ** i);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("network");
}
