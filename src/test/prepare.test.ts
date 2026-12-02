import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONTRACT_VERSION, LIMITS } from "../analyze/contract.js";
import { MAX_TEXT_CHARS, prepareBucket } from "../analyze/prepare.js";
import { syncTopics } from "../analyze/topics.js";
import type { TopicConfig } from "../config.js";
import { type Db, openDatabase } from "../db/database.js";
import { preprocessRange } from "../preprocess/preprocess.js";

const LEN = 1800;
const B = 1_800_000_000;
const BUCKET = { from: B, until: B + LEN };
const TOPIC: TopicConfig = {
  id: "nostrasia",
  name: "Nostrasia",
  description: "イベントの話",
  include: ["nostrasia"],
  exclude: [],
  lanes: [],
};

const id = (n: number) => n.toString(16).padStart(64, "0");
const ALICE = id(0xa1);
const BOB = id(0xb0);

let db: Db;

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(() => {
  db.close();
});

function add(n: number, pubkey: string, at: number, content: string, tags: string[][] = []) {
  db.prepare(
    `INSERT INTO events (id, pubkey, created_at, kind, content, tags, received_at)
     VALUES (?, ?, ?, 1, ?, ?, 0)`,
  ).run(id(n), pubkey, at, content, JSON.stringify(tags));
}

function addBucket(start: number, status: string) {
  db.prepare(
    `INSERT INTO buckets (start_at, end_at, status, contract_version, receipt_path, updated_at)
     VALUES (?, ?, ?, 1, 'r.json', 0)`,
  ).run(start, start + LEN, status);
}

