import { closeSync, existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { syncTopics } from "../analyze/topics.js";
import { allRelays, ConfigError, loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { exportTopic } from "../export/export.js";
import { applyDeletions, describeDeletions } from "../preprocess/deletions.js";
import { preprocessRange } from "../preprocess/preprocess.js";
import { integerAtLeast, rangeFromArgs, UsageError } from "./args.js";

const USAGE = `使い方: npm run export -- --topic <id> --from <時刻> --until <時刻> --out <jsonl> [オプション]

1 つの話題について、期間の前後を含めた投稿と判定結果を JSON Lines で書き出す(形は schemas/export-v1.json)。
流れの抽出(nostr-flow-extract)はこれを読む。リレーには取りに行かない。

  --config <path>         設定ファイル(既定: config.yaml)。topics に話題を書いておく
  --db <path>             SQLite のファイル(既定: data/digest.sqlite)
  --topic <id>            書き出す話題。設定に話題が 1 つだけなら省ける
  --from <時刻>           期間の始まり。"2026-11-29 08:00" の形(このマシンの時間帯)
  --until <時刻>          期間の終わり(この時刻は含まない)。省くといま
  --around-hours <時間>   期間の前後に広げて書き出す長さ(既定: 24)。流れの抽出は前後 1 日を使う
  --out <path>            書き出す先
  --help                  この説明を出す`;

function main(): number {
  const { values } = parseArgs({
    options: {
      config: { type: "string", default: "config.yaml" },
      db: { type: "string", default: "data/digest.sqlite" },
      topic: { type: "string" },
      from: { type: "string" },
      until: { type: "string" },
      "around-hours": { type: "string", default: "24" },
      out: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const now = Math.floor(Date.now() / 1000);
  const window = rangeFromArgs(values.from, values.until, now);
  if (window === undefined) throw new UsageError("--from で期間の始まりを指定する");
  const aroundHours = integerAtLeast(0, "around-hours", values["around-hours"]);
  if (values.out === undefined) throw new UsageError("--out で書き出す先を指定する");

  const config = loadConfig(values.config);
  const ids = config.topics.map((topic) => topic.id).join("、") || "なし";
  const topic =
    values.topic === undefined
      ? config.topics.length === 1
        ? config.topics[0]
        : undefined
      : config.topics.find((candidate) => candidate.id === values.topic);
  if (topic === undefined) {
    throw new UsageError(
      values.topic === undefined
        ? `--topic で話題を選ぶ(設定にあるのは ${ids})`
        : `--topic ${values.topic} は設定にない(あるのは ${ids})`,
    );
  }
  if (!existsSync(values.db)) {
    throw new UsageError(`${values.db} がない。先に npm run collect と npm run analyze を動かす`);
  }

  const db = openDatabase(values.db);
  try {
    // 消された投稿と、有効期限の過ぎた投稿を書き出さないよう、先に削除の反映をする。
    console.log(describeDeletions(applyDeletions(db, allRelays(config), now)));
    const aroundSeconds = aroundHours * 3600;
    preprocessRange(db, { from: window.from - aroundSeconds, until: window.until + aroundSeconds });
    const topicVersion = syncTopics(db, [topic], now).get(topic.id) as number;

    mkdirSync(dirname(values.out), { recursive: true });
    const fd = openSync(values.out, "w");
    const counts = { coverage: 0, profile: 0, post: 0, matched: 0 };
    try {
      for (const line of exportTopic({
        db,
        topic,
        topicVersion,
        window,
        aroundSeconds,
        bucketSeconds: config.bucketSeconds,
        now,
      })) {
        writeSync(fd, `${JSON.stringify(line)}\n`);
        if (line.type === "header") continue;
        counts[line.type]++;
        if (line.type === "post" && line.match !== null) counts.matched++;
      }
    } finally {
      closeSync(fd);
    }
    console.log(
      `${values.out}: 投稿 ${counts.post} 件(うち話題 ${topic.id} の判定が付いたもの ${counts.matched} 件)、プロフィール ${counts.profile} 人、取得状況 ${counts.coverage} 行(話題の定義は版 ${topicVersion})`,
    );
    return 0;
  } finally {
    db.close();
  }
}

try {
  process.exitCode = main();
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
