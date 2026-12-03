import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, openDatabase } from "../db/database.js";

/** docs/design.md 7 章「手元の SQLite」に載っているテーブル。 */
const DESIGN_TABLES = [
  "buckets",
  "cluster_posts",
  "clusters",
  "coverage",
  "event_relays",
  "events",
  "ignore",
  "links",
  "outbox",
  "profiles",
  "relay_state",
  "summaries",
  "topic_posts",
  "topics",
  "usage_log",
];

/** 設計の表に加えて、実装で足した表(bucket_posts: どの投稿をどの区間の判定に回したか)。 */
const ALL_TABLES = [...DESIGN_TABLES, "bucket_posts", "post_requests"].sort();

const RELAY_A = "wss://a.example";
const RELAY_B = "wss://b.example";
const BUCKET = 1_800_000_000; // 30 分の境界に乗る時刻
const AUTHOR = "a".repeat(64);

/** n から 64 桁の 16 進 ID を作る。 */
const hex = (n: number) => n.toString(16).padStart(64, "0");

let db: Db;

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(() => {
  db.close();
});

function addEvent(id: string, overrides: Record<string, unknown> = {}) {
  const row = {
    id,
    pubkey: AUTHOR,
    created_at: BUCKET + 60,
    kind: 1,
    content: "こんにちは",
    tags: "[]",
    received_at: BUCKET + 61,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO events (id, pubkey, created_at, kind, content, tags, received_at)
     VALUES (@id, @pubkey, @created_at, @kind, @content, @tags, @received_at)`,
  ).run(row);
}

function addRelay(url: string) {
  db.prepare("INSERT INTO relay_state (relay_url, updated_at) VALUES (?, ?)").run(url, BUCKET);
}

function addBucket(startAt: number) {
  db.prepare("INSERT INTO buckets (start_at, end_at, updated_at) VALUES (?, ?, ?)").run(
    startAt,
    startAt + 1800,
    startAt,
  );
}

function addCluster(label: string): number {
  const result = db
    .prepare(
      `INSERT INTO clusters (label, description, first_post_at, last_post_at, created_at, updated_at)
       VALUES (?, '説明', ?, ?, ?, ?)`,
    )
    .run(label, BUCKET, BUCKET, BUCKET, BUCKET);
  return Number(result.lastInsertRowid);
}

function addTopic(id: string, version: number) {
  db.prepare(
    `INSERT INTO topics (id, version, name, description, include, exclude, created_at)
     VALUES (?, ?, '名前', '説明', '[]', '[]', ?)`,
  ).run(id, version, BUCKET);
}

function count(table: string): number {
  return db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
}

describe("スキーマ", () => {
  it("設計の 7 章にある 15 テーブルと、bucket_posts と post_requests だけができる", () => {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .pluck()
      .all();
    expect(tables).toEqual(ALL_TABLES);
    expect(DESIGN_TABLES).toHaveLength(15);
  });

  it("どのテーブルも STRICT で、整数の列に文字列を入れられない", () => {
    const strict = db
      .prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND strict = 1")
      .pluck()
      .all() as string[];
    expect(strict.filter((name) => !name.startsWith("sqlite_")).sort()).toEqual(ALL_TABLES);
    expect(() => addEvent(hex(1), { created_at: "きのう" })).toThrow(/cannot store TEXT/);
  });

  it("外部キーの不整合がない", () => {
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });
});

describe("events / event_relays", () => {
  it("同じ投稿は 1 件にまとまり、見えたリレーは複数記録できる", () => {
    addRelay(RELAY_A);
    addRelay(RELAY_B);
    addEvent(hex(1));
    expect(() => addEvent(hex(1))).toThrow(/UNIQUE|PRIMARY KEY/);

    const seen = db.prepare(
      "INSERT INTO event_relays (event_id, relay_url, seen_at) VALUES (?, ?, ?)",
    );
    seen.run(hex(1), RELAY_A, BUCKET + 61);
    seen.run(hex(1), RELAY_B, BUCKET + 62);
    expect(() => seen.run(hex(1), RELAY_A, BUCKET + 63)).toThrow(/UNIQUE|PRIMARY KEY/);

    expect(count("events")).toBe(1);
    expect(count("event_relays")).toBe(2);
  });

  it("ID と公開鍵は小文字 16 進 64 桁だけを受け付ける", () => {
    expect(() => addEvent("abc")).toThrow(/CHECK/);
    expect(() => addEvent("A".repeat(64))).toThrow(/CHECK/);
    expect(() => addEvent("g".repeat(64))).toThrow(/CHECK/);
    expect(() => addEvent(hex(1), { pubkey: "npub1xxxx" })).toThrow(/CHECK/);
    expect(count("events")).toBe(0);
  });

  it("tags は JSON、kind は 0〜65535 だけを受け付ける", () => {
    expect(() => addEvent(hex(1), { tags: "[[" })).toThrow(/CHECK/);
    expect(() => addEvent(hex(2), { kind: 65536 })).toThrow(/CHECK/);
    addEvent(hex(3), { kind: 65535, tags: '[["t","nostr"]]' });
    expect(count("events")).toBe(1);
  });

  it("手元にない投稿や、登録していないリレーは event_relays に入らない", () => {
    addRelay(RELAY_A);
    addEvent(hex(1));
    const seen = db.prepare(
      "INSERT INTO event_relays (event_id, relay_url, seen_at) VALUES (?, ?, ?)",
    );
    expect(() => seen.run(hex(2), RELAY_A, BUCKET)).toThrow(/FOREIGN KEY/);
    expect(() => seen.run(hex(1), RELAY_B, BUCKET)).toThrow(/FOREIGN KEY/);
  });

  it("投稿の行を消すと、リレー・つながり・かたまり・話題の行も消える", () => {
    addRelay(RELAY_A);
    addBucket(BUCKET);
    addTopic("t1", 1);
    const cluster = addCluster("かたまり");
    addEvent(hex(1));
    addEvent(hex(2));
    for (const id of [hex(1), hex(2)]) {
      db.prepare("INSERT INTO event_relays (event_id, relay_url, seen_at) VALUES (?, ?, ?)").run(
        id,
        RELAY_A,
        BUCKET,
      );
      db.prepare("INSERT INTO links (event_id, type, target) VALUES (?, 'hashtag', 'nostr')").run(
        id,
      );
      db.prepare(
        "INSERT INTO cluster_posts (event_id, cluster_id, bucket_start) VALUES (?, ?, ?)",
      ).run(id, cluster, BUCKET);
      db.prepare(
        `INSERT INTO topic_posts (topic_id, event_id, topic_version, confidence, reason, bucket_start)
         VALUES ('t1', ?, 1, 0.9, '理由', ?)`,
      ).run(id, BUCKET);
    }

    db.prepare("DELETE FROM events WHERE id = ?").run(hex(1));

    for (const table of ["event_relays", "links", "cluster_posts", "topic_posts"]) {
      expect(count(table), table).toBe(1);
    }
    expect(count("clusters")).toBe(1);
  });
});

describe("coverage", () => {
  it("区間 × リレーで 1 行。状態は complete / partial / missing だけ", () => {
    addRelay(RELAY_A);
    const put = db.prepare(
      `INSERT INTO coverage (bucket_start, relay_url, status, covered_from, covered_until, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    put.run(BUCKET, RELAY_A, "partial", BUCKET, BUCKET + 1200, BUCKET + 1800);
    put.run(BUCKET + 1800, RELAY_A, "complete", null, null, BUCKET + 3600);
    put.run(BUCKET + 3600, RELAY_A, "missing", null, null, BUCKET + 5400);

    expect(() => put.run(BUCKET, RELAY_A, "complete", null, null, BUCKET)).toThrow(
      /UNIQUE|PRIMARY KEY/,
    );
    expect(() => put.run(BUCKET + 5400, RELAY_A, "ok", null, null, BUCKET)).toThrow(/CHECK/);
    expect(() => put.run(BUCKET + 5400, RELAY_B, "complete", null, null, BUCKET)).toThrow(
      /FOREIGN KEY/,
    );
    expect(count("coverage")).toBe(3);
  });
});

