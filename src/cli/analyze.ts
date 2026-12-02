import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { analyzeBucket } from "../analyze/analyze.js";
import { syncTopics } from "../analyze/topics.js";
import { bucketsOverlapping } from "../collect/coverage.js";
import { allRelays, ConfigError, loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { ruleJudgeCommand } from "../judge/command.js";
import { applyDeletions, describeDeletions } from "../preprocess/deletions.js";
import { describeResult } from "./analyze-report.js";
import { integerAtLeast, rangeFromArgs, UsageError } from "./args.js";
import { formatTime } from "./collect-report.js";

const USAGE = `使い方: npm run analyze -- --from <時刻> [オプション]

手元に保存した投稿を 30 分の区間ごとに判定役へ渡し、検証を通った結果(かたまり・話題・要約)を
確定してレシートを残す。リレーには取りに行かない。先に npm run collect でその期間を取っておく。
確定した区間は 2 度解析しない(判定役を替えても解析し直さない)。

  --config <path>         設定ファイル(既定: config.yaml)
  --db <path>             SQLite のファイル(既定: data/digest.sqlite)
  --from <時刻>           解析する範囲の始まり。"2026-11-29 08:00" の形(このマシンの時間帯)
  --until <時刻>          解析する範囲の終わり。省くといま
  --judge rule            判定役に、規則だけの偽の判定役を使う(意味は見ない)。
                          付けなければ、設定の analyzer.command を使う
  --receipts <dir>        レシートを置く場所(既定: SQLite のファイルと同じ場所の receipts)
  --timeout-seconds <n>   判定役 1 回の待ち時間の上限(既定: 300)
  --help                  この説明を出す

終わってから analyzer.delay_minutes が過ぎていない区間は、まだ解析しない。`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      config: { type: "string", default: "config.yaml" },
      db: { type: "string", default: "data/digest.sqlite" },
      from: { type: "string" },
      until: { type: "string" },
      judge: { type: "string" },
      receipts: { type: "string" },
      "timeout-seconds": { type: "string", default: "300" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const now = Math.floor(Date.now() / 1000);
  const range = rangeFromArgs(values.from, values.until, now);
  if (range === undefined) throw new UsageError("--from で解析する範囲の始まりを指定する");
  const timeoutSeconds = integerAtLeast(1, "timeout-seconds", values["timeout-seconds"]);
  if (values.judge !== undefined && values.judge !== "rule") {
    throw new UsageError(`--judge に使えるのは rule だけ(${values.judge} は使えない)`);
  }

  const config = loadConfig(values.config);
  const command = values.judge === "rule" ? ruleJudgeCommand() : config.judgeCommand;
  if (command === null) {
    throw new UsageError("判定役がない。設定の analyzer.command に書くか、--judge rule を付ける");
  }
  if (!existsSync(values.db)) {
    throw new UsageError(`${values.db} がない。先に npm run collect で投稿を取る`);
  }
  const receiptsDir = values.receipts ?? join(dirname(values.db), "receipts");

  const all = bucketsOverlapping(range, config.bucketSeconds).map((start) => ({
    from: start,
    until: start + config.bucketSeconds,
  }));
  const buckets = all.filter((bucket) => bucket.until + config.delaySeconds <= now);

  const db = openDatabase(values.db);
  try {
    const judgeName = values.judge === "rule" ? "規則だけの偽の判定役" : command.join(" ");
    console.log(
      `解析: 区間 ${buckets.length} 個(${formatTime(range.from)}〜${formatTime(range.until)})、判定役: ${judgeName}`,
    );
    if (all.length > buckets.length) {
      console.log(`終わって間もない区間 ${all.length - buckets.length} 個は、まだ解析しない`);
    }
    console.log(`レシート: ${receiptsDir}`);
    console.log("");

    // 消された投稿を判定役に渡さないよう、先に削除の反映をする。
    console.log(describeDeletions(applyDeletions(db, allRelays(config), now)));
    console.log("");
    const topicVersions = syncTopics(db, config.topics, now);
    const tally = { committed: 0, rejected: 0, failed: 0, skipped: 0 };
    for (const bucket of buckets) {
      const result = await analyzeBucket({
        db,
        bucket,
        bucketSeconds: config.bucketSeconds,
        topics: config.topics,
        topicVersions,
        command,
        timeoutMs: timeoutSeconds * 1000,
        receiptsDir,
        now: () => Math.floor(Date.now() / 1000),
      });
      tally[result.status]++;
      console.log(describeResult(bucket, result));
      if (result.status === "failed") {
        // 認証切れや枠切れのときに呼び続けないよう、ここで止める。
        console.log("");
        console.log("判定役を動かせなかったので、残りの区間は解析していない");
        break;
      }
    }
    console.log("");
    console.log(
      `確定 ${tally.committed}、不採用(未解析のまま) ${tally.rejected}、失敗 ${tally.failed}、飛ばした ${tally.skipped}`,
    );
    return tally.failed > 0 || tally.rejected > 0 ? 1 : 0;
  } finally {
    db.close();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  if (error instanceof ConfigError || error instanceof UsageError) {
    console.error(error.message);
    process.exitCode = 2;
  } else if (error instanceof TypeError && "code" in error) {
    // parseArgs が知らないオプションなどで投げる。
    console.error(`${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
  } else {
    throw error;
  }
}
