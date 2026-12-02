import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, openDatabase } from "../db/database.js";
import { applyDeletions } from "../preprocess/deletions.js";
import { preprocessRange } from "../preprocess/preprocess.js";

const NOW = 1_800_000_000;
const RELAY = "wss://relay.example";
const id = (n: number) => n.toString(16).padStart(64, "0");
const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);

let db: Db;

beforeEach(() => {
  db = openDatabase(":memory:");
  db.prepare(
    `INSERT INTO topics (id, version, name, description, include, exclude, lanes, created_at)
     VALUES ('t', 1, 'T', '', '[]', '[]', '[]', 0)`,
  ).run();
});

afterEach(() => {
  db.close();
});

function add(
  n: number,
  pubkey: string,
  createdAt: number,
  kind: number,
  content: string,
  tags: string[][] = [],
) {
  db.prepare(
    `INSERT OR IGNORE INTO events (id, pubkey, created_at, kind, content, tags, received_at)
     VALUES (?, ?, ?, ?, ?, ?, 0)`,
  ).run(id(n), pubkey, createdAt, kind, content, JSON.stringify(tags));
}

function match(n: number) {
  db.prepare(
    `INSERT INTO topic_posts (topic_id, event_id, topic_version, confidence, reason)
     VALUES ('t', ?, 1, 0.9, '本文を引いた理由')`,
  ).run(id(n));
}

const row = (n: number) =>
  db.prepare("SELECT content, tags, deleted_at FROM events WHERE id = ?").get(id(n)) as
    | { content: string; tags: string; deleted_at: number | null }
    | undefined;
const count = (sql: string, ...params: unknown[]) =>
  db
    .prepare(sql)
    .pluck()
    .get(...params) as number;
const apply = () => applyDeletions(db, [RELAY], NOW);

describe("applyDeletions: 削除依頼(NIP-09)", () => {
  it("同じ人の投稿の本文とタグを空にし、消した時刻を入れる。つながりと判定の結果も消す", () => {
    add(1, ALICE, 100, 1, "消したい投稿 https://example.com/ #nostr", [["t", "nostr"]]);
    add(2, ALICE, 200, 5, "誤爆", [
      ["e", id(1)],
      ["k", "1"],
    ]);
    preprocessRange(db, { from: 0, until: NOW });
    match(1);
    expect(count("SELECT count(*) FROM links WHERE event_id = ?", id(1))).toBe(2);

    expect(apply()).toEqual({ deleted: 1, vanished: 0, expired: 0, profiles: 0 });
    expect(row(1)).toEqual({ content: "", tags: "[]", deleted_at: NOW });
    expect(count("SELECT count(*) FROM links WHERE event_id = ?", id(1))).toBe(0);
    expect(count("SELECT count(*) FROM topic_posts WHERE event_id = ?", id(1))).toBe(0);
    // 削除依頼そのものは残す。
    expect(row(2)).toMatchObject({ content: "誤爆", deleted_at: null });
  });

  it("違う人の投稿を指す削除依頼では消さない", () => {
    add(1, ALICE, 100, 1, "ALICE の投稿");
    add(2, BOB, 200, 5, "", [["e", id(1)]]);
    expect(apply()).toEqual({ deleted: 0, vanished: 0, expired: 0, profiles: 0 });
    expect(row(1)).toMatchObject({ content: "ALICE の投稿", deleted_at: null });
  });

  it("削除依頼が先に届いていても、あとから投稿が届いたときに消す", () => {
    add(2, ALICE, 200, 5, "", [["e", id(1)]]);
    expect(apply().deleted).toBe(0);
    add(1, ALICE, 100, 1, "あとから届いた投稿");
    expect(apply().deleted).toBe(1);
    expect(row(1)?.deleted_at).toBe(NOW);
  });

  it("消した投稿は、もう一度届いても元に戻らない。何度動かしても結果は同じ", () => {
    add(1, ALICE, 100, 1, "消したい投稿");
    add(2, ALICE, 200, 5, "", [["e", id(1)]]);
    apply();
    add(1, ALICE, 100, 1, "消したい投稿");
    expect(row(1)).toMatchObject({ content: "", deleted_at: NOW });
    expect(apply()).toEqual({ deleted: 0, vanished: 0, expired: 0, profiles: 0 });
  });

  it("消した投稿をリポストした投稿に埋め込まれた本文も空にする(リポストそのものは消さない)", () => {
    add(1, ALICE, 100, 1, "消したい投稿");
    add(3, BOB, 150, 6, JSON.stringify({ content: "消したい投稿" }), [["e", id(1)]]);
    add(4, BOB, 160, 6, JSON.stringify({ content: "ほかの投稿" }), [["e", id(9)]]);
    add(2, ALICE, 200, 5, "", [["e", id(1)]]);
    preprocessRange(db, { from: 0, until: NOW });
    apply();
    expect(row(3)).toMatchObject({ content: "", deleted_at: null });
    expect(row(4)?.content).toContain("ほかの投稿");
  });

  it("e タグの形が違うものは無視する(大文字の ID、値のないタグ、a タグ)", () => {
    add(0xabc, ALICE, 100, 1, "投稿");
    add(2, ALICE, 200, 5, "", [["e", id(0xabc).toUpperCase()], ["e"], ["a", `1:${ALICE}:x`]]);
    expect(apply().deleted).toBe(0);
    expect(row(0xabc)?.deleted_at).toBeNull();
  });
});

