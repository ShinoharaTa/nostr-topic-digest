import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bucketStartOf,
  bucketsOverlapping,
  type Coverage,
  mergeCoverage,
  missingRanges,
  readCoverage,
  recordCoverage,
} from "../collect/coverage.js";
import { type Db, openDatabase } from "../db/database.js";

const LEN = 1800;
const B = 1_800_000_000; // 区間の境界に乗る時刻
const bucket = { from: B, until: B + LEN };
const min = (n: number) => B + n * 60;

describe("bucketStartOf / bucketsOverlapping", () => {
  it("時刻を区間の開始に丸める", () => {
    expect(bucketStartOf(B, LEN)).toBe(B);
    expect(bucketStartOf(B + 1, LEN)).toBe(B);
    expect(bucketStartOf(B + LEN - 1, LEN)).toBe(B);
    expect(bucketStartOf(B + LEN, LEN)).toBe(B + LEN);
  });

  it("範囲と重なる区間を古い順に返す。終わりの時刻ちょうどから始まる区間は含めない", () => {
    expect(bucketsOverlapping({ from: min(10), until: min(20) }, LEN)).toEqual([B]);
    expect(bucketsOverlapping({ from: min(10), until: min(30) }, LEN)).toEqual([B]);
    expect(bucketsOverlapping({ from: min(10), until: min(31) }, LEN)).toEqual([B, B + LEN]);
    expect(bucketsOverlapping({ from: min(-1), until: min(61) }, LEN)).toEqual([
      B - LEN,
      B,
      B + LEN,
      B + 2 * LEN,
    ]);
    expect(bucketsOverlapping({ from: min(10), until: min(10) }, LEN)).toEqual([]);
  });
});

describe("mergeCoverage", () => {
  it("何も取れなければ missing。既存の行はそのまま", () => {
    expect(mergeCoverage(bucket, undefined, null)).toEqual({ status: "missing", covered: null });
    const partial: Coverage = { status: "partial", covered: { from: min(0), until: min(10) } };
    expect(mergeCoverage(bucket, partial, null)).toBe(partial);
    expect(mergeCoverage(bucket, partial, { from: min(-20), until: min(-10) })).toBe(partial);
  });

  it("区間の全体が取れたら complete", () => {
    expect(mergeCoverage(bucket, undefined, { from: min(-5), until: min(35) })).toEqual({
      status: "complete",
      covered: bucket,
    });
  });

  it("区間の途中から始めた初回は、取れた範囲をそのまま持つ", () => {
    expect(mergeCoverage(bucket, undefined, { from: min(2), until: min(12) })).toEqual({
      status: "partial",
      covered: { from: min(2), until: min(12) },
    });
  });

  it("前回の続きにつながる範囲は足し合わせ、区間の終わりまで届いたら先頭の欠けだけが残る", () => {
    let coverage = mergeCoverage(bucket, undefined, { from: min(2), until: min(12) });
    coverage = mergeCoverage(bucket, coverage, { from: min(2), until: min(20) });
    expect(coverage.covered).toEqual({ from: min(2), until: min(20) });
    coverage = mergeCoverage(bucket, coverage, { from: min(10), until: min(35) });
    expect(coverage).toEqual({ status: "partial", covered: { from: min(2), until: min(30) } });
    expect(missingRanges(bucket, coverage)).toEqual([{ from: min(0), until: min(2) }]);
  });

  it("先頭から取れていて、続きで終わりまで届いたら complete", () => {
    let coverage = mergeCoverage(bucket, undefined, { from: min(-10), until: min(5) });
    expect(coverage).toEqual({ status: "partial", covered: { from: min(0), until: min(5) } });
    coverage = mergeCoverage(bucket, coverage, { from: min(-5), until: min(31) });
    expect(coverage).toEqual({ status: "complete", covered: bucket });
  });

  it("つながらない範囲は新しい側だけを残す(間を取れたことにしない)", () => {
    const first = mergeCoverage(bucket, undefined, { from: min(0), until: min(5) });
    const later = mergeCoverage(bucket, first, { from: min(15), until: min(25) });
    expect(later).toEqual({ status: "partial", covered: { from: min(15), until: min(25) } });
    expect(missingRanges(bucket, later)).toEqual([
      { from: min(0), until: min(15) },
      { from: min(25), until: min(30) },
    ]);

    const older = mergeCoverage(bucket, later, { from: min(0), until: min(5) });
    expect(older).toEqual(later);
  });

  it("complete は元に戻らない", () => {
    const complete: Coverage = { status: "complete", covered: bucket };
    expect(mergeCoverage(bucket, complete, { from: min(3), until: min(4) })).toBe(complete);
    expect(missingRanges(bucket, complete)).toEqual([]);
  });

  it("missing の区間は全体が欠け", () => {
    expect(missingRanges(bucket, { status: "missing", covered: null })).toEqual([bucket]);
  });
});

describe("recordCoverage", () => {
  const RELAY = "wss://a.example";
  let db: Db;

  beforeEach(() => {
    db = openDatabase(":memory:");
    db.prepare("INSERT INTO relay_state (relay_url, updated_at) VALUES (?, ?)").run(RELAY, B);
  });

  afterEach(() => {
    db.close();
  });

  it("取ろうとした範囲と重なる区間ごとに 1 行を書く", () => {
    const requested = { from: min(-10), until: min(40) };
    recordCoverage(db, RELAY, LEN, requested, requested, min(40));

    expect(readCoverage(db, B - LEN, RELAY)).toEqual({
      status: "partial",
      covered: { from: min(-10), until: min(0) },
    });
    expect(readCoverage(db, B, RELAY)).toEqual({ status: "complete", covered: bucket });
    expect(readCoverage(db, B + LEN, RELAY)).toEqual({
      status: "partial",
      covered: { from: min(30), until: min(40) },
    });
    expect(db.prepare("SELECT count(*) FROM coverage").pluck().get()).toBe(3);
  });

  it("取れなかった回は missing を書き、あとで取れたら上書きする。取れている行は下げない", () => {
    const requested = { from: min(0), until: min(40) };
    recordCoverage(db, RELAY, LEN, requested, null, min(40));
    expect(readCoverage(db, B, RELAY)).toEqual({ status: "missing", covered: null });

    recordCoverage(db, RELAY, LEN, requested, requested, min(41));
    expect(readCoverage(db, B, RELAY)).toEqual({ status: "complete", covered: bucket });

    recordCoverage(db, RELAY, LEN, requested, null, min(42));
    expect(readCoverage(db, B, RELAY)).toEqual({ status: "complete", covered: bucket });
    expect(readCoverage(db, B + LEN, RELAY)?.status).toBe("partial");
  });

  it("途中までしか取れなかった回は、取れた範囲だけを書く", () => {
    recordCoverage(
      db,
      RELAY,
      LEN,
      { from: min(0), until: min(30) },
      { from: min(20), until: min(30) },
      min(30),
    );
    const coverage = readCoverage(db, B, RELAY);
    expect(coverage).toEqual({ status: "partial", covered: { from: min(20), until: min(30) } });
    expect(missingRanges(bucket, coverage as Coverage)).toEqual([{ from: min(0), until: min(20) }]);
  });
});
