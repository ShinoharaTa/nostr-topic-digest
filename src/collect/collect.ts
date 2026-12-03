import type { Db } from "../db/database.js";
import { type NostrEvent, parseEvent } from "../nostr/event.js";
import { extractLinks } from "../preprocess/links.js";
import { type Range, recordCoverage } from "./coverage.js";
import { RelayConnection } from "./relay-client.js";

/** 取る kind(design.md 4.1 節)。1 = 本文、6 / 16 = リポスト、5 = 削除依頼、62 = 消去依頼。 */
export const COLLECT_KINDS: readonly number[] = [1, 6, 16, 5, 62];

/** 2 回目以降は、前回取った位置からこの秒数だけ巻き戻して取る(design.md 4.1 節)。 */
export const SINCE_OVERLAP_SECONDS = 600;

export interface CollectOptions {
  readonly db: Db;
  readonly relays: readonly string[];
  /** 区間の長さ(秒)。 */
  readonly bucketSeconds: number;
  /** いまの時刻(秒)。range を指定しないときは、この時刻までを取る。 */
  readonly now: number;
  /** まだ一度も取っていないリレーで、いまから遡る秒数。 */
  readonly firstWindowSeconds: number;
  /**
   * 取る範囲(from 以上 until 未満)。指定すると、前回の位置に関係なくこの範囲を取る
   * (過去の埋め直し用)。前回の位置(relay_state.last_received_at)は動かさない。
   */
  readonly range?: Range;
  /** 1 回の REQ の limit。 */
  readonly limit: number;
  /** 1 本のリレーに投げる REQ の回数の上限。 */
  readonly maxPages: number;
  /** REQ と REQ のあいだに空ける時間(ミリ秒)。既定は 0。 */
  readonly pauseMs?: number;
  readonly connectTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

/**
 * 1 本のリレーから取った結果。
 * complete = 範囲の最後まで取れた、truncated = REQ の回数の上限で打ち切った(新しい側だけ取れている)、
 * failed = 途中で失敗した(取れた分は保存してある)。
 */
export interface RelayReport {
  readonly relayUrl: string;
  readonly outcome: "complete" | "truncated" | "failed";
  /** 取ろうとした範囲。 */
  readonly requested: Range;
  /** 取れた範囲。何も取れなかったら null。 */
  readonly fetched: Range | null;
  /** 投げた REQ の回数。 */
  readonly requests: number;
  /** 届いた正しいイベントの数(同じものは 1 件に数える)。 */
  readonly received: number;
  /** そのうち、手元になかった数。 */
  readonly added: number;
  /** 形か署名が正しくなくて捨てた数(延べ)。 */
  readonly invalid: number;
  /** 頼んだ kind や範囲の外で捨てた数(延べ)。 */
  readonly outOfFilter: number;
  readonly error?: string;
}

/**
 * 検証済みのイベントを保存し、見えたリレーとつながりも記録する。新しく入れた数を返す。
 * すでにある ID は入れ直さない(消した投稿が戻らないように)。
 * 見えたリレーは、取得状況を持っているリレー(relay_state にあるもの)のときだけ記録する
 * (依頼で nevent の手がかりのリレーから取ったときに、取得状況のないリレーを増やさないため)。
 */
export function saveEvents(
  db: Db,
  relayUrl: string,
  events: readonly NostrEvent[],
  now: number,
): number {
  if (events.length === 0) return 0;
  const insertEvent = db.prepare(
    `INSERT OR IGNORE INTO events (id, pubkey, created_at, kind, content, tags, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertSeen = db.prepare(
    `INSERT OR IGNORE INTO event_relays (event_id, relay_url, seen_at)
     SELECT ?, relay_url, ? FROM relay_state WHERE relay_url = ?`,
  );
  const insertLink = db.prepare(
    "INSERT OR IGNORE INTO links (event_id, type, target) VALUES (?, ?, ?)",
  );
  let added = 0;
  db.transaction(() => {
    for (const event of events) {
      const isNew =
        insertEvent.run(
          event.id,
          event.pubkey,
          event.created_at,
          event.kind,
          event.content,
          JSON.stringify(event.tags),
          now,
        ).changes > 0;
      insertSeen.run(event.id, now, relayUrl);
      if (!isNew) continue;
      added++;
      // 取り込み時に、返信・引用・URL・ハッシュタグのつながりも抜き出しておく。
      for (const link of extractLinks(event)) insertLink.run(event.id, link.type, link.target);
    }
  })();
  return added;
}

async function collectFromRelay(options: CollectOptions, relayUrl: string): Promise<RelayReport> {
  const { db, now } = options;
  db.prepare("INSERT OR IGNORE INTO relay_state (relay_url, updated_at) VALUES (?, ?)").run(
    relayUrl,
    now,
  );
  const position = db
    .prepare("SELECT last_received_at FROM relay_state WHERE relay_url = ?")
    .pluck()
    .get(relayUrl) as number | null;
  const range = options.range;
  const since =
    range !== undefined
      ? range.from
      : position === null
        ? now - options.firstWindowSeconds
        : position - SINCE_OVERLAP_SECONDS;
  // フィルタの until は「その時刻を含む」。範囲の指定は until 未満なので 1 秒手前までを頼む。
  const upper = range !== undefined ? range.until - 1 : now;
  const requested: Range = { from: since, until: range !== undefined ? range.until : now };

  const seen = new Set<string>();
  let requests = 0;
  let added = 0;
  let invalid = 0;
  let outOfFilter = 0;
  let coveredFrom: number | null = null;
  let exhausted = false;
  let error: string | undefined;

  let connection: RelayConnection | undefined;
  try {
    connection = await RelayConnection.open(relayUrl, options.connectTimeoutMs ?? 10_000);
    let pageUntil = upper;

    // リレーは新しい順に limit 件(か、リレー側の上限)までしか返さないので、
    // 新しい投稿が 1 件も来なくなるまで、until を古い側へずらして REQ を重ねる。
    for (let page = 0; page < options.maxPages; page++) {
      if (page > 0 && options.pauseMs !== undefined && options.pauseMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.pauseMs));
      }
      const result = await connection.request(
        { kinds: COLLECT_KINDS, since, until: pageUntil, limit: options.limit },
        options.requestTimeoutMs ?? 15_000,
      );
      requests++;

      const fresh: NostrEvent[] = [];
      let pageOldest = pageUntil;
      let pageNewest = since;
      for (const raw of result.events) {
        const event = parseEvent(raw);
        if (event === null) {
          invalid++;
          continue;
        }
        const inFilter =
          COLLECT_KINDS.includes(event.kind) &&
          event.created_at >= since &&
          event.created_at <= upper;
        if (!inFilter) {
          outOfFilter++;
          continue;
        }
        if (event.created_at < pageOldest) pageOldest = event.created_at;
        if (event.created_at > pageNewest) pageNewest = event.created_at;
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        fresh.push(event);
      }
      added += saveEvents(db, relayUrl, fresh, now);

      if (result.outcome !== "eose") {
        error = `${result.outcome}: ${result.detail ?? ""}`;
        break;
      }
      if (fresh.length === 0 || pageOldest <= since) {
        exhausted = true;
        break;
      }
      // いちばん古い秒は、上限で切れて取り切れていないかもしれない。
      coveredFrom = pageOldest + 1;
      // 次の REQ はその秒から重ねて取る。重ねた REQ で新しい投稿が来なければ、続きはない
      // (その秒の投稿だけでは、複数の秒にまたがっていた前のページより少ないので、上限に届かない)。
      // ページ全体が同じ 1 秒だったときは重ねても見分けられないので、その秒を飛ばして進む。
      pageUntil = pageNewest > pageOldest ? pageOldest : pageOldest - 1;
    }
  } catch (cause) {
    error = (cause as Error).message;
  } finally {
    connection?.close();
  }

  if (exhausted) coveredFrom = since;
  const outcome = exhausted ? "complete" : error === undefined ? "truncated" : "failed";
  const fetched: Range | null =
    coveredFrom === null ? null : { from: coveredFrom, until: requested.until };

  db.transaction(() => {
    if (outcome === "failed") {
      // 位置は進めない。次の回に同じところから取り直す。
      db.prepare(
        "UPDATE relay_state SET status = 'error', last_error = ?, updated_at = ? WHERE relay_url = ?",
      ).run(error ?? "", now, relayUrl);
    } else if (range !== undefined) {
      // 範囲を指定した取得では、差分取得の位置を動かさない。
      db.prepare(
        "UPDATE relay_state SET status = 'ok', last_error = NULL, updated_at = ? WHERE relay_url = ?",
      ).run(now, relayUrl);
    } else {
      db.prepare(
        `UPDATE relay_state
         SET status = 'ok', last_error = NULL, last_received_at = ?, updated_at = ?
         WHERE relay_url = ?`,
      ).run(now, now, relayUrl);
    }
    recordCoverage(db, relayUrl, options.bucketSeconds, requested, fetched, now);
  })();

  const report = {
    relayUrl,
    outcome,
    requested,
    fetched,
    requests,
    received: seen.size,
    added,
    invalid,
    outOfFilter,
  } as const;
  return error === undefined ? report : { ...report, error };
}

/**
 * 各リレーから、前回の続き(初回は直近の firstWindowSeconds)を 1 回だけ取って保存する。
 * range を指定したときは、その範囲を取る。
 * リレーには REQ と CLOSE しか送らない。
 */
export function collectOnce(options: CollectOptions): Promise<RelayReport[]> {
  return Promise.all(options.relays.map((relayUrl) => collectFromRelay(options, relayUrl)));
}
