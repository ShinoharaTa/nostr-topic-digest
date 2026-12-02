import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { oneLine, renderTopicReport } from "../cli/topic-report.js";
import { recordCoverage } from "../collect/coverage.js";
import type { TopicConfig } from "../config.js";
import { type Db, openDatabase } from "../db/database.js";
import { preprocessRange } from "../preprocess/preprocess.js";
import { buildTopicReport } from "../topics/topic-report.js";

const TZ = "Asia/Tokyo";
const LEN = 1800;
const B = 1_800_000_000; // 2027-01-15 17:00:00 JST
const RANGE = { from: B, until: B + 2 * 3600 };
const TOPIC: TopicConfig = {
  id: "nostrasia",
  name: "Nostrasia",
  description: "",
  include: ["nostrasia", "のすあじ"],
  exclude: [],
  lanes: [],
};

const id = (n: number) => n.toString(16).padStart(64, "0");
const ALICE = id(0xa1);
const BOB = id(0xb0);
const CAROL = id(0xc0);

let db: Db;

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(() => {
  db.close();
});

function add(
  n: number,
  pubkey: string,
  secondsAfter: number,
  content: string,
  tags: string[][] = [],
  kind = 1,
) {
  db.prepare(
    `INSERT INTO events (id, pubkey, created_at, kind, content, tags, received_at)
     VALUES (?, ?, ?, ?, ?, ?, 0)`,
  ).run(id(n), pubkey, B + secondsAfter, kind, content, JSON.stringify(tags));
}

function build() {
  preprocessRange(db, RANGE);
  return buildTopicReport(db, TOPIC, RANGE, LEN);
}

describe("buildTopicReport", () => {
  beforeEach(() => {
    // 1 時間め: 語を含む投稿 2 件(alice、bob)、その返信 1 件(carol)、関係ない投稿 1 件。
    add(1, ALICE, 60, "Nostrasia 会場ついた https://example.com/map", [["t", "nostrasia2026"]]);
    add(2, BOB, 120, "のすあじ楽しい #Nostrasia", [["t", "nostrasia"]]);
    add(3, CAROL, 180, "いいな", [["e", id(1), "", "root"]]);
    add(4, CAROL, 240, "晩ごはん https://example.org/");
    // 2 時間め: 語を含む投稿 1 件(alice)、そのリポスト 1 件(bob)、関係ない投稿 1 件。
    add(5, ALICE, 3700, "nostrasia 2 日目 https://example.com/map");
    add(6, BOB, 3800, "", [["e", id(5), "wss://r.example"]], 6);
    add(7, BOB, 3900, "眠い");
    // 範囲の外。
    add(8, ALICE, -10, "nostrasia 前夜");
    add(9, ALICE, 7200, "nostrasia 後");
  });

  it("語を含む投稿、つながりで拾った投稿、リポストを分けて数える", () => {
    const report = build();
    expect(report.total).toEqual({ posts: 6, authors: 3 });
    expect(report.direct).toEqual({ posts: 3, authors: 2 });
    expect(report.connected).toEqual({ posts: 1, authors: 1 });
    expect(report.matched).toEqual({ posts: 4, authors: 3 });
    expect(report.reposts).toEqual({ posts: 1, authors: 1 });
  });

  it("語ごと、1 時間ごと、人ごとに数える", () => {
    const report = build();
    expect(report.terms).toEqual([
      { term: "nostrasia", posts: 3 },
      { term: "のすあじ", posts: 1 },
    ]);
    expect(report.hours).toEqual([
      { start: B, matched: 3, total: 4 },
      { start: B + 3600, matched: 1, total: 2 },
    ]);
    expect(report.authors).toEqual([
      { pubkey: ALICE, posts: 2 },
      { pubkey: BOB, posts: 1 },
      { pubkey: CAROL, posts: 1 },
    ]);
  });

  it("当たった投稿の URL とハッシュタグを数える(関係ない投稿のものは入らない)", () => {
    const report = build();
    expect(report.urls).toEqual([{ target: "https://example.com/map", posts: 2 }]);
    expect(report.hashtags).toEqual([
      { target: "nostrasia", posts: 1 },
      { target: "nostrasia2026", posts: 1 },
    ]);
  });

  it("当たった投稿を古い順に並べ、当たり方と理由を付ける", () => {
    const report = build();
    expect(report.posts.map((post) => [post.id, post.kind])).toEqual([
      [id(1), "direct"],
      [id(2), "direct"],
      [id(3), "connected"],
      [id(5), "direct"],
      [id(6), "repost"],
    ]);
    expect(report.posts[2]?.reason).toBe("当たった投稿への返信");
  });

  it("消した投稿は数えない", () => {
    db.prepare("UPDATE events SET content = '', deleted_at = 1 WHERE id = ?").run(id(2));
    const report = build();
    // bob には「眠い」が残るので、投稿者は 3 人のまま。
    expect(report.total).toEqual({ posts: 5, authors: 3 });
    expect(report.direct).toEqual({ posts: 2, authors: 1 });
  });

  it("取得状況をリレーごとに数える", () => {
    for (const url of ["wss://a.example", "wss://b.example"]) {
      db.prepare("INSERT INTO relay_state (relay_url, updated_at) VALUES (?, 0)").run(url);
    }
    recordCoverage(db, "wss://a.example", LEN, RANGE, RANGE, 0);
    recordCoverage(db, "wss://b.example", LEN, RANGE, { from: B + 600, until: B + LEN }, 0);

    expect(build().coverage).toEqual([
      { relayUrl: "wss://a.example", complete: 4, partial: 0, missing: 0 },
      { relayUrl: "wss://b.example", complete: 0, partial: 1, missing: 3 },
    ]);
  });
});

