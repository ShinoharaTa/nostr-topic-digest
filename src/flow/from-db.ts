/**
 * 判定結果と参加者の投稿から、流れのページの入力を作る(design.md 14.2〜14.4 節)。リレーには取りに行かない。
 *
 * 載せる投稿の出どころは 3 つ。
 * - tagged: 話題に当たった投稿のうち、話題の語かタグを含むもの。
 * - picked: タグなしで拾った投稿。話題に当たったがタグのないもの(返信など)、参加者が場内の話題(場面)の語を
 *   使った投稿、参加者がレーンの手がかりの語を使った投稿、表示中の投稿への返信。場面の語とレーンの語で拾うのは、
 *   その人が前後 3 時間のうちに話題に当たる投稿をしているときだけ(ふだんの投稿を拾わないため)。
 * - other: 参加者のそのほかの投稿(最初は隠し、絞り込みで見せる)。
 * 参加者は、前後 1 日のあいだにその話題に当たる投稿をした人。除外リストの人は入れない。
 * ボットを自己申告した人(NIP-24)は、場面を数えるときと、タグなしで拾うときに外す。
 */
import { summarizeCoverage } from "../collect/coverage.js";
import type { DigestConfig, TopicConfig } from "../config.js";
import type { Db } from "../db/database.js";
import { laneByTerms, matchedTerms } from "../topics/rule-match.js";
import {
  type FlowInput,
  FlowInputError,
  type FlowKind,
  type FlowLaneInput,
  type FlowPostInput,
} from "./build.js";
import {
  countBaseline,
  DEFAULT_MOMENT_OPTIONS,
  detectBursts,
  groupMoments,
  type MomentOptions,
} from "./moments.js";

/** 参加者を決めるときと、ふだんの語の出やすさを数えるときに、期間の前後に広げる長さ(秒)。 */
const AROUND_SECONDS = 86_400;

/**
 * タグなしで拾うのは、その人が前後この長さ(秒)のうちに、話題に当たる投稿をしているときだけ。
 * 参加者の多くはふだんから同じタイムラインにいるので、イベントと関係のない日常の投稿を拾わないため。
 */
export const DEFAULT_CONTEXT_SECONDS = 3 * 3600;

export interface DigestFlowOptions {
  readonly db: Db;
  readonly digest: DigestConfig;
  readonly topics: readonly TopicConfig[];
  /** 区間の長さ(秒)。取得状況を数えるのに使う。 */
  readonly bucketSeconds: number;
  readonly timeZone?: string;
  readonly moments?: Partial<MomentOptions>;
  /** タグなしで拾うときの、話題に当たる投稿からの前後の長さ(秒)。既定は DEFAULT_CONTEXT_SECONDS。 */
  readonly contextSeconds?: number;
  /**
   * 参加者のほかの投稿(other)を入れるか。既定は入れる(手元で見るとき)。
   * 公開用には入れない。画面で隠していても HTML の中には入ってしまうため。
   */
  readonly includeOther?: boolean;
}

interface PostRow {
  id: string;
  pubkey: string;
  created_at: number;
  content: string;
  tags: string;
}

/** 閲覧注意(NIP-36)。content-warning という名前のタグがあるか。 */
function hasContentWarning(tags: string): boolean {
  const parsed = JSON.parse(tags) as unknown[];
  return parsed.some((tag) => Array.isArray(tag) && tag[0] === "content-warning");
}

function target(digest: DigestConfig, topics: readonly TopicConfig[]) {
  if (digest.window.kind !== "absolute") {
    throw new FlowInputError(
      `まとめ ${digest.slug} の window に、始まりと終わりを書く(流れのページは期間を決めて作る)`,
    );
  }
  if (digest.topics.length !== 1) {
    throw new FlowInputError(
      `まとめ ${digest.slug} の topics は 1 つにする(流れのページは 1 つの話題を並べる)`,
    );
  }
  const topic = topics.find((candidate) => candidate.id === digest.topics[0]);
  if (topic === undefined) throw new FlowInputError(`話題 ${digest.topics[0]} が設定にない`);
  return { topic, window: digest.window };
}

/** まとめの参加者(前後 1 日のあいだに、その話題に当たる投稿をした人。除外リストの人は入れない)。 */
export function digestAuthors(
  db: Db,
  digest: DigestConfig,
  topics: readonly TopicConfig[],
): string[] {
  const { topic, window } = target(digest, topics);
  return db
    .prepare(
      `SELECT DISTINCT e.pubkey FROM topic_posts t
       JOIN events e ON e.id = t.event_id
       WHERE t.topic_id = ? AND t.confidence >= ?
         AND e.kind = 1 AND e.deleted_at IS NULL
         AND e.created_at >= ? AND e.created_at < ?
         AND NOT EXISTS (SELECT 1 FROM ignore i WHERE i.pubkey = e.pubkey)
       ORDER BY e.pubkey`,
    )
    .pluck()
    .all(
      topic.id,
      digest.minConfidence,
      window.from - AROUND_SECONDS,
      window.until + AROUND_SECONDS,
    ) as string[];
}

