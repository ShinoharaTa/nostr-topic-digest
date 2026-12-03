import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { noteEncode } from "nostr-tools/nip19";
import { allRelays, ConfigError, loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { requestAdd, requestRemove } from "../requests/apply.js";
import { listRequests, parsePointer, RequestError } from "../requests/requests.js";
import { UsageError } from "./args.js";
import { formatTime } from "./collect-report.js";

const USAGE = `使い方:
  npm run request -- remove <nevent か note> [--note <メモ>]
  npm run request -- add <nevent か note> [--topic <id>] [--note <メモ>]
  npm run request -- list

削除・追加の依頼を受けた投稿を、nevent か note(先頭の nostr: はあってもなくてもよい)で指して記録する。
記録は手元のデータベースにだけ持つ。同じ投稿への依頼は、あとのものが勝つ。

  remove  どの話題の書き出し(npm run export)にも出さない。リレーに作者の削除依頼(kind 5)を探しに行き、
          見つかれば保存して、いつもの削除の反映をする。見つからなくても記録する。
  add     その話題に当たった投稿(確からしさ 1、理由「依頼で追加」)として書き出す。手元になければリレーから取る。
          kind 1 でないもの、見つからないもの、作者の削除依頼があるものは足さない。
  list    記録した依頼を並べる。

リレーには REQ と CLOSE しか送らない。読みに行くのは、設定の sources のリレーと、nevent の relay(wss:// のもの 3 つまで)。
Pages に置いたページには、書き出し → 抽出 → ページで作り直して置き直すまで反映されない。

  --topic <id>     add で足す話題。設定に話題が 1 つだけなら省ける
  --note <メモ>    依頼の控え(誰から、どこで受けたかなど)。手元にだけ残る
  --config <path>  設定ファイル(既定: config.yaml)
  --db <path>      SQLite のファイル(既定: data/digest.sqlite)
  --help           この説明を出す`;

function short(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : flat;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      topic: { type: "string" },
      note: { type: "string" },
      config: { type: "string", default: "config.yaml" },
      db: { type: "string", default: "data/digest.sqlite" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const [action, target, ...rest] = positionals;
  if (action !== "remove" && action !== "add" && action !== "list") {
    throw new UsageError(`remove、add、list のどれかを指定する\n\n${USAGE}`);
  }
  if (action === "list" ? target !== undefined : target === undefined || rest.length > 0) {
    throw new UsageError(
      action === "list" ? "list には投稿を渡さない" : `${action} には nevent か note を 1 つ渡す`,
    );
  }
  if (!existsSync(values.db)) {
    throw new UsageError(`${values.db} がない。--db で手元のデータベースを指定する`);
  }

  if (action === "list") {
    const db = openDatabase(values.db);
    try {
      const rows = listRequests(db);
      if (rows.length === 0) {
        console.log("記録した依頼はない");
        return 0;
      }
      for (const row of rows) {
        const what =
          row.action === "remove"
            ? `載せない${row.deletion_found === 1 ? "(作者の削除依頼あり)" : ""}`
            : `話題 ${row.topic_id} に追加`;
        const post =
          row.created_at === null
            ? "手元にない"
            : `${formatTime(row.created_at)} の投稿${row.deleted_at === null ? "" : "(消してある)"}`;
        console.log(
          `${formatTime(row.requested_at)}  ${noteEncode(row.event_id)}  ${what}  ${post}${row.note === null ? "" : `  メモ: ${row.note}`}`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  const pointer = parsePointer(target as string);
  const config = loadConfig(values.config);
  const relays = allRelays(config);
  const now = Math.floor(Date.now() / 1000);
  for (const relay of pointer.skippedRelays) {
    console.log(`nevent の relay のうち使わなかったもの: ${relay}`);
  }

  let topic: string | undefined;
  if (action === "add") {
    const ids = config.topics.map((candidate) => candidate.id).join("、") || "なし";
    topic =
      values.topic === undefined
        ? config.topics.length === 1
          ? config.topics[0]?.id
          : undefined
        : config.topics.find((candidate) => candidate.id === values.topic)?.id;
    if (topic === undefined) {
      throw new UsageError(
        values.topic === undefined
          ? `--topic で話題を選ぶ(設定にあるのは ${ids})`
          : `--topic ${values.topic} は設定にない(あるのは ${ids})`,
      );
    }
  } else if (values.topic !== undefined) {
    throw new UsageError("remove はどの話題からも外すので、--topic は付けない");
  }

  const db = openDatabase(values.db);
  try {
    const common = {
      db,
      pointer,
      relays,
      now,
      ...(values.note === undefined ? {} : { note: values.note }),
    };
    const id = noteEncode(pointer.id);
    if (action === "remove") {
      const report = await requestRemove(common);
      const local = {
        present: "手元にあった",
        deleted: "手元にあった(消してあった)",
        absent: "手元になかった",
      }[report.local];
      console.log(`${id} を載せない投稿として記録した(${local})`);
      const authorFrom = {
        local: "手元の投稿の作者",
        relay: "リレーから届いた投稿の作者",
        hint: "nevent の author(投稿は見つからず、確かめていない)",
      };
      console.log(
        report.authorFrom === null
          ? "  作者が分からないので、削除依頼は確かめられなかった(投稿がリレーで見つからず、nevent に author がない)"
          : `  作者の削除依頼: ${report.deletionFound ? "あった" : "見つからなかった"}(比べた作者: ${authorFrom[report.authorFrom]})`,
      );
      if (report.erased) console.log("  削除依頼に沿って、手元の投稿を消した");
      for (const replaced of report.outcome.replaced) {
        console.log(`  話題 ${replaced.topic} への追加の記録を外した(あとの依頼が勝つ)`);
      }
      for (const note of report.lookup.notes) console.log(`  ${note}`);
      console.log(`  REQ ${report.lookup.requests} 回`);
      for (const error of report.lookup.errors) console.log(`  取れなかったリレー: ${error}`);
    } else {
      const report = await requestAdd({ ...common, topic: topic as string });
      console.log(
        `${id}(${formatTime(report.event.created_at)}「${short(report.event.content, 40)}」)を話題 ${topic} に足す投稿として記録した(${report.fetched ? "リレーから取って保存した" : "手元にあった"})`,
      );
      if (report.ignored) console.log("  作者が除外リストにいるので、書き出しには出ない");
      for (const replaced of report.outcome.replaced) {
        if (replaced.action === "remove")
          console.log("  載せない投稿の記録を外した(あとの依頼が勝つ)");
      }
      for (const note of report.lookup.notes) console.log(`  ${note}`);
      console.log(`  REQ ${report.lookup.requests} 回`);
      for (const error of report.lookup.errors) console.log(`  取れなかったリレー: ${error}`);
    }
    console.log("Pages のページに反映するには、書き出し → 抽出 → ページで作り直して置き直す");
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
    error instanceof RequestError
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