describe("links", () => {
  it("種類は 7 つだけ。同じつながりは 1 行にまとまる", () => {
    addEvent(hex(1));
    const put = db.prepare("INSERT INTO links (event_id, type, target) VALUES (?, ?, ?)");
    for (const type of ["root", "reply", "quote", "repost", "mention", "url", "hashtag"]) {
      put.run(hex(1), type, "x");
    }
    expect(() => put.run(hex(1), "url", "x")).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => put.run(hex(1), "like", "x")).toThrow(/CHECK/);
    expect(count("links")).toBe(7);
  });

  it("手元にない投稿を指す root を持てる", () => {
    addEvent(hex(1));
    db.prepare("INSERT INTO links (event_id, type, target) VALUES (?, 'root', ?)").run(
      hex(1),
      hex(999),
    );
    expect(count("links")).toBe(1);
  });
});

describe("buckets", () => {
  it("既定の状態は pending。知らない状態は入らない", () => {
    addBucket(BUCKET);
    expect(db.prepare("SELECT status FROM buckets").pluck().get()).toBe("pending");
    expect(() =>
      db.prepare("UPDATE buckets SET status = 'done' WHERE start_at = ?").run(BUCKET),
    ).toThrow(/CHECK/);
  });

  it("版とレシートの場所がなければ committed にできない", () => {
    addBucket(BUCKET);
    const commit = db.prepare(
      "UPDATE buckets SET status = 'committed', contract_version = ?, receipt_path = ? WHERE start_at = ?",
    );
    expect(() => commit.run(null, null, BUCKET)).toThrow(/CHECK/);
    expect(() => commit.run(1, null, BUCKET)).toThrow(/CHECK/);
    commit.run(1, "data/receipts/1800000000.json", BUCKET);
    expect(db.prepare("SELECT status FROM buckets").pluck().get()).toBe("committed");
  });

  it("終わりが始まりより後でなければ入らない", () => {
    expect(() =>
      db
        .prepare("INSERT INTO buckets (start_at, end_at, updated_at) VALUES (?, ?, ?)")
        .run(BUCKET, BUCKET, BUCKET),
    ).toThrow(/CHECK/);
  });
});

