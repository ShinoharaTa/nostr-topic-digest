import { type Range, type RelayCoverageSummary, summarizeCoverage } from "../collect/coverage.js";
import type { TopicConfig } from "../config.js";
import type { Db } from "../db/database.js";
import { type MatchKind, type MatchPost, matchedTerms, matchTopic } from "./rule-match.js";

/** 投稿の数と、それを書いた人の数。 */
export interface Tally {
  readonly posts: number;
  readonly authors: number;
}

export interface MatchedPost {
  readonly id: string;
  readonly pubkey: string;
  readonly createdAt: number;
  readonly kind: MatchKind;
  readonly reason: string;
  /** 本文。リポストは、中に入っている元の本文(なければ空)。 */
  readonly content: string;
}

/** ある話題について、ある範囲の投稿を規則で判定した結果。 */
export interface TopicReport {
  readonly topic: TopicConfig;
  readonly range: Range;
  /** 範囲内の kind 1 の全体。 */
  readonly total: Tally;
  /** 手がかりの語を含む kind 1。 */
  readonly direct: Tally;
  /** 語は含まないが、返信・引用でつながる kind 1。 */
  readonly connected: Tally;
  /** direct と connected の合計。 */
  readonly matched: Tally;
  /** 語を含む投稿のリポスト(kind 6 / 16)。 */
  readonly reposts: Tally;
  /** 手がかりの語ごとの、その語を含む kind 1 の数(1 つの投稿が複数の語を含むことがある)。 */
  readonly terms: readonly { term: string; posts: number }[];
  /** 1 時間ごとの、当たった kind 1(direct と connected)と kind 1 全体。 */
  readonly hours: readonly { start: number; matched: number; total: number }[];
  /** 当たった kind 1 を書いた人と、その件数。件数の多い順。 */
  readonly authors: readonly { pubkey: string; posts: number }[];
  /** 当たった kind 1 に出てくる URL とハッシュタグ。投稿数の多い順。 */
  readonly urls: readonly { target: string; posts: number }[];
  readonly hashtags: readonly { target: string; posts: number }[];
  /** 当たった投稿(リポストを含む)。古い順。 */
  readonly posts: readonly MatchedPost[];
  readonly coverage: readonly RelayCoverageSummary[];
}

interface EventRow {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  content: string;
}

function tally(rows: readonly { pubkey: string }[]): Tally {
  return { posts: rows.length, authors: new Set(rows.map((row) => row.pubkey)).size };
}

function countBy<T>(values: Iterable<T>): Map<T, number> {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

/** 件数の多い順。同じ件数なら文字の順。 */
function ranked(counts: Map<string, number>): { target: string; posts: number }[] {
  return [...counts]
    .map(([target, posts]) => ({ target, posts }))
    .sort((a, b) => b.posts - a.posts || a.target.localeCompare(b.target));
}

function repostedContent(content: string): string {
  try {
    const inner = (JSON.parse(content) as { content?: unknown } | null)?.content;
    return typeof inner === "string" ? inner : "";
  } catch {
    return "";
  }
}

/**
 * range(created_at で from 以上 until 未満)の投稿を、話題の手がかりの語とつながりで判定して数える。
 * つながりは links を見るので、先に前処理(preprocessRange)を済ませておく。消した投稿は数えない。
 */
export function buildTopicReport(
  db: Db,
  topic: TopicConfig,
  range: Range,
  bucketSeconds: number,
): TopicReport {
  const events = db
    .prepare(
      `SELECT id, pubkey, created_at, kind, content FROM events
       WHERE created_at >= ? AND created_at < ? AND kind IN (1, 6, 16) AND deleted_at IS NULL
       ORDER BY created_at, id`,
    )
    .all(range.from, range.until) as EventRow[];
  const linkRows = db
    .prepare(
      `SELECT l.event_id, l.type, l.target FROM links l
       JOIN events e ON e.id = l.event_id
       WHERE e.created_at >= ? AND e.created_at < ? AND e.kind IN (1, 6, 16)
         AND e.deleted_at IS NULL`,
    )
    .all(range.from, range.until) as { event_id: string; type: string; target: string }[];
  const linksOf = new Map<string, { type: string; target: string }[]>();
  for (const row of linkRows) {
    linksOf.set(row.event_id, [...(linksOf.get(row.event_id) ?? []), row]);
  }
  const targets = (id: string, type: string) =>
    (linksOf.get(id) ?? []).filter((link) => link.type === type).map((link) => link.target);

  const posts: MatchPost[] = events.map((event) => {
    const [root] = targets(event.id, "root");
    const [reply] = targets(event.id, "reply");
    const [repost] = targets(event.id, "repost");
    return {
      id: event.id,
      kind: event.kind,
      content: event.content,
      quotes: targets(event.id, "quote"),
      hashtags: targets(event.id, "hashtag"),
      ...(root === undefined ? {} : { root }),
      ...(reply === undefined ? {} : { reply }),
      ...(repost === undefined ? {} : { repost }),
    };
  });
  const matches = matchTopic(topic, posts);

  const notes = events.filter((event) => event.kind === 1);
  const ofKind = (kind: MatchKind) => events.filter((e) => matches.get(e.id)?.kind === kind);
  const direct = ofKind("direct");
  const connected = ofKind("connected");
  const matchedNotes = notes.filter((event) => matches.has(event.id));

  const terms = topic.include.map((term) => ({
    term,
    posts: direct.filter(
      (event) =>
        matchedTerms({ include: [term], exclude: [] }, event.content, targets(event.id, "hashtag"))
          .length > 0,
    ).length,
  }));

  const hourOf = (ts: number) => ts - (ts % 3600);
  const totalByHour = countBy(notes.map((event) => hourOf(event.created_at)));
  const matchedByHour = countBy(matchedNotes.map((event) => hourOf(event.created_at)));
  const hours: { start: number; matched: number; total: number }[] = [];
  for (let start = hourOf(range.from); start < range.until; start += 3600) {
    hours.push({
      start,
      matched: matchedByHour.get(start) ?? 0,
      total: totalByHour.get(start) ?? 0,
    });
  }

  const authors = ranked(countBy(matchedNotes.map((event) => event.pubkey))).map((row) => ({
    pubkey: row.target,
    posts: row.posts,
  }));

  return {
    topic,
    range,
    total: tally(notes),
    direct: tally(direct),
    connected: tally(connected),
    matched: tally(matchedNotes),
    reposts: tally(ofKind("repost")),
    terms,
    hours,
    authors,
    urls: ranked(countBy(matchedNotes.flatMap((event) => targets(event.id, "url")))),
    hashtags: ranked(countBy(matchedNotes.flatMap((event) => targets(event.id, "hashtag")))),
    posts: events.flatMap((event) => {
      const match = matches.get(event.id);
      if (match === undefined) return [];
      return [
        {
          id: event.id,
          pubkey: event.pubkey,
          createdAt: event.created_at,
          kind: match.kind,
          reason: match.reason,
          content: event.kind === 1 ? event.content : repostedContent(event.content),
        },
      ];
    }),
    coverage: summarizeCoverage(db, range, bucketSeconds),
  };
}
