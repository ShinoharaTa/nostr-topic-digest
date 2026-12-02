import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { collectProfiles } from "../collect/profiles.js";
import { ConfigError, loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { topicAuthors } from "../topics/authors.js";
import { integerAtLeast, rangeFromArgs, UsageError } from "./args.js";

const USAGE = `使い方: npm run profiles -- --topic <id> --from <時刻> --until <時刻> [オプション]

話題に当たる投稿をした人のプロフィール(名前、アイコンの URL、ボットの自己申告)を、リレーから読み取って保存する。
リレーには REQ と CLOSE しか送らない。頼むのは、その人たちのぶんだけ。
npm run export と同じ --from と --until を渡すと、書き出しに載る参加者(前後 1 日に話題に当たる投稿をした人)になる。

  --topic <id>            話題。設定に話題が 1 つだけなら省ける
  --from <時刻>           期間の始まり。"2026-11-29 08:00" の形(このマシンの時間帯)
  --until <時刻>          期間の終わり(この時刻は含まない)。省くといま
  --around-hours <時間>   期間の前後に広げる長さ(既定: 24。npm run export と同じ)
  --min-confidence <数>   話題に当たったとみなす確からしさの下限(既定: 0.5)
  --config <path>     設定ファイル(既定: config.yaml)
  --db <path>         SQLite のファイル(既定: data/digest.sqlite)
  --source <name>     設定の sources のうち使うもの(既定: 全部)
  --refresh           すでに持っている人のぶんも取り直す
  --help              この説明を出す`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      topic: { type: "string" },
      from: { type: "string" },
      until: { type: "string" },
      "around-hours": { type: "string", default: "24" },
      "min-confidence": { type: "string", default: "0.5" },
      config: { type: "string", default: "config.yaml" },
      db: { type: "string", default: "data/digest.sqlite" },
      source: { type: "string" },
      refresh: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const window = rangeFromArgs(values.from, values.until, Math.floor(Date.now() / 1000));
  if (window === undefined) throw new UsageError("--from で期間の始まりを指定する");
  const around = integerAtLeast(0, "around-hours", values["around-hours"]) * 3600;
  const minConfidence = Number(values["min-confidence"]);
  if (!(minConfidence >= 0 && minConfidence <= 1)) {
    throw new UsageError("--min-confidence は 0 以上 1 以下の数にする");
  }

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
  if (!existsSync(values.db)) {
    throw new UsageError(`${values.db} がない。先に npm run collect と npm run analyze を動かす`);
  }

  const db = openDatabase(values.db);
  try {
    const authors = topicAuthors(
      db,
      topic.id,
      { from: window.from - around, until: window.until + around },
      minConfidence,
    );
    const known = new Set(db.prepare("SELECT pubkey FROM profiles").pluck().all() as string[]);
    const pubkeys = values.refresh ? authors : authors.filter((pubkey) => !known.has(pubkey));
    console.log(
      `話題 ${topic.id} に当たる投稿をした人 ${authors.length} 人のうち、${pubkeys.length} 人のプロフィールを取りに行く`,
    );
    if (pubkeys.length === 0) return 0;
    const report = await collectProfiles({
      db,
      relays: [...relays],
      pubkeys,
      now: Math.floor(Date.now() / 1000),
    });
    console.log(
      `届いた ${report.found} 人、保存した ${report.saved} 人、見つからなかった ${report.requested - report.found} 人(REQ ${report.requests} 回)`,
    );
    for (const error of report.errors) console.log(`  取れなかったリレー: ${error}`);
    return 0;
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