describe("renderTopicReport", () => {
  beforeEach(() => {
    add(1, ALICE, 60, "Nostrasia 会場ついた\nhttps://example.com/map", [["t", "nostrasia2026"]]);
    add(2, BOB, 120, "いいな", [["e", id(1), "", "root"]]);
    add(3, CAROL, 3700, "晩ごはん");
    db.prepare(
      "INSERT INTO relay_state (relay_url, updated_at) VALUES ('wss://a.example', 0)",
    ).run();
    recordCoverage(db, "wss://a.example", LEN, RANGE, { from: B, until: B + 3 * LEN }, 0);
  });

  it("件数、割合、1 時間ごと、取得状況を出す", () => {
    const text = renderTopicReport(build(), { timeZone: TZ });

    expect(text).toContain("話題: Nostrasia(nostrasia)");
    expect(text).toContain("期間: 01/15 17:00:00〜01/15 19:00:00");
    expect(text).toContain("手がかりの語: nostrasia、のすあじ");
    expect(text).toContain("期間内の投稿(kind 1): 3 件、投稿者 3 人");
    expect(text).toContain("  語を含む投稿:         1 件(1 人)  全体の 33.3%");
    expect(text).toContain("  つながりで拾った投稿: 1 件(1 人)");
    expect(text).toContain("  合わせて:             2 件(2 人)  全体の 66.7%、投稿者の 66.7%");
    expect(text).toContain("  語を含む投稿のリポスト(kind 6 / 16): 0 件(0 人)");
    expect(text).toContain("  nostrasia: 1 件");
    expect(text).toContain("  のすあじ: 0 件");
    expect(text).toContain(`  01/15 17時     2 /    2  ${"#".repeat(30)}`);
    expect(text).toContain("  01/15 18時     0 /    1");
    expect(text).toContain(`  ${ALICE.slice(0, 8)}  1 件`);
    expect(text).toContain("  #nostrasia2026  1 件");
    expect(text).toContain("  https://example.com/map  1 件");
    expect(text).toContain("取得状況(期間にかかる区間 4 個のうち、取れている数)");
    expect(text).toContain("  a.example: 3 個(途中まで 0 個、取れていない 1 個)");
    expect(text).not.toContain("当たった投稿(古い順");
  });

  it("list を付けると、当たった投稿を 1 件 1 行で並べる(本文の改行は空白にする)", () => {
    const text = renderTopicReport(build(), { timeZone: TZ, list: true });
    expect(text).toContain(
      `  01/15 17:01:00  [語] ${ALICE.slice(0, 8)}  Nostrasia 会場ついた https://example.com/map`,
    );
    expect(text).toContain(`  01/15 17:02:00  [つながり] ${BOB.slice(0, 8)}  いいな`);
  });

  it("当たる投稿がなくても、0 件として出す", () => {
    db.prepare("DELETE FROM events").run();
    add(1, ALICE, 60, "晩ごはん");
    const text = renderTopicReport(build(), { timeZone: TZ });
    expect(text).toContain("  語を含む投稿:         0 件(0 人)  全体の 0.0%");
    expect(text).toContain("  01/15 17時     0 /    1");
  });
});

describe("oneLine", () => {
  it("改行と連続する空白を 1 つの空白にする", () => {
    expect(oneLine("a\n\nb\t c  ", 100)).toBe("a b c");
  });

  it("端末を操作する制御文字を落とす", () => {
    expect(oneLine("a\u001b[31mb\u0007c\u009bd", 100)).toBe("a [31mb c d");
  });

  it("max 文字で切り、切ったことが分かるようにする(絵文字を途中で割らない)", () => {
    expect(oneLine("あいうえお", 3)).toBe("あいう…");
    expect(oneLine("あいう", 3)).toBe("あいう");
    expect(oneLine("😀😀😀", 2)).toBe("😀😀…");
  });
});
