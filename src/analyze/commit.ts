import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db/database.js";
import { type BucketOutput, CONTRACT_VERSION, type JudgeMeta } from "./contract.js";
import type { Prepared } from "./prepare.js";

/** 採用した判定の記録。投稿が 1 件もなくて判定役を呼ばなかった区間では使わない。 */
export interface JudgeRecord {
  readonly command: readonly string[];
  /** 呼んだ回数(1 = 初回で通った、2 = やり直しで通った)。 */
  readonly attempts: number;
  /** 不採用になった回の理由。 */
  readonly rejections: readonly (readonly string[])[];
  readonly meta: JudgeMeta;
  readonly durationMs: number;
}

export interface CommitResult {
  readonly receiptPath: string;
  /** 新しいかたまりの key → 付いた ID。 */
  readonly newClusterIds: ReadonlyMap<string, number>;
  /** かたまりに入った投稿の数。 */
  readonly clusteredPosts: number;
  /** 話題 ID → 当たった投稿の数。 */
  readonly topicPosts: ReadonlyMap<string, number>;
}

/** 入力のハッシュ。同じ入力から作った結果かどうかを、後から確かめるために残す。 */
export function inputHash(prepared: Prepared): string {
  return createHash("sha256").update(JSON.stringify(prepared.input)).digest("hex");
}

/**
 * 検証を通った判定結果を確定する。かたまり・話題・要約・判定に回した投稿・区間の状態を
 * 1 つのトランザクションで書き、レシート(JSON ファイル)を残す。途中で失敗したら何も残らない。
 *
 * レシートには本文を入れない(投稿番号とイベント ID の対応、入力のハッシュ、出力だけ)。
 * 削除依頼で消した本文が、レシートに残らないようにするため。
 */
export function commitBucket(
  db: Db,
  prepared: Prepared,
  output: BucketOutput,
  judge: JudgeRecord | null,
  receiptsDir: string,
  now: number,
): CommitResult {
  const { bucket, postIds, topicVersions } = prepared;
  const eventId = (no: string) => {
    const id = postIds.get(no);
    if (id === undefined) throw new Error(`検証していない出力を確定しようとした(${no})`);
    return id;
  };
  const receiptPath = join(receiptsDir, `${bucket.from}-v${CONTRACT_VERSION}.json`);
  const newClusterIds = new Map<string, number>();
  const topicPosts = new Map<string, number>();
  let clusteredPosts = 0;

  db.transaction(() => {
    const status = db
      .prepare("SELECT status FROM buckets WHERE start_at = ?")
      .pluck()
      .get(bucket.from) as string | undefined;
    if (status === "committed") throw new Error(`区間 ${bucket.from} はすでに確定している`);
    db.prepare(
      `INSERT INTO buckets (start_at, end_at, status, updated_at) VALUES (?, ?, 'prepared', ?)
       ON CONFLICT (start_at) DO NOTHING`,
    ).run(bucket.from, bucket.until, now);

    const insertCluster = db.prepare(
      `INSERT INTO clusters (label, description, first_post_at, last_post_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertMember = db.prepare(
      "INSERT INTO cluster_posts (event_id, cluster_id, bucket_start) VALUES (?, ?, ?)",
    );
    const touched: number[] = [];
    const place = (clusterId: number, posts: readonly string[]) => {
      touched.push(clusterId);
      for (const no of posts) {
        insertMember.run(eventId(no), clusterId, bucket.from);
        clusteredPosts++;
      }
    };
    for (const assignment of output.assignments) {
      place(Number(assignment.cluster.slice(1)), assignment.posts);
    }
    for (const cluster of output.new_clusters) {
      const id = Number(
        insertCluster.run(cluster.label, cluster.description, bucket.from, bucket.from, now, now)
          .lastInsertRowid,
      );
      newClusterIds.set(cluster.key, id);
      place(id, cluster.posts);
    }
    // 件数と期間は、いま入っている投稿から数え直す。
    const recount = db.prepare(
      `UPDATE clusters SET
         first_post_at = m.first_at, last_post_at = m.last_at,
         post_count = m.posts, author_count = m.authors, updated_at = ?
       FROM (
         SELECT min(e.created_at) AS first_at, max(e.created_at) AS last_at,
                count(*) AS posts, count(DISTINCT e.pubkey) AS authors
         FROM cluster_posts cp JOIN events e ON e.id = cp.event_id
         WHERE cp.cluster_id = ?
       ) AS m
       WHERE clusters.id = ?`,
    );
    for (const id of new Set(touched)) recount.run(now, id, id);

    const insertTopicPost = db.prepare(
      `INSERT INTO topic_posts
         (topic_id, event_id, topic_version, confidence, reason, bucket_start, lane)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const match of output.topics) {
      const version = topicVersions.get(match.topic);
      if (version === undefined) throw new Error(`話題 ${match.topic} の版が分からない`);
      insertTopicPost.run(
        match.topic,
        eventId(match.post),
        version,
        match.confidence,
        match.reason,
        bucket.from,
        match.lane === "" ? null : match.lane,
      );
      topicPosts.set(match.topic, (topicPosts.get(match.topic) ?? 0) + 1);
    }

    if (output.summary !== "") {
      db.prepare(
        `INSERT INTO summaries (kind, window_start, window_end, body, created_at)
         VALUES ('bucket', ?, ?, ?, ?)
         ON CONFLICT (kind, schedule_id, window_start) DO UPDATE SET
           window_end = excluded.window_end, body = excluded.body, created_at = excluded.created_at`,
      ).run(bucket.from, bucket.until, output.summary, now);
    }

    const insertJudged = db.prepare(
      "INSERT INTO bucket_posts (event_id, bucket_start) VALUES (?, ?)",
    );
    for (const id of postIds.values()) insertJudged.run(id, bucket.from);

    const receipt = {
      contract_version: CONTRACT_VERSION,
      bucket: { start: bucket.from, end: bucket.until },
      created_at: now,
      judge:
        judge === null
          ? null
          : {
              command: judge.command,
              attempts: judge.attempts,
              rejections: judge.rejections,
              duration_ms: judge.durationMs,
              ...judge.meta,
            },
      input_sha256: inputHash(prepared),
      posts: Object.fromEntries(postIds),
      topic_versions: Object.fromEntries(topicVersions),
      new_cluster_ids: Object.fromEntries(newClusterIds),
      output,
    };
    mkdirSync(receiptsDir, { recursive: true });
    writeFileSync(`${receiptPath}.tmp`, `${JSON.stringify(receipt, null, 2)}\n`);
    renameSync(`${receiptPath}.tmp`, receiptPath);

    db.prepare(
      `UPDATE buckets SET status = 'committed', contract_version = ?, receipt_path = ?,
         tool_use_flagged = ?, updated_at = ?
       WHERE start_at = ?`,
    ).run(
      CONTRACT_VERSION,
      receiptPath,
      judge?.meta.tool_use_flagged === true ? 1 : 0,
      now,
      bucket.from,
    );
  })();

  return { receiptPath, newClusterIds, clusteredPosts, topicPosts };
}