export function flowInputFromDb(options: DigestFlowOptions): FlowInput {
  const { db, digest } = options;
  const { topic, window } = target(digest, options.topics);
  const momentOptions: MomentOptions = {
    ...DEFAULT_MOMENT_OPTIONS,
    exclude: topic.include,
    ...options.moments,
  };

  const lanes: FlowLaneInput[] =
    topic.lanes.length > 0
      ? topic.lanes.map((lane) => ({ id: lane.id, name: lane.name, default: lane.default }))
      : [{ id: topic.id, name: topic.name, default: true }];
  const laneIds = new Set(lanes.map((lane) => lane.id));
  const fallback = (lanes.find((lane) => lane.default === true) ?? lanes[0])?.id ?? topic.id;

  const participants = new Set(digestAuthors(db, digest, options.topics));
  const profiles = new Map(
    (
      db.prepare("SELECT pubkey, name, picture, bot FROM profiles").all() as {
        pubkey: string;
        name: string | null;
        picture: string | null;
        bot: number;
      }[]
    ).map((row) => [row.pubkey, row]),
  );
  const isBot = (pubkey: string) => profiles.get(pubkey)?.bot === 1;

  const rows = (
    db
      .prepare(
        `SELECT id, pubkey, created_at, content, tags FROM events
         WHERE kind = 1 AND deleted_at IS NULL AND created_at >= ? AND created_at < ?
           AND NOT EXISTS (SELECT 1 FROM ignore i WHERE i.pubkey = events.pubkey)
         ORDER BY created_at, id`,
      )
      .all(window.from, window.until) as PostRow[]
  ).filter((row) => participants.has(row.pubkey));

  const matches = new Map(
    (
      db
        .prepare(
          `SELECT t.event_id, t.lane, t.reason FROM topic_posts t
           JOIN events e ON e.id = t.event_id
           WHERE t.topic_id = ? AND t.confidence >= ? AND e.created_at >= ? AND e.created_at < ?`,
        )
        .all(topic.id, digest.minConfidence, window.from, window.until) as {
        event_id: string;
        lane: string | null;
        reason: string;
      }[]
    ).map((row) => [row.event_id, row]),
  );

  // 人ごとの、話題に当たる投稿の時刻(タグなしで拾うときの手がかり)。
  const contextSeconds = options.contextSeconds ?? DEFAULT_CONTEXT_SECONDS;
  const topicTimes = new Map<string, number[]>();
  for (const row of db
    .prepare(
      `SELECT e.pubkey, e.created_at FROM topic_posts t
       JOIN events e ON e.id = t.event_id
       WHERE t.topic_id = ? AND t.confidence >= ? AND e.kind = 1 AND e.deleted_at IS NULL
         AND e.created_at >= ? AND e.created_at < ?
       ORDER BY e.created_at`,
    )
    .all(
      topic.id,
      digest.minConfidence,
      window.from - AROUND_SECONDS,
      window.until + AROUND_SECONDS,
    ) as { pubkey: string; created_at: number }[]) {
    const list = topicTimes.get(row.pubkey);
    if (list === undefined) topicTimes.set(row.pubkey, [row.created_at]);
    else list.push(row.created_at);
  }
  /** その人が、at の前後 contextSeconds のうちに話題に当たる投稿をしているか。 */
  const engaged = (pubkey: string, at: number) =>
    (topicTimes.get(pubkey) ?? []).some((time) => Math.abs(time - at) <= contextSeconds);

  const links = new Map<string, { type: string; target: string }[]>();
  for (const link of db
    .prepare(
      `SELECT l.event_id, l.type, l.target FROM links l
       JOIN events e ON e.id = l.event_id
       WHERE e.created_at >= ? AND e.created_at < ? AND l.type IN ('hashtag', 'reply', 'root', 'quote')`,
    )
    .all(window.from, window.until) as { event_id: string; type: string; target: string }[]) {
    const list = links.get(link.event_id);
    if (list === undefined) links.set(link.event_id, [link]);
    else list.push(link);
  }
  const targets = (id: string, type: string) =>
    (links.get(id) ?? []).filter((link) => link.type === type).map((link) => link.target);

  // 場面: 参加者(ボットを自己申告した人を除く)の、話題に当たる投稿の前後の投稿で、語の急な増え方を数える。
  const baseline = countBaseline(
    db
      .prepare(
        "SELECT content FROM events WHERE kind = 1 AND deleted_at IS NULL AND created_at >= ? AND created_at < ?",
      )
      .pluck()
      .iterate(window.from - AROUND_SECONDS, window.until + AROUND_SECONDS) as Iterable<string>,
    momentOptions.exclude,
  );
  const people = rows.filter((row) => !isBot(row.pubkey) && engaged(row.pubkey, row.created_at));
  const bursts = detectBursts(
    people.map((row) => ({
      id: row.id,
      author: row.pubkey,
      at: row.created_at,
      content: row.content,
    })),
    baseline,
    momentOptions,
  );
  const moments = groupMoments(bursts, digest.timetable, momentOptions);
  const burstOf = new Map<string, string>();
  for (const burst of bursts) {
    for (const id of burst.posts) if (!burstOf.has(id)) burstOf.set(id, burst.label);
  }

  // 出どころを決める。
  const classified = new Map<
    string,
    { kind: FlowKind; why: string; marks: string[]; lane: string }
  >();
  for (const row of rows) {
    const match = matches.get(row.id);
    const byTerms = laneByTerms(topic.lanes, row.content);
    const lane =
      match?.lane !== null && match?.lane !== undefined && laneIds.has(match.lane)
        ? match.lane
        : (byTerms?.lane ?? fallback);
    if (match !== undefined) {
      const tagged = matchedTerms(topic, row.content, targets(row.id, "hashtag")).length > 0;
      classified.set(row.id, {
        kind: tagged ? "tagged" : "picked",
        why: tagged ? "" : match.reason.trim() || "話題に当たった",
        marks: [],
        lane,
      });
      continue;
    }
    const pickable = !isBot(row.pubkey) && engaged(row.pubkey, row.created_at);
    const burst = pickable ? burstOf.get(row.id) : undefined;
    if (burst !== undefined) {
      classified.set(row.id, {
        kind: "picked",
        why: `場内の話題「${burst}」`,
        marks: [burst],
        lane,
      });
    } else if (byTerms !== null && pickable) {
      classified.set(row.id, {
        kind: "picked",
        why: `「${byTerms.term}」`,
        marks: [byTerms.term],
        lane,
      });
    } else {
      classified.set(row.id, { kind: "other", why: "", marks: [], lane });
    }
  }
  // 表示中の投稿への返信と引用も拾う(返信先が見えていれば、話のつながりが分かるため)。
  for (let pass = 0; pass < 3; pass++) {
    let grew = false;
    for (const row of rows) {
      const entry = classified.get(row.id);
      if (entry === undefined || entry.kind !== "other" || isBot(row.pubkey)) continue;
      const parents = [
        ...targets(row.id, "reply"),
        ...targets(row.id, "root"),
        ...targets(row.id, "quote"),
      ];
      if (
        parents.some((id) => {
          const parent = classified.get(id);
          return parent !== undefined && parent.kind !== "other";
        })
      ) {
        classified.set(row.id, { ...entry, kind: "picked", why: "表示中の投稿への返信" });
        grew = true;
      }
    }
    if (!grew) break;
  }

  const includeOther = options.includeOther ?? true;
  const posts: FlowPostInput[] = rows
    .filter((row) => includeOther || classified.get(row.id)?.kind !== "other")
    .map((row) => {
      const entry = classified.get(row.id) as {
        kind: FlowKind;
        why: string;
        marks: string[];
        lane: string;
      };
      const profile = profiles.get(row.pubkey);
      return {
        at: row.created_at,
        name: profile?.name ?? null,
        pubkey: row.pubkey,
        avatar: profile?.picture ?? null,
        lane: entry.lane,
        content: row.content,
        warning: hasContentWarning(row.tags),
        bot: isBot(row.pubkey),
        kind: entry.kind,
        why: entry.why,
        marks: entry.marks,
      };
    });

  const coverage = summarizeCoverage(
    db,
    { from: window.from, until: window.until },
    options.bucketSeconds,
  );
  const complete = coverage.filter((relay) => relay.partial + relay.missing === 0).length;

  return {
    title: digest.title,
    window: { from: window.from, until: window.until },
    lanes,
    moments: moments.map((moment) => ({
      from: moment.from,
      until: moment.until,
      title:
        moment.together && moment.schedule !== null
          ? moment.schedule.title
          : `場内の話題 ${moment.labels
              .slice(0, 2)
              .map((label) => `「${label}」`)
              .join("")}`,
      terms: [...moment.labels],
      people: moment.people.length,
      planned:
        moment.schedule === null
          ? null
          : { at: moment.schedule.from, title: moment.schedule.title },
      together: moment.together,
    })),
    schedule: digest.timetable.map((entry) => ({
      from: entry.from,
      until: entry.until,
      title: entry.title,
    })),
    posts,
    // 何日にもわたるページで、投稿のない夜中の行が長く続かないようにする。
    skip_empty_rows: true,
    ...(options.timeZone === undefined ? {} : { time_zone: options.timeZone }),
    ...(coverage.length === 0
      ? {}
      : { coverage: `リレー ${coverage.length} 本中 ${complete} 本が全区間` }),
  };
}
