import type { RelayReport } from "../collect/collect.js";
import {
  bucketsOverlapping,
  missingRanges,
  type Range,
  readCoverage,
} from "../collect/coverage.js";
import type { Db } from "../db/database.js";

const OUTCOME_LABEL: Record<RelayReport["outcome"], string> = {
  complete: "取れた",
  truncated: "打ち切り",
  failed: "失敗",
};

/** 時刻(秒)を「月/日 時:分:秒」にする。timeZone を省くと、動かしているマシンの時間帯。 */
export function formatTime(ts: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ts * 1000));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("month")}/${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

function formatRange(range: Range, timeZone?: string): string {
  return `${formatTime(range.from, timeZone)}〜${formatTime(range.until, timeZone)}`;
}

function relayLine(report: RelayReport, timeZone?: string): string {
  const head = `[${OUTCOME_LABEL[report.outcome]}] ${report.relayUrl}`;
  const counts = `届いた ${report.received} 件(新規 ${report.added} 件)、REQ ${report.requests} 回`;
  const lines = [`${head}  ${counts}`];
  lines.push(
    report.fetched === null
      ? `    取れた範囲: なし(頼んだ範囲 ${formatRange(report.requested, timeZone)})`
      : `    取れた範囲: ${formatRange(report.fetched, timeZone)}`,
  );
  if (report.outcome === "truncated") {
    lines.push(
      `    REQ の回数の上限で打ち切った。${formatTime(report.requested.from, timeZone)} からの古い側は取れていない`,
    );
  }
  if (report.error !== undefined) lines.push(`    理由: ${report.error}`);
  if (report.invalid > 0 || report.outOfFilter > 0) {
    lines.push(
      `    捨てたもの: 形か署名が不正 ${report.invalid} 件、頼んだ範囲の外 ${report.outOfFilter} 件`,
    );
  }
  return lines.join("\n");
}

function coverageLines(
  db: Db,
  reports: readonly RelayReport[],
  bucketSeconds: number,
  timeZone?: string,
): string[] {
  const starts = new Set<number>();
  for (const report of reports) {
    for (const start of bucketsOverlapping(report.requested, bucketSeconds)) starts.add(start);
  }

  interface Row {
    from: number;
    until: number;
    buckets: number;
    tally: { complete: number; partial: number; missing: number };
    /** 欠け方 → その欠け方をしているリレー。欠け方が同じリレーは 1 行にまとめる。 */
    relaysByGap: Map<string, string[]>;
  }
  const rows: Row[] = [];
  for (const start of [...starts].sort((a, b) => a - b)) {
    const bucket = { from: start, until: start + bucketSeconds };
    const tally = { complete: 0, partial: 0, missing: 0 };
    const relaysByGap = new Map<string, string[]>();
    for (const report of reports) {
      const coverage = readCoverage(db, start, report.relayUrl) ?? {
        status: "missing" as const,
        covered: null,
      };
      tally[coverage.status]++;
      if (coverage.status === "complete") continue;
      const gap =
        coverage.status === "missing"
          ? "全部が欠け"
          : `${missingRanges(bucket, coverage)
              .map((range) => formatRange(range, timeZone))
              .join("、")} が欠け`;
      const host = report.relayUrl.replace(/^wss?:\/\//, "");
      relaysByGap.set(gap, [...(relaysByGap.get(gap) ?? []), host]);
    }

    // 同じ状況が続く区間は 1 行にまとめる。途中まで取れた区間は、欠けの時刻が区間ごとに違うのでまとめない。
    const signature = (row: Pick<Row, "tally" | "relaysByGap">) =>
      JSON.stringify([row.tally, [...row.relaysByGap]]);
    const previous = rows.at(-1);
    if (
      previous !== undefined &&
      previous.until === bucket.from &&
      tally.partial === 0 &&
      previous.tally.partial === 0 &&
      signature(previous) === signature({ tally, relaysByGap })
    ) {
      previous.until = bucket.until;
      previous.buckets++;
    } else {
      rows.push({ ...bucket, buckets: 1, tally, relaysByGap });
    }
  }

  const lines: string[] = [];
  for (const row of rows) {
    const span = row.buckets > 1 ? `(${row.buckets} 区間)` : "";
    lines.push(
      `  ${formatRange(row, timeZone)}${span}  取れた ${row.tally.complete} 本、途中まで ${row.tally.partial} 本、取れていない ${row.tally.missing} 本`,
    );
    for (const [gap, hosts] of row.relaysByGap) {
      lines.push(`      ${gap}: ${hosts.join("、")}`);
    }
  }
  return lines;
}

/** 1 回の収集の結果を、コンソールに出す文章にする。 */
export function renderCollectReport(
  db: Db,
  reports: readonly RelayReport[],
  bucketSeconds: number,
  timeZone?: string,
): string {
  const lines: string[] = ["リレーごとの結果"];
  for (const report of reports) lines.push(relayLine(report, timeZone));

  const added = reports.reduce((sum, report) => sum + report.added, 0);
  const total = db.prepare("SELECT count(*) FROM events").pluck().get() as number;
  const authors = db.prepare("SELECT count(DISTINCT pubkey) FROM events").pluck().get() as number;
  const byKind = db
    .prepare("SELECT kind, count(*) AS n FROM events GROUP BY kind ORDER BY kind")
    .all() as { kind: number; n: number }[];
  lines.push("");
  lines.push(`今回増えたイベント: ${added} 件`);
  lines.push(
    `手元の合計: ${total} 件(${byKind.map((row) => `kind ${row.kind}: ${row.n}`).join("、") || "なし"})、投稿者 ${authors} 人`,
  );

  lines.push("");
  lines.push(
    "区間ごとの取得状況(今回頼んだ範囲にかかる区間。同じ状況が続く区間は 1 行にまとめる。進行中の区間は終わりの側が欠けと出る)",
  );
  lines.push(...coverageLines(db, reports, bucketSeconds, timeZone));
  return lines.join("\n");
}
