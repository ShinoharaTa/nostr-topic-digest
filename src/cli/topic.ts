import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { allRelays, ConfigError, loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { applyDeletions } from "../preprocess/deletions.js";
import { preprocessRange } from "../preprocess/preprocess.js";
import { buildTopicReport } from "../topics/topic-report.js";
import { rangeFromArgs, UsageError } from "./args.js";
import { renderTopicReport } from "./topic-report.js";

const USAGE = `使い方: npm run topic -- --from <時刻> [オプション]

手元に保存した投稿のうち、話題に当たるものを規則(手がかりの語と、返信・引用のつながり)で数える。
リレーには取りに行かない。先に npm run collect でその期間を取っておく。
判定役(agy)は使わないので、語を使わずにその話題を話している投稿は拾えない。

  --config <path>     設定ファイル(既定: config.yaml)。topics に話題を書いておく
  --db <path>         SQLite のファイル(既定: data/digest.sqlite)
  --topic <id>        数える話題。設定に話題が 1 つだけなら省ける
  --from <時刻>       数える範囲の始まり。"2026-11-29 08:00" の形(このマシンの時間帯)
  --until <時刻>      数える範囲の終わり(この時刻は含まない)。省くといま
  --list              当たった投稿を 1 件 1 行で並べる
  --help              この説明を出す`;

function main(): number {
  const { values } = parseArgs({
    options: {
      config: { type: "string", default: "config.yaml" },
      db: { type: "string", default: "data/digest.sqlite" },
      topic: { type: "string" },
      from: { type: "string" },
      until: { type: "string" },
      list: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const range = rangeFromArgs(values.from, values.until, Math.floor(Date.now() / 1000));
  if (range === undefined) throw new UsageError("--from で数える範囲の始まりを指定する");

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
  if (topic.include.length === 0) {
    throw new UsageError(
      `話題 ${topic.id} には手がかりの語(include)がないので、規則では数えられない`,
    );
  }
  if (!existsSync(values.db)) {
    throw new UsageError(`${values.db} がない。先に npm run collect で投稿を取る`);
  }

  const db = openDatabase(values.db);
  try {
    // つながり(返信・引用・ハッシュタグ)をまだ抜き出していない投稿があれば、ここで抜き出す。
    applyDeletions(db, allRelays(config), Math.floor(Date.now() / 1000));
    preprocessRange(db, range);
    const report = buildTopicReport(db, topic, range, config.bucketSeconds);
    console.log(renderTopicReport(report, { list: values.list }));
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