describe("clusters / cluster_posts", () => {
  it("同じ投稿を 2 つのかたまりには入れられない", () => {
    addBucket(BUCKET);
    addEvent(hex(1));
    const first = addCluster("ひとつめ");
    const second = addCluster("ふたつめ");
    const put = db.prepare(
      "INSERT INTO cluster_posts (event_id, cluster_id, bucket_start) VALUES (?, ?, ?)",
    );
    put.run(hex(1), first, BUCKET);
    expect(() => put.run(hex(1), second, BUCKET)).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(count("cluster_posts")).toBe(1);
  });

  it("ない区間・ないかたまりを指す行は入らない", () => {
    addBucket(BUCKET);
    addEvent(hex(1));
    const cluster = addCluster("かたまり");
    const put = db.prepare(
      "INSERT INTO cluster_posts (event_id, cluster_id, bucket_start) VALUES (?, ?, ?)",
    );
    expect(() => put.run(hex(1), cluster + 1, BUCKET)).toThrow(/FOREIGN KEY/);
    expect(() => put.run(hex(1), cluster, BUCKET + 1800)).toThrow(/FOREIGN KEY/);
  });
});

describe("topics / topic_posts", () => {
  it("話題は版ごとに 1 行。同じ版は重ねられない", () => {
    addTopic("t1", 1);
    addTopic("t1", 2);
    expect(() => addTopic("t1", 2)).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => addTopic("t2", 0)).toThrow(/CHECK/);
    expect(count("topics")).toBe(2);
  });

  it("確からしさは 0〜1。ない版の話題には付けられない。話題 × 投稿は 1 行", () => {
    addTopic("t1", 1);
    addEvent(hex(1));
    addEvent(hex(2));
    const put = db.prepare(
      `INSERT INTO topic_posts (topic_id, event_id, topic_version, confidence, reason)
       VALUES (?, ?, ?, ?, '理由')`,
    );
    put.run("t1", hex(1), 1, 1);
    expect(() => put.run("t1", hex(2), 1, 1.2)).toThrow(/CHECK/);
    expect(() => put.run("t1", hex(2), 1, -0.1)).toThrow(/CHECK/);
    expect(() => put.run("t1", hex(2), 2, 0.5)).toThrow(/FOREIGN KEY/);
    expect(() => put.run("t1", hex(1), 1, 0.5)).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(count("topic_posts")).toBe(1);
  });
});

