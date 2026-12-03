/**
 * 1 つの話題について、期間の前後を含めた投稿と判定結果を書き出す(JSON Lines)。
 *
 * 流れの抽出(nostr-flow-extract)はこの書き出しだけを読み、データベースには触れない。
 * 話題の語やタグを含むか、レーンの手がかりの語に当たるかもここで判定して書き出す
 * (語の判定の処理をコアの外に写さずに済むように)。
 *
 * 行の種類(どれも type を持つ。形は schemas/export-v1.json):
 * - header: 書き出しの版、期間、書き出した範囲、話題の定義(版つき)。最初の 1 行。
 * - coverage: リレーごと・区間ごとの取得状況。
 * - profile: 書き出した投稿の投稿者のプロフィール(持っている人だけ)。
 * - post: kind 1 の投稿(消したもの、除外リストの人のもの、載せない投稿の依頼があったものは入れない)。
 *   追加の依頼があった投稿は、話題に当たったもの(確からしさ 1、理由「依頼で追加」)として出す。
 */
import { bucketsOverlapping, type Range, readCoverage } from "../collect/coverage.js";
import type { TopicConfig } from "../config.js";
import type { Db } from "../db/database.js";
import { ADDED_REASON } from "../requests/requests.js";
import { laneByTerms, matchedTerms } from "../topics/rule-match.js";

export const EXPORT_FORMAT = "nostr-topic-digest/export";
export const EXPORT_VERSION = 1;

export interface ExportHeader {
  readonly type: "header";
  readonly format: typeof EXPORT_FORMAT;
  readonly version: typeof EXPORT_VERSION;
  readonly exported_at: number;
  /** 頼まれた期間(from 以上 until 未満)。 */
  readonly window: Range;
  /** 実際に書き出した範囲(期間の前後に広げたもの)。 */
  readonly range: Range;
  readonly bucket_seconds: number;
  readonly topic: {
    readonly id: string;
    /** 話題の定義の版(topics の version)。 */
    readonly version: number;
    readonly name: string;
    readonly description: string;
    readonly include: readonly string[];
    readonly exclude: readonly string[];
    readonly lanes: readonly {
      readonly id: string;
      readonly name: string;
      readonly description: string;
      readonly default: boolean;
      readonly include: readonly string[];
    }[];
  };
}

export interface ExportCoverage {
  readonly type: "coverage";
  readonly relay: string;
  readonly bucket_start: number;
  readonly status: "complete" | "partial" | "missing";
}

export interface ExportProfile {
  readonly type: "profile";
  readonly pubkey: string;
  readonly name: string | null;
  readonly picture: string | null;
  /** ボットの自己申告(NIP-24)。 */
  readonly bot: boolean;
}

export interface ExportPost {
  readonly type: "post";
  readonly id: string;
  readonly pubkey: string;
  readonly created_at: number;
  readonly content: string;
  /** 閲覧注意の印(NIP-36 の content-warning タグ)があるか。 */
  readonly warning: boolean;
  /** 返信先(NIP-10 の reply)、根(root)、引用(q タグ)、ハッシュタグ(小文字)。 */
  readonly reply: readonly string[];
  readonly root: readonly string[];
  readonly quote: readonly string[];
  readonly hashtags: readonly string[];
  /** 話題の判定(topic_posts か、追加の依頼)。判定していないか、当たらなかったときは null。 */
  readonly match: {
    readonly confidence: number;
    readonly lane: string | null;
    readonly reason: string;
    /** 判定に使った話題の定義の版。 */
    readonly topic_version: number;
  } | null;
  /** 本文かハッシュタグに含まれる、話題の手がかりの語(話題の include の順)。 */
  readonly terms: readonly string[];
  /** レーンの手がかりの語に当たった最初のレーンと、その語。当たらなければ null。 */
  readonly lane_term: { readonly lane: string; readonly term: string } | null;
}

export type ExportLine = ExportHeader | ExportCoverage | ExportProfile | ExportPost;

export interface ExportOptions {
  readonly db: Db;
  readonly topic: TopicConfig;
  /** 話題の定義の版(syncTopics の返す版)。 */
  readonly topicVersion: number;
  readonly window: Range;
  /** 期間の前後に広げる長さ(秒)。流れの抽出は、参加者とふだんの語の出やすさを前後 1 日で数える。 */
  readonly aroundSeconds: number;
  readonly bucketSeconds: number;
  readonly now: number;
}

/** 閲覧注意(NIP-36)。content-warning という名前のタグがあるか。 */
function hasContentWarning(tags: string): boolean {
  const parsed = JSON.parse(tags) as unknown[];
  return parsed.some((tag) => Array.isArray(tag) && tag[0] === "content-warning");
}

