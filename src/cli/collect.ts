import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { collectOnce, SINCE_OVERLAP_SECONDS } from "../collect/collect.js";
import { allRelays, ConfigError, loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { applyDeletions, describeDeletions } from "../preprocess/deletions.js";
import { integerAtLeast, rangeFromArgs, UsageError } from "./args.js";
import { formatTime, renderCollectReport } from "./collect-report.js";

const USAGE = `使い方: npm run collect -- [オプション]

各リレーから、前回の続き(初回は直近の時間幅)を 1 回だけ読み取り、手元の SQLite に保存する。
リレーには REQ と CLOSE しか送らない(投稿はしない)。

  --config <path>     設定ファイル(既定: config.yaml)
  --db <path>         SQLite のファイル(既定: data/digest.sqlite)
  --source <name>     設定の sources のうち使うもの(既定: 全部)
  --minutes <n>       まだ取ったことのないリレーで、いまから遡る分数(既定: 30)
  --from <時刻>       取る範囲の始まり。"2026-11-29 08:00" の形(このマシンの時間帯)
  --until <時刻>      取る範囲の終わり(この時刻は含まない)。省くといま。--from と一緒に使う
  --limit <n>         1 回の REQ の limit(既定: 200)
  --max-pages <n>     1 本のリレーに投げる REQ の回数の上限(既定: 5)
  --pause-ms <n>      REQ と REQ のあいだに空ける時間(既定: 500)
  --help              この説明を出す

2 回目以降は、リレーごとに前回取った位置の ${SINCE_OVERLAP_SECONDS / 60} 分前から取る(--minutes は効かない)。
--from を付けると、前回の位置に関係なくその範囲を取る(前回の位置は動かさない)。`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      config: { type: "string", default: "config.yaml" },
      db: { type: "string", default: "data/digest.sqlite" },
      source: { type: "string" },
      minutes: { type: "string", default: "30" },
      from: { type: "string" },
      until: { type: "string" },
      limit: { type: "string", default: "200" },
      "max-pages": { type: "string", default: "5" },
      "pause-ms": { type: "string", default: "500" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const minutes = integerAtLeast(1, "minutes", values.minutes);
  const limit = integerAtLeast(1, "limit", values.limit);
  const maxPages = integerAtLeast(1, "max-pages", values["max-pages"]);
  const pauseMs = integerAtLeast(0, "pause-ms", values["pause-ms"]);
  const now = Math.floor(Date.now() / 1000);
  const range = rangeFromArgs(values.from, values.until, now);

  const config = loadConfig(values.config);
  const sourceNames = values.source === undefined ? Object.keys(config.sources) : [values.source];
  const relays = new Set<string>();
  for (const name of sourceNames) {
    const source = config.sources[name];
    if (source === undefined) {
      throw new UsageError(
        `--source ${name} は設定にない(あるのは ${Object.keys(config.sources).join("、")})`,
      );
    }
    for (const url of source.relays) relays.add(url);
  }

  mkdirSync(dirname(values.db), { recursive: true });
  const db = openDatabase(values.db);
  try {
    const target =
      range === undefined
        ? `初回は直近 ${minutes} 分`
        : `${formatTime(range.from)}〜${formatTime(range.until)}`;
    console.log(
      `収集: リレー ${relays.size} 本(${target}、limit ${limit}、REQ は 1 本あたり最大 ${maxPages} 回)`,
    );
    console.log(`保存先: ${values.db}`);
    console.log("");
    const reports = await collectOnce({
      db,
      relays: [...relays],
      bucketSeconds: config.bucketSeconds,
      now,
      firstWindowSeconds: minutes * 60,
      limit,
      maxPages,
      pauseMs,
      ...(range === undefined ? {} : { range }),
    });
    console.log(renderCollectReport(db, reports, config.bucketSeconds));
    // 届いた削除依頼・消去依頼と、過ぎた有効期限を反映する(design.md 10 章)。
    console.log("");
    console.log(
      describeDeletions(applyDeletions(db, allRelays(config), Math.floor(Date.now() / 1000))),
    );
    return reports.every((report) => report.outcome === "failed") ? 1 : 0;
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