describe("summaries", () => {
  const put = () =>
    db.prepare(
      `INSERT INTO summaries (kind, schedule_id, window_start, window_end, body, created_at)
       VALUES (?, ?, ?, ?, '要約', ?)`,
    );

  it("区間の要約は区間ごとに 1 つ", () => {
    put().run("bucket", "", BUCKET, BUCKET + 1800, BUCKET + 2400);
    expect(() => put().run("bucket", "", BUCKET, BUCKET + 1800, BUCKET + 2400)).toThrow(/UNIQUE/);
    expect(count("summaries")).toBe(1);
  });

  it("定時の要約には schedule_id が要り、区間の要約には付けられない", () => {
    put().run("scheduled", "morning", BUCKET, BUCKET + 32400, BUCKET + 32400);
    expect(() => put().run("scheduled", "", BUCKET, BUCKET + 32400, BUCKET)).toThrow(/CHECK/);
    expect(() => put().run("bucket", "morning", BUCKET, BUCKET + 1800, BUCKET)).toThrow(/CHECK/);
    expect(() => put().run("daily", "x", BUCKET, BUCKET + 1800, BUCKET)).toThrow(/CHECK/);
    expect(count("summaries")).toBe(1);
  });
});

describe("profiles / ignore", () => {
  it("公開鍵ごとに 1 行。公開鍵の形を確かめる", () => {
    const profile = db.prepare(
      "INSERT INTO profiles (pubkey, name, picture, event_created_at, fetched_at) VALUES (?, ?, ?, ?, ?)",
    );
    profile.run(AUTHOR, "名前", null, BUCKET, BUCKET);
    expect(() => profile.run(AUTHOR, "別名", null, BUCKET, BUCKET)).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => profile.run("xyz", "名前", null, BUCKET, BUCKET)).toThrow(/CHECK/);

    const ignore = db.prepare("INSERT INTO ignore (pubkey, reason, created_at) VALUES (?, ?, ?)");
    ignore.run(AUTHOR, "bot", BUCKET);
    expect(() => ignore.run(AUTHOR, "bot", BUCKET)).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => ignore.run("xyz", "bot", BUCKET)).toThrow(/CHECK/);
    expect(count("profiles")).toBe(1);
    expect(count("ignore")).toBe(1);
  });
});

describe("outbox / usage_log", () => {
  it("outbox は upsert と delete だけを、積んだ順の番号で持つ", () => {
    const put = db.prepare(
      "INSERT INTO outbox (target_table, op, row_key, payload, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    const first = put.run("posts", "upsert", '{"id":"x"}', '{"id":"x","content":"本文"}', BUCKET);
    const second = put.run("posts", "delete", '{"id":"x"}', null, BUCKET + 1);
    expect(Number(second.lastInsertRowid)).toBeGreaterThan(Number(first.lastInsertRowid));
    expect(() => put.run("posts", "replace", '{"id":"x"}', null, BUCKET)).toThrow(/CHECK/);
    expect(() => put.run("posts", "upsert", "id=x", null, BUCKET)).toThrow(/CHECK/);

    db.prepare("UPDATE outbox SET sent_at = ? WHERE id = ?").run(BUCKET + 2, first.lastInsertRowid);
    const unsent = db.prepare("SELECT op FROM outbox WHERE sent_at IS NULL ORDER BY id").all();
    expect(unsent).toEqual([{ op: "delete" }]);
  });

  it("usage_log に呼び出しのトークン数と結果を残せる", () => {
    db.prepare(
      `INSERT INTO usage_log
         (called_at, bucket_start, command, model, attempt, input_tokens, output_tokens,
          thinking_tokens, cache_read_tokens, duration_ms, result, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(BUCKET + 2400, BUCKET, '["fake-judge"]', null, 1, 100, 20, 0, 0, 12, "accepted", null);
    const row = db.prepare("SELECT attempt, input_tokens, result FROM usage_log").get();
    expect(row).toEqual({ attempt: 1, input_tokens: 100, result: "accepted" });
  });
});