describe("applyDeletions: 消去依頼(NIP-62)", () => {
  function profile(pubkey: string, at: number) {
    db.prepare(
      "INSERT INTO profiles (pubkey, name, picture, event_created_at, fetched_at) VALUES (?, '名前', NULL, ?, 0)",
    ).run(pubkey, at);
  }

  it("宛先が ALL_RELAYS なら、その人の依頼の時刻までのイベントとプロフィールを消す。あとの投稿は残す", () => {
    add(1, ALICE, 100, 1, "前の投稿");
    add(2, ALICE, 150, 6, JSON.stringify({ content: "x" }), [["e", id(9)]]);
    add(3, ALICE, 160, 5, "前の削除依頼", [["e", id(8)]]);
    add(4, ALICE, 300, 62, "消えます", [["relay", "ALL_RELAYS"]]);
    add(5, ALICE, 400, 1, "あとの投稿");
    add(6, BOB, 100, 1, "ほかの人の投稿");
    profile(ALICE, 120);

    expect(apply()).toEqual({ deleted: 0, vanished: 2, expired: 0, profiles: 1 });
    expect([
      row(1)?.deleted_at,
      row(2)?.deleted_at,
      row(5)?.deleted_at,
      row(6)?.deleted_at,
    ]).toEqual([NOW, NOW, null, null]);
    // 削除依頼と消去依頼は、本文だけ空にして残す(あとから届いた古い投稿に当てるため)。
    expect(row(3)).toMatchObject({ content: "", deleted_at: null });
    expect(row(4)).toMatchObject({ content: "消えます", deleted_at: null });
    expect(count("SELECT count(*) FROM profiles")).toBe(0);
  });

  it("宛先がこちらの読んでいるリレーなら消す(末尾の「/」と大文字小文字はそろえる)。ほかのリレー宛てなら消さない", () => {
    add(1, ALICE, 100, 1, "ALICE の投稿");
    add(2, BOB, 100, 1, "BOB の投稿");
    add(3, ALICE, 300, 62, "", [["relay", "WSS://Relay.Example/"]]);
    add(4, BOB, 300, 62, "", [["relay", "wss://other.example"]]);
    expect(apply().vanished).toBe(1);
    expect(row(1)?.deleted_at).toBe(NOW);
    expect(row(2)?.deleted_at).toBeNull();
  });

  it("消去依頼のあとに届いた古い投稿も消す。依頼のあとのプロフィールは残す", () => {
    add(3, ALICE, 300, 62, "", [["relay", "ALL_RELAYS"]]);
    profile(ALICE, 500);
    apply();
    add(1, ALICE, 100, 1, "あとから届いた古い投稿");
    expect(apply()).toEqual({ deleted: 0, vanished: 1, expired: 0, profiles: 0 });
    expect(count("SELECT count(*) FROM profiles")).toBe(1);
  });
});

describe("applyDeletions: 有効期限(NIP-40)", () => {
  it("有効期限が過ぎた投稿を消す。まだのものと、形の違うものは残す", () => {
    add(1, ALICE, 100, 1, "期限切れ", [["expiration", String(NOW)]]);
    add(2, ALICE, 100, 1, "まだ", [["expiration", String(NOW + 1)]]);
    add(3, ALICE, 100, 1, "形が違う", [["expiration", "あした"]]);
    add(4, ALICE, 100, 1, "期限なし");
    expect(apply()).toEqual({ deleted: 0, vanished: 0, expired: 1, profiles: 0 });
    expect([row(1), row(2), row(3), row(4)].map((r) => r?.deleted_at)).toEqual([
      NOW,
      null,
      null,
      null,
    ]);
    // 時間がたてば、まだだったものも消える。
    expect(applyDeletions(db, [RELAY], NOW + 1).expired).toBe(1);
  });
});
