import type { Range } from "../collect/coverage.js";
import type { TopicConfig } from "../config.js";
import type { Db } from "../db/database.js";
import {
  type BucketInput,
  CONTRACT_VERSION,
  type InputCluster,
  type InputPost,
  LIMITS,
} from "./contract.js";

/** 入力に載せる「直近に動いていたかたまり」の幅(design.md 4.3 節)。 */
export const ACTIVE_CLUSTER_SECONDS = 6 * 3600;

/**
 * 1 つの投稿の本文として渡す文字数の上限。超えた分は切って「…」を付ける。
 * 仮置きの値(design.md には決まりがない)。入力が長文 1 件で膨らまないようにするため。
 */
export const MAX_TEXT_CHARS = 1000;

/** 組み立てた入力と、入力の中だけで通じる番号を元に戻すための対応。 */
export interface Prepared {
  readonly bucket: Range;
  readonly input: BucketInput;
  /** 投稿番号(p1, …)→ イベント ID。 */
  readonly postIds: ReadonlyMap<string, string>;
  /** 話題 ID → 判定に使う定義の版。 */
  readonly topicVersions: ReadonlyMap<string, number>;
}

interface PostRow {
  id: string;
  pubkey: string;
  created_at: number;
  content: string;
}

function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join("")}…`;
}

/**
 * 区間 bucket(from 以上 until 未満)の判定の入力を組み立てる。DB は書き換えない。
 *
 * 載せる投稿は、区間内の kind 1 と、解析済みの区間に属していて後から届いた kind 1(late)。
 * 消した投稿、除外リストの人の投稿、すでにどこかの区間の判定に回した投稿は載せない。
 * 投稿は 64 桁の ID ではなく通し番号で渡す(design.md 6.1 節)。
 */
export function prepareBucket(
  db: Db,
  bucket: Range,
  bucketSeconds: number,
  topics: readonly TopicConfig[],
  topicVersions: ReadonlyMap<string, number>,
): Prepared {
  const usable = `e.kind = 1 AND e.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM bucket_posts b WHERE b.event_id = e.id)
    AND NOT EXISTS (SELECT 1 FROM ignore i WHERE i.pubkey = e.pubkey)`;
  const late = db
    .prepare(
      `SELECT e.id, e.pubkey, e.created_at, e.content FROM events e
       JOIN buckets own ON own.start_at = e.created_at - (e.created_at % ?)
        AND own.status = 'committed'
       WHERE ${usable} AND e.created_at < ?
       ORDER BY e.created_at, e.id`,
    )
    .all(bucketSeconds, bucket.from) as PostRow[];
  const current = db
    .prepare(
      `SELECT e.id, e.pubkey, e.created_at, e.content FROM events e
       WHERE ${usable} AND e.created_at >= ? AND e.created_at < ?
       ORDER BY e.created_at, e.id`,
    )
    .all(bucket.from, bucket.until) as PostRow[];
  const rows = [...late, ...current];
  const lateIds = new Set(late.map((row) => row.id));

  const linksOf = db.prepare("SELECT type, target FROM links WHERE event_id = ?");
  const links = new Map(
    rows.map((row) => {
      const all = linksOf.all(row.id) as { type: string; target: string }[];
      const of = (type: string) => all.filter((link) => link.type === type).map((l) => l.target);
      const [root] = of("root");
      const [reply] = of("reply");
      return [row.id, { root, reply, quotes: of("quote"), hashtags: of("hashtag") }] as const;
    }),
  );

  const numberOf = new Map(rows.map((row, index) => [row.id, `p${index + 1}`]));
  const authorOf = new Map<string, string>();
  for (const row of rows) {
    if (!authorOf.has(row.pubkey)) authorOf.set(row.pubkey, `a${authorOf.size + 1}`);
  }

  // スレッドの束: 根が同じ投稿を 1 つにする。根が分からなければ返信先、返信でなければ引用先。
  const threadKey = (id: string) => {
    const link = links.get(id);
    return link?.root ?? link?.reply ?? link?.quotes[0] ?? id;
  };
  const members = new Map<string, number>();
  for (const row of rows) members.set(threadKey(row.id), (members.get(threadKey(row.id)) ?? 0) + 1);
  const threadNames = new Map<string, string>();
  const threadOf = (id: string) => {
    const key = threadKey(id);
    if ((members.get(key) ?? 0) < 2) return null;
    if (!threadNames.has(key)) threadNames.set(key, `t${threadNames.size + 1}`);
    return threadNames.get(key) ?? null;
  };

  const clusterOf = db.prepare("SELECT cluster_id FROM cluster_posts WHERE event_id = ?").pluck();
  const topicsOf = db.prepare("SELECT topic_id FROM topic_posts WHERE event_id = ?").pluck();
  const topicIds = new Set(topics.map((topic) => topic.id));
  const hinted = new Set<number>();

  const posts: InputPost[] = rows.map((row) => {
    const link = links.get(row.id);
    const parents = [link?.reply, link?.root, ...(link?.quotes ?? [])].filter(
      (id): id is string => id !== undefined,
    );
    let clusterHint: number | undefined;
    const parentTopics = new Set<string>();
    for (const parent of parents) {
      clusterHint ??= clusterOf.get(parent) as number | undefined;
      for (const topic of topicsOf.all(parent) as string[]) {
        if (topicIds.has(topic)) parentTopics.add(topic);
      }
    }
    if (clusterHint !== undefined) hinted.add(clusterHint);
    return {
      no: numberOf.get(row.id) as string,
      author: authorOf.get(row.pubkey) as string,
      at: row.created_at,
      text: cut(row.content, MAX_TEXT_CHARS),
      reply_to: (link?.reply === undefined ? undefined : numberOf.get(link.reply)) ?? null,
      quotes: (link?.quotes ?? [])
        .map((target) => numberOf.get(target))
        .filter((no): no is string => no !== undefined),
      thread: threadOf(row.id),
      hashtags: link?.hashtags ?? [],
      late: lateIds.has(row.id),
      cluster_hint: clusterHint === undefined ? null : `c${clusterHint}`,
      parent_topics: [...parentTopics].sort(),
    };
  });

  // 直近に動いていたかたまり。返信先が入っているかたまりは、古くても載せる(出力で指せるように)。
  const active = db
    .prepare(
      `SELECT id, label, description FROM clusters
       WHERE last_post_at >= ? AND first_post_at < ?
       ORDER BY last_post_at DESC, id`,
    )
    .all(bucket.from - ACTIVE_CLUSTER_SECONDS, bucket.until) as {
    id: number;
    label: string;
    description: string;
  }[];
  const byId = db.prepare("SELECT id, label, description FROM clusters WHERE id = ?");
  for (const id of [...hinted].sort((a, b) => a - b)) {
    if (active.some((cluster) => cluster.id === id)) continue;
    const row = byId.get(id) as { id: number; label: string; description: string } | undefined;
    if (row !== undefined) active.push(row);
  }
  const clusters: InputCluster[] = active.map((cluster) => ({
    id: `c${cluster.id}`,
    label: cluster.label,
    description: cluster.description,
  }));

  return {
    bucket,
    input: {
      contract_version: CONTRACT_VERSION,
      bucket: { start: bucket.from, end: bucket.until },
      limits: LIMITS,
      topics: topics.map(({ id, name, description, include, exclude, lanes }) => ({
        id,
        name,
        description,
        include,
        exclude,
        lanes: lanes.map((lane) => ({ ...lane })),
      })),
      clusters,
      posts,
    },
    postIds: new Map(rows.map((row) => [numberOf.get(row.id) as string, row.id])),
    topicVersions,
  };
}
