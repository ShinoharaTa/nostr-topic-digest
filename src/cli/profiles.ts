import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { collectProfiles } from "../collect/profiles.js";
import { ConfigError, loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { FlowInputError } from "../flow/build.js";
import { digestAuthors } from "../flow/from-db.js";
import { UsageError } from "./args.js";

const USAGE = `使い方: npm run profiles -- --digest <slug> [オプション]

まとめに載る人のプロフィール(名前とアイコンの URL)を、リレーから読み取って保存する。
リレーには REQ と CLOSE しか送らない。頼むのは、まとめに載る人のぶんだけ。

  --digest <slug>     設定の digests のまとめ
  --config <path>     設定ファイル(既定: config.yaml)
  --db <path>         SQLite のファイル(既定: data/digest.sqlite)
  --source <name>     設定の sources のうち使うもの(既定: 全部)
  --refresh           すでに持っている人のぶんも取り直す
  --help              この説明を出す`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      digest: { type: "string" },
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
  if (values.digest === undefined) throw new UsageError("--digest でまとめを指定する");

  const config = loadConfig(values.config);
  const digest = config.digests.find((candidate) => candidate.slug === values.digest);
  if (digest === undefined) {
    const slugs = config.digests.map((candidate) => candidate.slug).join("、") || "なし";
    throw new UsageError(`--digest ${values.digest} は設定にない(あるのは ${slugs})`);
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
    const authors = digestAuthors(db, digest, config.topics);
    const known = new Set(db.prepare("SELECT pubkey FROM profiles").pluck().all() as string[]);
    const pubkeys = values.refresh ? authors : authors.filter((pubkey) => !known.has(pubkey));
    console.log(
      `まとめ ${digest.slug} に載る人 ${authors.length} 人のうち、${pubkeys.length} 人のプロフィールを取りに行く`,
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
  if (
    error instanceof ConfigError ||
    error instanceof UsageError ||
    error instanceof FlowInputError
  ) {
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
