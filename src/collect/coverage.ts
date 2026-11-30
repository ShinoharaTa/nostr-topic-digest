import type { Db } from "../db/database.js";

/** 時刻の範囲。from 以上 until 未満(秒)。 */
export interface Range {
  readonly from: number;
  readonly until: number;
}

export type CoverageStatus = "complete" | "partial" | "missing";

/** 区間 × リレーの取得状況。covered は、取れている範囲(最後に取れた時刻まで途切れなく続く部分)。 */
export interface Coverage {
  readonly status: CoverageStatus;
  readonly covered: Range | null;
}

const MISSING: Coverage = { status: "missing", covered: null };

/** ts を含む区間の開始時刻。 */
export function bucketStartOf(ts: number, bucketSeconds: number): number {
  return ts - (((ts % bucketSeconds) + bucketSeconds) % bucketSeconds);
}

/** range と重なる区間の開始時刻を、古い順に返す。 */
export function bucketsOverlapping(range: Range, bucketSeconds: number): number[] {
  const starts: number[] = [];
  if (range.until <= range.from) return starts;
  for (
    let start = bucketStartOf(range.from, bucketSeconds);
    start < range.until;
    start += bucketSeconds
  ) {
    starts.push(start);
  }
  return starts;
}

/**
 * 区間 bucket の取得状況 existing に、今回取れた範囲 fetched を重ねた結果を返す。
 *
 * 取れた範囲は 1 つだけ持つ。前の範囲と今回の範囲がつながらないときは、新しい側だけを残す
 * (取れていない部分を取れたことにはしない)。
 */
export function mergeCoverage(
  bucket: Range,
  existing: Coverage | undefined,
  fetched: Range | null,
): Coverage {
  const before = existing ?? MISSING;
  if (before.status === "complete" || fetched === null) return before;

  const from = Math.max(fetched.from, bucket.from);
  const until = Math.min(fetched.until, bucket.until);
  if (until <= from) return before;

  let covered: Range = { from, until };
  const old = before.covered;
  if (old !== null) {
    const touching = from <= old.until && old.from <= until;
    if (touching) {
      covered = { from: Math.min(from, old.from), until: Math.max(until, old.until) };
    } else if (old.until > until) {
      covered = old;
    }
  }

  const complete = covered.from <= bucket.from && covered.until >= bucket.until;
  return complete ? { status: "complete", covered: bucket } : { status: "partial", covered };
}

/** 区間のうち取れていない部分を、古い順に返す(0〜2 個)。 */
export function missingRanges(bucket: Range, coverage: Coverage): Range[] {
  if (coverage.status === "complete") return [];
  if (coverage.covered === null) return [bucket];
  const gaps: Range[] = [];
  if (coverage.covered.from > bucket.from) {
    gaps.push({ from: bucket.from, until: coverage.covered.from });
  }
  if (coverage.covered.until < bucket.until) {
    gaps.push({ from: coverage.covered.until, until: bucket.until });
  }
  return gaps;
}

interface CoverageRow {
  status: CoverageStatus;
  covered_from: number | null;
  covered_until: number | null;
}

function toCoverage(row: CoverageRow | undefined): Coverage | undefined {
  if (row === undefined) return undefined;
  const covered =
    row.covered_from !== null && row.covered_until !== null
      ? { from: row.covered_from, until: row.covered_until }
      : null;
  return { status: row.status, covered };
}

export function readCoverage(db: Db, bucketStart: number, relayUrl: string): Coverage | undefined {
  const row = db
    .prepare(
      "SELECT status, covered_from, covered_until FROM coverage WHERE bucket_start = ? AND relay_url = ?",
    )
    .get(bucketStart, relayUrl) as CoverageRow | undefined;
  return toCoverage(row);
}

/**
 * requested(取ろうとした範囲)と重なる区間すべてについて、取得状況を書き直す。
 * fetched は、そのうち実際に取れた範囲。1 件も取れなかったときは null。
 */
export function recordCoverage(
  db: Db,
  relayUrl: string,
  bucketSeconds: number,
  requested: Range,
  fetched: Range | null,
  now: number,
): void {
  const upsert = db.prepare(
    `INSERT INTO coverage (bucket_start, relay_url, status, covered_from, covered_until, updated_at)
     VALUES (@bucket_start, @relay_url, @status, @covered_from, @covered_until, @updated_at)
     ON CONFLICT (bucket_start, relay_url) DO UPDATE SET
       status = excluded.status,
       covered_from = excluded.covered_from,
       covered_until = excluded.covered_until,
       updated_at = excluded.updated_at`,
  );
  db.transaction(() => {
    for (const start of bucketsOverlapping(requested, bucketSeconds)) {
      const bucket = { from: start, until: start + bucketSeconds };
      const merged = mergeCoverage(bucket, readCoverage(db, start, relayUrl), fetched);
      upsert.run({
        bucket_start: start,
        relay_url: relayUrl,
        status: merged.status,
        covered_from: merged.covered?.from ?? null,
        covered_until: merged.covered?.until ?? null,
        updated_at: now,
      });
    }
  })();
}

/** 1 本のリレーについて、ある範囲にかかる区間がいくつ取れているか。 */
export interface RelayCoverageSummary {
  readonly relayUrl: string;
  readonly complete: number;
  readonly partial: number;
  readonly missing: number;
}

/**
 * range にかかる区間の取得状況を、リレーごとに数える。
 * 対象は、一度でも取りに行ったことのあるリレー(relay_state にあるもの)。記録のない区間は missing に数える。
 */
export function summarizeCoverage(
  db: Db,
  range: Range,
  bucketSeconds: number,
): RelayCoverageSummary[] {
  const starts = bucketsOverlapping(range, bucketSeconds);
  const relays = db
    .prepare("SELECT relay_url FROM relay_state ORDER BY relay_url")
    .pluck()
    .all() as string[];
  return relays.map((relayUrl) => {
    const tally = { complete: 0, partial: 0, missing: 0 };
    for (const start of starts) {
      tally[readCoverage(db, start, relayUrl)?.status ?? "missing"]++;
    }
    return { relayUrl, ...tally };
  });
}
