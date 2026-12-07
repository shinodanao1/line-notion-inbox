// scripts/create-notion-db.mjs が作る列と、Worker が書き込む列がずれていないか
import { describe, expect, it } from "vitest";
import { buildPage, type InboxKind } from "../src/notion";

const script = "../scripts/create-notion-db.mjs";

describe("Notion のデータベースの形", () => {
  it("Worker が書く列は、どれもスクリプトが作る列にあり、型も合う", async () => {
    const { SCHEMA } = await import(script);
    const page = buildPage("db", {
      title: "t",
      text: "x",
      kind: "画像",
      url: "https://example.com",
      eventId: "e",
      receivedAt: "2026-12-03T00:00:00.000Z",
      fileUploadId: "f",
      fileName: "a.jpg",
    }) as { properties: Record<string, Record<string, unknown>> };

    for (const [name, value] of Object.entries(page.properties)) {
      expect(SCHEMA, name).toHaveProperty(name);
      expect(Object.keys(SCHEMA[name])[0], name).toBe(Object.keys(value)[0]);
    }
  });

  it("種類と状態の選択肢がそろっている", async () => {
    const { SCHEMA } = await import(script);
    const names = (k: string) => SCHEMA[k].select.options.map((o: { name: string }) => o.name);
    const kinds: InboxKind[] = ["テキスト", "画像", "ファイル", "位置", "その他"];
    expect(names("種類")).toEqual(kinds);
    expect(names("状態")).toContain("未整理");
  });

  it("ページの URL から ID を取り出す", async () => {
    const { pageIdFrom } = await import(script);
    const id = "0123456789abcdef".repeat(2); // 見本の ID（本物の ID は書かない）
    expect(pageIdFrom(`https://www.notion.so/My-Inbox-${id}?v=${"fedcba9876543210".repeat(2)}`)).toBe(id);
    expect(pageIdFrom("01234567-89ab-cdef-0123-456789abcdef")).toBe(id);
    expect(pageIdFrom("not a url")).toBeUndefined();
  });
});

describe("100-block limit (M-1)", () => {
  it("never exceeds 100 blocks and leaves a visible notice when truncating", () => {
    const links = Array.from({ length: 5 }, (_, i) => ({ url: `https://e.com/${i}`, source: "Web" as const, title: "t", text: "x".repeat(2000 * 30) }));
    const page = buildPage("db", { kind: "テキスト", title: "t", text: "m", receivedAt: "2026-01-01T00:00:00Z", eventId: "e", links } as never) as { children: { paragraph?: { rich_text: { text: { content: string } }[] } }[] };
    expect(page.children).toHaveLength(100);
    expect(page.children[99]?.paragraph?.rich_text[0]?.text.content).toContain("上限");
  });
  it("leaves small pages untouched", () => {
    const page = buildPage("db", { kind: "テキスト", title: "t", text: "m", receivedAt: "2026-01-01T00:00:00Z", eventId: "e" } as never) as { children: unknown[] };
    expect(page.children).toHaveLength(1);
  });
});
