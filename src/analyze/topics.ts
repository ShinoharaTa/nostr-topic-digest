import type { TopicConfig } from "../config.js";
import type { Db } from "../db/database.js";

/**
 * 設定の話題を topics に写し、話題 ID → いまの定義の版を返す。
 * 初めての話題は版 1。名前・説明・手がかりの語・レーンのどれかが変わっていたら、版を 1 つ上げた行を足す
 * (前の版の行は、その版で判定した結果が指しているので残す)。
 */
export function syncTopics(
  db: Db,
  topics: readonly TopicConfig[],
  now: number,
): Map<string, number> {
  const latest = db.prepare(
    `SELECT version, name, description, include, exclude, lanes FROM topics
     WHERE id = ? ORDER BY version DESC LIMIT 1`,
  );
  const insert = db.prepare(
    `INSERT INTO topics (id, version, name, description, include, exclude, lanes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const versions = new Map<string, number>();
  db.transaction(() => {
    for (const topic of topics) {
      const include = JSON.stringify(topic.include);
      const exclude = JSON.stringify(topic.exclude);
      const lanes = JSON.stringify(topic.lanes);
      const row = latest.get(topic.id) as
        | {
            version: number;
            name: string;
            description: string;
            include: string;
            exclude: string;
            lanes: string;
          }
        | undefined;
      const same =
        row !== undefined &&
        row.name === topic.name &&
        row.description === topic.description &&
        row.include === include &&
        row.exclude === exclude &&
        row.lanes === lanes;
      const version = same ? row.version : (row?.version ?? 0) + 1;
      if (!same) {
        insert.run(topic.id, version, topic.name, topic.description, include, exclude, lanes, now);
      }
      versions.set(topic.id, version);
    }
  })();
  return versions;
}
