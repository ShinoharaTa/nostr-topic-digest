import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, openDatabase, schemaVersion } from "../db/database.js";
import { MIGRATIONS } from "../db/migrations.js";

describe("openDatabase", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ntd-db-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("新しいファイルを最新の版まで進め、WAL と外部キーを有効にする", () => {
    const db = openDatabase(join(dir, "a.sqlite"));
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    db.close();
  });

  it("開き直しても移行をやり直さず、中身が残る", () => {
    const path = join(dir, "b.sqlite");
    const first = openDatabase(path);
    first
      .prepare("INSERT INTO relay_state (relay_url, updated_at) VALUES (?, ?)")
      .run("wss://relay.example", 1);
    first.close();

    const second = openDatabase(path);
    expect(schemaVersion(second)).toBe(MIGRATIONS.length);
    expect(second.prepare("SELECT relay_url FROM relay_state").all()).toEqual([
      { relay_url: "wss://relay.example" },
    ]);
    second.close();
  });

  it("版 1 のデータベースを開くと、中身を残したまま coverage の列名が変わる", () => {
    const path = join(dir, "v1.sqlite");
    const old = openDatabase(path, MIGRATIONS.slice(0, 1));
    old
      .prepare("INSERT INTO relay_state (relay_url, updated_at) VALUES ('wss://a.example', 1)")
      .run();
    old
      .prepare(
        `INSERT INTO coverage (bucket_start, relay_url, status, missing_from, missing_until, updated_at)
         VALUES (1800, 'wss://a.example', 'partial', 1800, 2400, 1)`,
      )
      .run();
    old.close();

    const db = openDatabase(path);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(db.prepare("SELECT status, covered_from, covered_until FROM coverage").all()).toEqual([
      { status: "partial", covered_from: 1800, covered_until: 2400 },
    ]);
    db.close();
  });

  it("版 2 のデータベースを開くと、links の中身を残したまま repost が入れられるようになる", () => {
    const path = join(dir, "v2.sqlite");
    const id = "a".repeat(64);
    const old = openDatabase(path, MIGRATIONS.slice(0, 2));
    old
      .prepare(
        `INSERT INTO events (id, pubkey, created_at, kind, content, tags, received_at)
         VALUES (?, ?, 1, 6, '', '[]', 1)`,
      )
      .run(id, "b".repeat(64));
    old.prepare("INSERT INTO links (event_id, type, target) VALUES (?, 'hashtag', 'x')").run(id);
    expect(() =>
      old.prepare("INSERT INTO links (event_id, type, target) VALUES (?, 'repost', ?)").run(id, id),
    ).toThrow(/CHECK/);
    old.close();

    const db = openDatabase(path);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    db.prepare("INSERT INTO links (event_id, type, target) VALUES (?, 'repost', ?)").run(id, id);
    expect(db.prepare("SELECT type, target FROM links ORDER BY type").all()).toEqual([
      { type: "hashtag", target: "x" },
      { type: "repost", target: id },
    ]);
    // 作り直しても、索引と、イベントを消したときに一緒に消える動きが残っている。
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'links'")
        .pluck()
        .all(),
    ).toContain("links_type_target");
    db.prepare("DELETE FROM events WHERE id = ?").run(id);
    expect(db.prepare("SELECT count(*) FROM links").pluck().get()).toBe(0);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    db.close();
  });

  it("版 4 のデータベースを開くと、話題と該当の行を残したままレーンの列が足される", () => {
    const path = join(dir, "v4.sqlite");
    const id = "a".repeat(64);
    const old = openDatabase(path, MIGRATIONS.slice(0, 4));
    old
      .prepare(
        `INSERT INTO events (id, pubkey, created_at, kind, content, tags, received_at)
         VALUES (?, ?, 1, 1, '', '[]', 1)`,
      )
      .run(id, "b".repeat(64));
    old
      .prepare(
        `INSERT INTO topics (id, version, name, description, include, exclude, created_at)
         VALUES ('t', 1, 'T', '', '[]', '[]', 1)`,
      )
      .run();
    old
      .prepare(
        `INSERT INTO topic_posts (topic_id, event_id, topic_version, confidence, reason)
         VALUES ('t', ?, 1, 0.9, '語を含む')`,
      )
      .run(id);
    old.close();

    const db = openDatabase(path);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(db.prepare("SELECT id, lanes FROM topics").all()).toEqual([{ id: "t", lanes: "[]" }]);
    expect(db.prepare("SELECT reason, lane FROM topic_posts").all()).toEqual([
      { reason: "語を含む", lane: null },
    ]);
    expect(() => db.prepare("UPDATE topics SET lanes = '壊れた JSON'").run()).toThrow(/CHECK/);
    db.close();
  });

  it("版 5 のデータベースを開くと、プロフィールにボットの印の列が足される(既定は 0)", () => {
    const path = join(dir, "v5.sqlite");
    const old = openDatabase(path, MIGRATIONS.slice(0, 5));
    old
      .prepare(
        "INSERT INTO profiles (pubkey, name, picture, event_created_at, fetched_at) VALUES (?, 'a', NULL, 1, 1)",
      )
      .run("a".repeat(64));
    old.close();

    const db = openDatabase(path);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(db.prepare("SELECT name, bot FROM profiles").all()).toEqual([{ name: "a", bot: 0 }]);
    expect(() => db.prepare("UPDATE profiles SET bot = 2").run()).toThrow(/CHECK/);
    db.close();
  });

  it("コードより新しい版のデータベースは開かない", () => {
    const path = join(dir, "c.sqlite");
    const db = openDatabase(path);
    db.pragma(`user_version = ${MIGRATIONS.length + 1}`);
    db.close();
    expect(() => openDatabase(path)).toThrow(/より新しい/);
  });
});

describe("migrate", () => {
  it("当てていない移行だけを順に当て、当てた個数を返す", () => {
    const db = openDatabase(":memory:", ["CREATE TABLE a (x INTEGER)"]);
    expect(schemaVersion(db)).toBe(1);

    const applied = migrate(db, ["CREATE TABLE a (x INTEGER)", "CREATE TABLE b (y INTEGER)"]);
    expect(applied).toBe(1);
    expect(schemaVersion(db)).toBe(2);
    expect(migrate(db, ["CREATE TABLE a (x INTEGER)", "CREATE TABLE b (y INTEGER)"])).toBe(0);
    db.close();
  });

  it("失敗した移行は丸ごと巻き戻り、版はその手前で止まる", () => {
    const db = openDatabase(":memory:", ["CREATE TABLE a (x INTEGER)"]);
    const broken = "CREATE TABLE b (y INTEGER); CREATE TABLE a (x INTEGER);";

    expect(() => migrate(db, ["CREATE TABLE a (x INTEGER)", broken])).toThrow();
    expect(schemaVersion(db)).toBe(1);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .pluck()
      .all();
    expect(tables).toEqual(["a"]);
    db.close();
  });
});
