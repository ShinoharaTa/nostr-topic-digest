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