/** 書き出す行を、header、coverage、profile、post の順に返す。 */
export function* exportTopic(options: ExportOptions): Generator<ExportLine> {
  const { db, topic, window } = options;
  const range: Range = {
    from: window.from - options.aroundSeconds,
    until: window.until + options.aroundSeconds,
  };

  yield {
    type: "header",
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exported_at: options.now,
    window: { from: window.from, until: window.until },
    range,
    bucket_seconds: options.bucketSeconds,
    topic: {
      id: topic.id,
      version: options.topicVersion,
      name: topic.name,
      description: topic.description,
      include: topic.include,
      exclude: topic.exclude,
      lanes: topic.lanes.map((lane) => ({
        id: lane.id,
        name: lane.name,
        description: lane.description,
        default: lane.default,
        include: lane.include,
      })),
    },
  };

  const relays = db
    .prepare("SELECT relay_url FROM relay_state ORDER BY relay_url")
    .pluck()
    .all() as string[];
  for (const relay of relays) {
    for (const start of bucketsOverlapping(range, options.bucketSeconds)) {
      yield {
        type: "coverage",
        relay,
        bucket_start: start,
        status: readCoverage(db, start, relay)?.status ?? "missing",
      };
    }
  }

  // 載せない投稿の依頼(post_requests の remove)があるものも出さない。
  const where = `e.kind = 1 AND e.deleted_at IS NULL AND e.created_at >= ? AND e.created_at < ?
    AND NOT EXISTS (SELECT 1 FROM ignore i WHERE i.pubkey = e.pubkey)
    AND NOT EXISTS (SELECT 1 FROM post_requests r WHERE r.event_id = e.id AND r.action = 'remove')`;

  for (const row of db
    .prepare(
      `SELECT p.pubkey, p.name, p.picture, p.bot FROM profiles p
       WHERE EXISTS (SELECT 1 FROM events e WHERE e.pubkey = p.pubkey AND ${where})
       ORDER BY p.pubkey`,
    )
    .iterate(range.from, range.until) as Iterable<{
    pubkey: string;
    name: string | null;
    picture: string | null;
    bot: number;
  }>) {
    yield {
      type: "profile",
      pubkey: row.pubkey,
      name: row.name,
      picture: row.picture,
      bot: row.bot === 1,
    };
  }

  const links = new Map<string, Record<"reply" | "root" | "quote" | "hashtag", string[]>>();
  for (const link of db
    .prepare(
      `SELECT l.event_id, l.type, l.target FROM links l
       JOIN events e ON e.id = l.event_id
       WHERE ${where} AND l.type IN ('reply', 'root', 'quote', 'hashtag')
       ORDER BY l.event_id, l.type, l.target`,
    )
    .iterate(range.from, range.until) as Iterable<{
    event_id: string;
    type: "reply" | "root" | "quote" | "hashtag";
    target: string;
  }>) {
    let entry = links.get(link.event_id);
    if (entry === undefined) {
      entry = { reply: [], root: [], quote: [], hashtag: [] };
      links.set(link.event_id, entry);
    }
    entry[link.type].push(link.target);
  }

  const matches = new Map(
    (
      db
        .prepare(
          `SELECT t.event_id, t.confidence, t.lane, t.reason, t.topic_version FROM topic_posts t
           JOIN events e ON e.id = t.event_id
           WHERE t.topic_id = ? AND ${where}`,
        )
        .all(topic.id, range.from, range.until) as {
        event_id: string;
        confidence: number;
        lane: string | null;
        reason: string;
        topic_version: number;
      }[]
    ).map((row) => [row.event_id, row]),
  );
  // 追加の依頼(post_requests の add)は、判定より優先する。レーンは判定にあればそれを使い、
  // なければ null(流れの抽出が、レーンの手がかりの語か既定のレーンに入れる)。
  for (const eventId of db
    .prepare(
      `SELECT r.event_id FROM post_requests r
       JOIN events e ON e.id = r.event_id
       WHERE r.action = 'add' AND r.topic_id = ? AND ${where}`,
    )
    .pluck()
    .all(topic.id, range.from, range.until) as string[]) {
    matches.set(eventId, {
      event_id: eventId,
      confidence: 1,
      lane: matches.get(eventId)?.lane ?? null,
      reason: ADDED_REASON,
      topic_version: options.topicVersion,
    });
  }

  for (const row of db
    .prepare(
      `SELECT e.id, e.pubkey, e.created_at, e.content, e.tags FROM events e
       WHERE ${where} ORDER BY e.created_at, e.id`,
    )
    .iterate(range.from, range.until) as Iterable<{
    id: string;
    pubkey: string;
    created_at: number;
    content: string;
    tags: string;
  }>) {
    const linked = links.get(row.id);
    const hashtags = linked?.hashtag ?? [];
    const match = matches.get(row.id);
    yield {
      type: "post",
      id: row.id,
      pubkey: row.pubkey,
      created_at: row.created_at,
      content: row.content,
      warning: hasContentWarning(row.tags),
      reply: linked?.reply ?? [],
      root: linked?.root ?? [],
      quote: linked?.quote ?? [],
      hashtags,
      match:
        match === undefined
          ? null
          : {
              confidence: match.confidence,
              lane: match.lane,
              reason: match.reason,
              topic_version: match.topic_version,
            },
      terms: matchedTerms(topic, row.content, hashtags),
      lane_term: laneByTerms(topic.lanes, row.content),
    };
  }
}