function addCluster(label: string, lastPostAt: number, members: number[], bucketStart: number) {
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO clusters (label, description, first_post_at, last_post_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 0)`,
    )
    .run(label, `${label}の説明`, lastPostAt, lastPostAt);
  for (const n of members) {
    db.prepare(
      "INSERT INTO cluster_posts (event_id, cluster_id, bucket_start) VALUES (?, ?, ?)",
    ).run(id(n), lastInsertRowid, bucketStart);
  }
  return Number(lastInsertRowid);
}

function prepare(topics: TopicConfig[] = [TOPIC]) {
  preprocessRange(db, { from: 0, until: B + 10 * LEN });
  return prepareBucket(db, BUCKET, LEN, topics, syncTopics(db, topics, 0));
}

describe("prepareBucket: 載せる投稿", () => {
  it("区間内の kind 1 を時刻の順に、通し番号と投稿者の番号で載せる", () => {
    add(1, ALICE, B + 10, "一つめ", [["t", "Nostr"]]);
    add(2, BOB, B + 20, "二つめ");
    add(3, ALICE, B + 30, "三つめ");
    add(4, ALICE, B - 1, "前の区間");
    add(5, ALICE, B + LEN, "次の区間");
    db.prepare("UPDATE events SET kind = 6 WHERE id = ?").run(id(2));

    const { input, postIds } = prepare();

    expect(input.contract_version).toBe(CONTRACT_VERSION);
    expect(input.bucket).toEqual({ start: B, end: B + LEN });
    expect(input.limits).toEqual(LIMITS);
    expect(input.posts).toEqual([
      {
        no: "p1",
        author: "a1",
        at: B + 10,
        text: "一つめ",
        reply_to: null,
        quotes: [],
        thread: null,
        hashtags: ["nostr"],
        late: false,
        cluster_hint: null,
        parent_topics: [],
      },
      {
        no: "p2",
        author: "a1",
        at: B + 30,
        text: "三つめ",
        reply_to: null,
        quotes: [],
        thread: null,
        hashtags: [],
        late: false,
        cluster_hint: null,
        parent_topics: [],
      },
    ]);
    expect([...postIds]).toEqual([
      ["p1", id(1)],
      ["p2", id(3)],
    ]);
    // 入力に 64 桁の ID や公開鍵は出てこない。
    expect(JSON.stringify(input)).not.toMatch(/[0-9a-f]{64}/);
  });

  it("消した投稿、除外リストの人の投稿、判定に回し済みの投稿は載せない", () => {
    add(1, ALICE, B + 10, "残る");
    add(2, ALICE, B + 20, "消した");
    add(3, BOB, B + 30, "除外の人");
    add(4, ALICE, B + 40, "回し済み");
    db.prepare("UPDATE events SET content = '', deleted_at = 1 WHERE id = ?").run(id(2));
    db.prepare("INSERT INTO ignore (pubkey, reason, created_at) VALUES (?, 'bot', 0)").run(BOB);
    addBucket(B, "prepared");
    db.prepare("INSERT INTO bucket_posts (event_id, bucket_start) VALUES (?, ?)").run(id(4), B);

    expect(prepare().input.posts.map((post) => post.text)).toEqual(["残る"]);
  });

  it("長い本文は上限で切る", () => {
    add(1, ALICE, B + 10, "あ".repeat(MAX_TEXT_CHARS + 5));
    const [post] = prepare().input.posts;
    expect([...(post?.text ?? "")]).toHaveLength(MAX_TEXT_CHARS + 1);
    expect(post?.text.endsWith("…")).toBe(true);
  });

  it("確定済みの区間に属していて、まだ判定に回していない投稿は late として先頭に載せる", () => {
    add(1, ALICE, B - LEN + 10, "遅れて届いた");
    add(2, ALICE, B - 2 * LEN + 10, "未解析の区間のもの");
    add(3, ALICE, B + 10, "この区間");
    addBucket(B - LEN, "committed");
    addBucket(B - 2 * LEN, "rejected");

    expect(prepare().input.posts.map((post) => [post.no, post.text, post.late])).toEqual([
      ["p1", "遅れて届いた", true],
      ["p2", "この区間", false],
    ]);
  });
});

describe("prepareBucket: つながり", () => {
  it("返信先が入力の中にあれば番号で指し、同じスレッドに印を付ける", () => {
    add(1, ALICE, B + 10, "根");
    add(2, BOB, B + 20, "返信", [["e", id(1), "", "root"]]);
    add(3, ALICE, B + 30, "返信への返信", [
      ["e", id(1), "", "root"],
      ["e", id(2), "", "reply"],
    ]);
    add(4, BOB, B + 40, "引用", [["q", id(1)]]);
    add(5, BOB, B + 50, "単発");
    add(6, BOB, B + 60, "手元にない投稿への返信", [["e", id(99), "", "root"]]);

    const posts = prepare().input.posts;
    expect(posts.map((post) => [post.no, post.reply_to, post.thread])).toEqual([
      ["p1", null, "t1"],
      ["p2", "p1", "t1"],
      ["p3", "p2", "t1"],
      ["p4", null, "t1"],
      ["p5", null, null],
      ["p6", null, null],
    ]);
    // 引用先は、入力の中にあるものだけを番号で指す。
    expect(posts.map((post) => post.quotes)).toEqual([[], [], [], ["p1"], [], []]);
  });

  it("返信先がすでにかたまりや話題に入っていれば、手がかりとして載せる", () => {
    add(1, ALICE, B - LEN + 10, "nostrasia の話");
    add(2, BOB, B + 10, "返信", [["e", id(1), "", "root"]]);
    add(3, BOB, B + 20, "関係ない投稿");
    addBucket(B - LEN, "committed");
    db.prepare("INSERT INTO bucket_posts (event_id, bucket_start) VALUES (?, ?)").run(
      id(1),
      B - LEN,
    );
    const cluster = addCluster("イベント", B - LEN + 10, [1], B - LEN);
    const versions = syncTopics(db, [TOPIC], 0);
    db.prepare(
      `INSERT INTO topic_posts (topic_id, event_id, topic_version, confidence, reason, bucket_start)
       VALUES ('nostrasia', ?, ?, 0.9, '語を含む', ?)`,
    ).run(id(1), versions.get("nostrasia"), B - LEN);

    const { input } = prepare();
    expect(input.posts.map((post) => [post.text, post.cluster_hint, post.parent_topics])).toEqual([
      ["返信", `c${cluster}`, ["nostrasia"]],
      ["関係ない投稿", null, []],
    ]);
  });
});

describe("prepareBucket: かたまりと話題", () => {
  it("直近 6 時間に動いていたかたまりだけを、新しい順に載せる", () => {
    add(1, ALICE, B + 10, "この区間");
    const recent = addCluster("最近", B - 600, [], B);
    const edge = addCluster("6 時間ちょうど", B - 6 * 3600, [], B);
    addCluster("古い", B - 6 * 3600 - 1, [], B);
    addCluster("先の区間", B + LEN + 10, [], B);

    expect(prepare().input.clusters).toEqual([
      { id: `c${recent}`, label: "最近", description: "最近の説明" },
      { id: `c${edge}`, label: "6 時間ちょうど", description: "6 時間ちょうどの説明" },
    ]);
  });

  it("返信先が入っているかたまりは、古くても載せる", () => {
    add(1, ALICE, B - 20 * LEN, "昔の根");
    add(2, BOB, B + 10, "久しぶりの返信", [["e", id(1), "", "root"]]);
    addBucket(B - 20 * LEN, "committed");
    db.prepare("INSERT INTO bucket_posts (event_id, bucket_start) VALUES (?, ?)").run(
      id(1),
      B - 20 * LEN,
    );
    const old = addCluster("昔の話", B - 20 * LEN, [1], B - 20 * LEN);

    const { input } = prepare();
    expect(input.clusters.map((cluster) => cluster.id)).toEqual([`c${old}`]);
    expect(input.posts[0]?.cluster_hint).toBe(`c${old}`);
  });

  it("設定の話題と、判定に使う定義の版を載せる", () => {
    const { input, topicVersions } = prepare();
    expect(input.topics).toEqual([
      {
        id: "nostrasia",
        name: "Nostrasia",
        description: "イベントの話",
        include: ["nostrasia"],
        exclude: [],
        lanes: [],
      },
    ]);
    expect([...topicVersions]).toEqual([["nostrasia", 1]]);
  });

  it("投稿が 1 件もなくても、空の入力ができる", () => {
    const { input, postIds } = prepare([]);
    expect(input.posts).toEqual([]);
    expect(input.topics).toEqual([]);
    expect(postIds.size).toBe(0);
  });

  it("DB を書き換えない", () => {
    add(1, ALICE, B + 10, "この区間");
    preprocessRange(db, { from: 0, until: B + LEN });
    const versions = syncTopics(db, [TOPIC], 0);
    const before = db.pragma("data_version", { simple: true });
    const changes = db.prepare("SELECT total_changes()").pluck().get();
    prepareBucket(db, BUCKET, LEN, [TOPIC], versions);
    expect(db.pragma("data_version", { simple: true })).toBe(before);
    expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
  });
});

describe("prepareBucket: レーン", () => {
  it("話題のレーンを入力に載せる", () => {
    const lanes = [
      { id: "talk", name: "発表", description: "登壇への反応", default: false, include: [] },
      { id: "venue", name: "ひとこと", description: "", default: true, include: [] },
    ];
    add(1, ALICE, B + 10, "この区間");
    expect(prepare([{ ...TOPIC, lanes }]).input.topics[0]?.lanes).toEqual(lanes);
  });
});

describe("syncTopics", () => {
  const versionsOf = () =>
    db.prepare("SELECT id, version, name FROM topics ORDER BY id, version").all();

  it("初めての話題は版 1。変わっていなければ増えない", () => {
    expect([...syncTopics(db, [TOPIC], 1)]).toEqual([["nostrasia", 1]]);
    expect([...syncTopics(db, [TOPIC], 2)]).toEqual([["nostrasia", 1]]);
    expect(versionsOf()).toEqual([{ id: "nostrasia", version: 1, name: "Nostrasia" }]);
  });

  it("レーンが変わっても版を上げる", () => {
    syncTopics(db, [TOPIC], 1);
    const lanes = [{ id: "venue", name: "ひとこと", description: "", default: true, include: [] }];
    expect([...syncTopics(db, [{ ...TOPIC, lanes }], 2)]).toEqual([["nostrasia", 2]]);
    expect([...syncTopics(db, [{ ...TOPIC, lanes }], 3)]).toEqual([["nostrasia", 2]]);
    expect(db.prepare("SELECT lanes FROM topics WHERE version = 2").pluck().get()).toBe(
      JSON.stringify(lanes),
    );
  });

  it("定義が変わったら、前の版を残したまま版を上げる", () => {
    syncTopics(db, [TOPIC], 1);
    const changed = { ...TOPIC, include: ["nostrasia", "のすあじ"] };
    expect([...syncTopics(db, [changed], 2)]).toEqual([["nostrasia", 2]]);
    expect([...syncTopics(db, [{ ...changed, name: "のすあじ" }], 3)]).toEqual([["nostrasia", 3]]);
    expect(versionsOf()).toEqual([
      { id: "nostrasia", version: 1, name: "Nostrasia" },
      { id: "nostrasia", version: 2, name: "Nostrasia" },
      { id: "nostrasia", version: 3, name: "のすあじ" },
    ]);
  });
});
