import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, openDatabase } from "../db/database.js";
import { preprocessRange } from "../preprocess/preprocess.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const P = "1".repeat(64);

let db: Db;

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(() => {
  db.close();
});

function add(id: string, createdAt: number, kind: number, content: string, tags: string[][]) {
  db.prepare(
    `INSERT INTO events (id, pubkey, created_at, kind, content, tags, received_at)
     VALUES (?, ?, ?, ?, ?, ?, 0)`,
  ).run(id, P, createdAt, kind, content, JSON.stringify(tags));
}

const links = () =>
  db.prepare("SELECT event_id, type, target FROM links ORDER BY event_id, type, target").all();

describe("preprocessRange", () => {
  it("範囲内のイベントのつながりを links に入れる", () => {
    add(A, 100, 1, "https://example.com/ #x", [["t", "x"]]);
    add(B, 200, 1, "返信", [["e", A, "", "root"]]);
    add(C, 300, 6, "", [["e", A]]);

    expect(preprocessRange(db, { from: 0, until: 1000 })).toEqual({ events: 3, linksAdded: 5 });
    expect(links()).toEqual([
      { event_id: A, type: "hashtag", target: "x" },
      { event_id: A, type: "url", target: "https://example.com/" },
      { event_id: B, type: "reply", target: A },
      { event_id: B, type: "root", target: A },
      { event_id: C, type: "repost", target: A },
    ]);
  });

  it("範囲は from 以上 until 未満", () => {
    add(A, 99, 1, "", [["t", "before"]]);
    add(B, 100, 1, "", [["t", "first"]]);
    add(C, 200, 1, "", [["t", "end"]]);

    expect(preprocessRange(db, { from: 100, until: 200 })).toEqual({ events: 1, linksAdded: 1 });
    expect(links()).toEqual([{ event_id: B, type: "hashtag", target: "first" }]);
  });

  it("もう一度動かしても増えない", () => {
    add(A, 100, 1, "", [["t", "x"]]);
    preprocessRange(db, { from: 0, until: 1000 });
    expect(preprocessRange(db, { from: 0, until: 1000 })).toEqual({ events: 1, linksAdded: 0 });
    expect(links()).toHaveLength(1);
  });

  it("消した投稿は見ない", () => {
    add(A, 100, 1, "", [["t", "x"]]);
    db.prepare("UPDATE events SET content = '', deleted_at = 1 WHERE id = ?").run(A);
    expect(preprocessRange(db, { from: 0, until: 1000 })).toEqual({ events: 0, linksAdded: 0 });
  });
});
