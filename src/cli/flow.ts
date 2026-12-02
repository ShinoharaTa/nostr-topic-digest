import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { allRelays, ConfigError, loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { buildFlow, type FlowData, type FlowInput, FlowInputError } from "../flow/build.js";
import { flowInputFromDb } from "../flow/from-db.js";
import { renderFlowPage } from "../flow/page.js";
import { applyDeletions, describeDeletions } from "../preprocess/deletions.js";
import { TemplateError } from "../template/render.js";
import { UsageError } from "./args.js";

const USAGE = `使い方: npm run flow -- (--digest <slug> | --input <json> | --data <json>) --out <html>

流れのページ(投稿をそのまま時刻順に並べ、レーンに分けて見せるページ)を HTML に書き出す。
リレーには取りに行かない。

  --digest <slug>     設定の digests のまとめを、保存済みの判定結果から描く(先に npm run analyze で解析しておく)
  --config <path>     設定ファイル(既定: config.yaml)。--digest のときに使う
  --db <path>         SQLite のファイル(既定: data/digest.sqlite)。--digest のときに使う
  --input <json>      投稿の一覧と、レーン・期間・タイムテーブルを書いた入力。ここから行とレーンに振り分けて描く
                      (形は templates/flow/sample-input.json)
  --data <json>       振り分け済みのデータをそのまま描く(形は templates/flow/sample.json)
  --out <html>        書き出す先
  --template <name>   使うテンプレート(既定: まとめの template。--input と --data では flow)
  --publish           公開用に書き出す(--digest のとき)。参加者のほかの投稿を入れない
                      (画面で隠していても HTML の中には入ってしまうため)
  --help              この説明を出す

PNG にするには: node tools/shot.mjs <html> <png> --width 375`;

function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new UsageError(`${path} を読めない`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(`${path} を JSON として読めない: ${(error as Error).message}`);
  }
}

function main(): number {
  const { values } = parseArgs({
    options: {
      digest: { type: "string" },
      config: { type: "string", default: "config.yaml" },
      db: { type: "string", default: "data/digest.sqlite" },
      input: { type: "string" },
      data: { type: "string" },
      out: { type: "string" },
      template: { type: "string" },
      publish: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const sources = [values.digest, values.input, values.data].filter((value) => value !== undefined);
  if (sources.length !== 1) {
    throw new UsageError("--digest、--input、--data のどれか 1 つを指定する");
  }
  if (values.out === undefined) throw new UsageError("--out で書き出す先を指定する");

  let data: FlowData;
  let template = values.template ?? "flow";
  if (values.digest !== undefined) {
    const config = loadConfig(values.config);
    const digest = config.digests.find((candidate) => candidate.slug === values.digest);
    if (digest === undefined) {
      const slugs = config.digests.map((candidate) => candidate.slug).join("、") || "なし";
      throw new UsageError(`--digest ${values.digest} は設定にない(あるのは ${slugs})`);
    }
    if (!existsSync(values.db)) {
      throw new UsageError(`${values.db} がない。先に npm run collect と npm run analyze を動かす`);
    }
    template = values.template ?? digest.template;
    const db = openDatabase(values.db);
    try {
      // 消された投稿と、有効期限の過ぎた投稿を載せないよう、書き出す前に削除の反映をする。
      console.log(
        describeDeletions(applyDeletions(db, allRelays(config), Math.floor(Date.now() / 1000))),
      );
      data = buildFlow(
        flowInputFromDb({
          db,
          digest,
          topics: config.topics,
          bucketSeconds: config.bucketSeconds,
          includeOther: !values.publish,
        }),
      );
    } finally {
      db.close();
    }
  } else if (values.publish) {
    throw new UsageError("--publish は --digest と一緒に使う");
  } else if (values.input !== undefined) {
    data = buildFlow(readJson(values.input) as FlowInput);
  } else {
    data = readJson(values.data as string) as FlowData;
  }
  const html = renderFlowPage(data, template);
  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(values.out, html);

  const segments = Array.isArray(data.segments) ? data.segments : [];
  const together = segments.filter((segment) => segment.is_together).length;
  const kinds = (data.kinds ?? []).map((kind) => `${kind.name} ${kind.count}`).join("、");
  console.log(
    `${values.out}: 最初に見せる投稿 ${data.stats?.posts ?? 0} 件(${kinds})、レーン ${data.lanes?.length ?? 0} 本、場面 ${data.stats?.moments ?? 0} 個(うち 1 本に交わる時間 ${together} 個)`,
  );
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  if (
    error instanceof UsageError ||
    error instanceof ConfigError ||
    error instanceof FlowInputError ||
    error instanceof TemplateError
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
