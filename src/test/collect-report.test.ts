import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatTime, renderCollectReport } from "../cli/collect-report.js";
import { collectOnce } from "../collect/collect.js";
import { type Db, openDatabase } from "../db/database.js";
import { FakeRelay, newKey, signEvent } from "./helpers/fake-relay.js";

const TZ = "Asia/Tokyo";
const LEN = 1800;
const B = 1_800_000_000; // 2027-01-15 17:00:00 JST。区間の境界に乗る
const NOW = B + LEN + 300;

describe("formatTime", () => {
  it("月/日 時:分:秒 にする", () => {
    expect(formatTime(B, TZ)).toBe("01/15 17:00:00");
    expect(formatTime(B + 3661, TZ)).toBe("01/15 18:01:01");
    expect(formatTime(B, "UTC")).toBe("01/15 08:00:00");
  });
});

describe("renderCollectReport", () => {
  let db: Db;
  let relay: FakeRelay;

  beforeEach(async () => {
    db = openDatabase(":memory:");
    relay = await FakeRelay.start();
  });

  afterEach(async () => {
    await relay.stop();
    db.close();
  });

  it("リレーごとの結果、手元の合計、区間ごとの取得状況を出す", async () => {
    const key = newKey();
    relay.events = [
      signEvent(key, { created_at: NOW - 600, content: "a" }),
      signEvent(newKey(), { created_at: NOW - 500, content: "b" }),
      signEvent(key, { created_at: NOW - 400, kind: 6 }),
    ];
    const dead = await FakeRelay.start();
    await dead.stop();

    const reports = await collectOnce({
      db,
      relays: [relay.url, dead.url],
      bucketSeconds: LEN,
      now: NOW,
      firstWindowSeconds: 1200,
      limit: 100,
      maxPages: 5,
      connectTimeoutMs: 500,
      requestTimeoutMs: 200,
    });
    const text = renderCollectReport(db, reports, LEN, TZ);

    expect(text).toContain(`[取れた] ${relay.url}  届いた 3 件(新規 3 件)、REQ 2 回`);
    expect(text).toContain("    取れた範囲: 01/15 17:15:00〜01/15 17:35:00");
    expect(text).toContain(`[失敗] ${dead.url}  届いた 0 件(新規 0 件)、REQ 0 回`);
    expect(text).toContain("    取れた範囲: なし(頼んだ範囲 01/15 17:15:00〜01/15 17:35:00)");
    expect(text).toMatch(/ {4}理由: 接続できなかった/);
    expect(text).toContain("今回増えたイベント: 3 件");
    expect(text).toContain("手元の合計: 3 件(kind 1: 2、kind 6: 1)、投稿者 2 人");
    expect(text).toContain(
      "  01/15 17:00:00〜01/15 17:30:00  取れた 0 本、途中まで 1 本、取れていない 1 本",
    );
    const host = (url: string) => url.replace("ws://", "");
    expect(text).toContain(`      01/15 17:00:00〜01/15 17:15:00 が欠け: ${host(relay.url)}`);
    expect(text).toContain(`      全部が欠け: ${host(dead.url)}`);
    expect(text).toContain(`      01/15 17:35:00〜01/15 18:00:00 が欠け: ${host(relay.url)}`);
  });

  it("打ち切ったリレーには、古い側が取れていないことを書く", async () => {
    const key = newKey();
    relay.maxLimit = 2;
    relay.events = Array.from({ length: 6 }, (_, i) =>
      signEvent(key, { created_at: NOW - 600 + i * 10 }),
    );
    const reports = await collectOnce({
      db,
      relays: [relay.url],
      bucketSeconds: LEN,
      now: NOW,
      firstWindowSeconds: 1200,
      limit: 100,
      maxPages: 1,
      connectTimeoutMs: 500,
      requestTimeoutMs: 200,
    });
    const text = renderCollectReport(db, reports, LEN, TZ);

    expect(text).toContain(`[打ち切り] ${relay.url}  届いた 2 件(新規 2 件)、REQ 1 回`);
    expect(text).toContain(
      "    REQ の回数の上限で打ち切った。01/15 17:15:00 からの古い側は取れていない",
    );
  });
});

describe("renderCollectReport: 区間をまとめる", () => {
  it("同じ状況が続く区間は 1 行にまとめ、区間の数を添える", async () => {
    const db = openDatabase(":memory:");
    const relay = await FakeRelay.start();
    const dead = await FakeRelay.start();
    await dead.stop();
    try {
      relay.events = [signEvent(newKey(), { created_at: B + 100 })];
      const reports = await collectOnce({
        db,
        relays: [relay.url, dead.url],
        bucketSeconds: LEN,
        now: B + 10 * LEN,
        firstWindowSeconds: LEN,
        // 3 区間ちょうどと、4 つめの区間の先頭 10 分。
        range: { from: B, until: B + 3 * LEN + 600 },
        limit: 100,
        maxPages: 5,
        connectTimeoutMs: 500,
        requestTimeoutMs: 200,
      });
      const text = renderCollectReport(db, reports, LEN, TZ);
      const host = (url: string) => url.replace("ws://", "");

      expect(text).toContain(
        "  01/15 17:00:00〜01/15 18:30:00(3 区間)  取れた 1 本、途中まで 0 本、取れていない 1 本",
      );
      expect(text).toContain(
        "  01/15 18:30:00〜01/15 19:00:00  取れた 0 本、途中まで 1 本、取れていない 1 本",
      );
      expect(text).toContain(`      01/15 18:40:00〜01/15 19:00:00 が欠け: ${host(relay.url)}`);
      // 区間の行は 2 つだけ。
      expect(text.split("\n").filter((line) => /^ {2}\d\d\/\d\d /.test(line))).toHaveLength(2);
    } finally {
      await relay.stop();
      db.close();
    }
  });
});
