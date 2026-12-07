// LINE の Webhook を受けて、Notion「LINE 受信箱」に入れる Worker

import { acceptEvents, type Env, errMsg, type LineEvent, processAccepted, retryPending } from "./handler";
import { verifySignature } from "./line";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/webhook") return new Response("Not Found", { status: 404 });
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    // LINE の Webhook は数 KB。署名を確かめる前に巨大な本文を読まない
    if (Number(request.headers.get("content-length") ?? 0) > 1024 * 1024) return new Response("Payload Too Large", { status: 413 });
    const raw = await request.text();
    if (raw.length > 1024 * 1024) return new Response("Payload Too Large", { status: 413 });
    const ok = await verifySignature(raw, request.headers.get("x-line-signature"), env.LINE_CHANNEL_SECRET);
    if (!ok) return new Response("Unauthorized", { status: 401 });

    let events: LineEvent[] = [];
    try {
      events = ((JSON.parse(raw) as { events?: LineEvent[] }).events ?? []);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    // 先に KV に預ける。預けられなければ 500 で LINE に送り直してもらう
    const start = Date.now();
    let accepted: Awaited<ReturnType<typeof acceptEvents>>;
    try {
      accepted = await acceptEvents(events, env, start);
    } catch (err) {
      console.error("accept failed", errMsg(err));
      return new Response("Try Again", { status: 500 });
    }
    // 200 を返し、Notion への保存はそのあとで1件ずつ行う（入りきらない分は預けたまま定期処理へ）
    ctx.waitUntil(processAccepted(accepted, env, start).catch((err) => console.error("events failed", errMsg(err))));
    return new Response("OK");
  },

  // 30分ごと（wrangler.jsonc の triggers）。失敗して預けた分をやり直す
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      retryPending(env)
        .then((r) => {
          if (r.done || r.left) console.log("retry", r.done, "done", r.left, "left");
        })
        .catch((err) => console.error("retry run failed", errMsg(err))),
    );
  },
} satisfies ExportedHandler<Env>;
