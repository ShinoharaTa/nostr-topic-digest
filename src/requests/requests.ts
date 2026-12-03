/**
 * 削除・追加の依頼(design.md 10 章)。依頼を受けた人が、投稿を nevent か note で指して記録する。
 * - remove: どの話題の書き出しにも出さない。作者の削除依頼(kind 5)が見つかれば、いつもの削除の反映も当たる。
 * - add: その話題に当たった投稿として書き出す(確からしさ 1、理由「依頼で追加」)。
 * 記録は手元の post_requests にだけ持つ。同じ投稿への依頼は、あとのものが勝つ。
 * nevent と note の読み方は docs/nips.md(NIP-19 / NIP-21)。
 */
import { decode } from "nostr-tools/nip19";
import type { Db } from "../db/database.js";

const HEX64 = /^[0-9a-f]{64}$/;
/** NIP-19: bech32 の文字列は 5000 文字までにすべき。 */
const MAX_POINTER_CHARS = 5000;
/** nevent のリレーの手がかりのうち、読みに行く数の上限。 */
const MAX_RELAY_HINTS = 3;

export const ADDED_REASON = "依頼で追加";

export class RequestError extends Error {}

/** nevent か note で指された投稿。 */
export interface PostPointer {
  readonly id: string;
  /** nevent の relay(wss:// のものだけ。上限まで)。 */
  readonly relays: readonly string[];
  /** nevent の author。 */
  readonly author?: string;
  /** nevent の kind。 */
  readonly kind?: number;
  /** 使わなかった relay の手がかり。 */
  readonly skippedRelays: readonly string[];
}

/**
 * note か nevent(先頭の nostr: はあってもなくてもよい)を読む。
 * それ以外の識別子や 16 進の ID は断る。nsec は秘密鍵なので、値を出さずに断る。
 */
export function parsePointer(text: string): PostPointer {
  const trimmed = text.trim().replace(/^nostr:/i, "");
  if (/^nsec1/i.test(trimmed)) {
    throw new RequestError(
      "nsec(秘密鍵)が渡された。使わずに捨てた。投稿を指す note か nevent を渡す",
    );
  }
  if (trimmed.length > MAX_POINTER_CHARS) {
    throw new RequestError(`長すぎる(${MAX_POINTER_CHARS} 文字まで)`);
  }
  if (HEX64.test(trimmed)) {
    throw new RequestError("16 進の ID ではなく、note か nevent を渡す(取り違えを防ぐため)");
  }
  let decoded: ReturnType<typeof decode>;
  try {
    decoded = decode(trimmed);
  } catch {
    throw new RequestError("note か nevent として読めない");
  }
  if (decoded.type === "note") {
    return { id: decoded.data, relays: [], skippedRelays: [] };
  }
  if (decoded.type !== "nevent") {
    throw new RequestError(`投稿を指す note か nevent を渡す(渡されたのは ${decoded.type})`);
  }
  const { id, author, kind } = decoded.data;
  if (!HEX64.test(id)) throw new RequestError("nevent のイベント ID が 32 バイトでない");
  if (author !== undefined && !HEX64.test(author)) {
    throw new RequestError("nevent の author が 32 バイトでない");
  }
  const relays: string[] = [];
  const skippedRelays: string[] = [];
  for (const relay of decoded.data.relays ?? []) {
    // 依頼してきた人が書いた手がかりなので、wss:// のものだけを、上限まで使う。
    if (/^wss:\/\/[^\s/]+/i.test(relay) && relays.length < MAX_RELAY_HINTS) relays.push(relay);
    else skippedRelays.push(relay);
  }
  return {
    id,
    relays,
    skippedRelays,
    ...(author === undefined ? {} : { author }),
    ...(kind === undefined ? {} : { kind }),
  };
}

/** リレーの URL を比べるための形(大文字と小文字、末尾の「/」をそろえる)。 */
function relayKey(url: string): string {
  return url.trim().toLowerCase().replace(/\/+$/, "");
}

/** 設定のリレーに、nevent の手がかりを足す(同じものは 1 つにする)。 */
export function relaysToAsk(configured: readonly string[], hints: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const url of [...configured, ...hints]) {
    const key = relayKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(url);
  }
  return result;
}

export interface RecordOutcome {
  /** 消した、前の依頼(あとの依頼が勝つため)。 */
  readonly replaced: readonly { readonly action: "remove" | "add"; readonly topic: string }[];
}

/** 載せない投稿として記録する。同じ投稿の add は消す。 */
export function recordRemove(
  db: Db,
  request: { id: string; deletionFound: boolean; note?: string; now: number },
): RecordOutcome {
  return db.transaction(() => {
    const replaced = db
      .prepare("DELETE FROM post_requests WHERE event_id = ? AND action = 'add' RETURNING topic_id")
      .pluck()
      .all(request.id) as string[];
    db.prepare(
      `INSERT INTO post_requests (event_id, action, topic_id, deletion_found, note, requested_at)
       VALUES (?, 'remove', '', ?, ?, ?)
       ON CONFLICT (event_id, action, topic_id) DO UPDATE SET
         deletion_found = max(deletion_found, excluded.deletion_found),
         note = coalesce(excluded.note, note)`,
    ).run(request.id, request.deletionFound ? 1 : 0, request.note ?? null, request.now);
    return { replaced: replaced.map((topic) => ({ action: "add" as const, topic })) };
  })();
}

/** 話題に足す投稿として記録する。同じ投稿の remove は消す。 */
export function recordAdd(
  db: Db,
  request: { id: string; topic: string; note?: string; now: number },
): RecordOutcome {
  return db.transaction(() => {
    const removed =
      db
        .prepare("DELETE FROM post_requests WHERE event_id = ? AND action = 'remove'")
        .run(request.id).changes > 0;
    db.prepare(
      `INSERT INTO post_requests (event_id, action, topic_id, note, requested_at)
       VALUES (?, 'add', ?, ?, ?)
       ON CONFLICT (event_id, action, topic_id) DO UPDATE SET
         note = coalesce(excluded.note, note)`,
    ).run(request.id, request.topic, request.note ?? null, request.now);
    return { replaced: removed ? [{ action: "remove" as const, topic: "" }] : [] };
  })();
}

export interface RequestRow {
  readonly event_id: string;
  readonly action: "remove" | "add";
  readonly topic_id: string;
  readonly deletion_found: number;
  readonly note: string | null;
  readonly requested_at: number;
  /** 手元にある投稿の作者と時刻と、消したか(手元になければ null)。 */
  readonly pubkey: string | null;
  readonly created_at: number | null;
  readonly deleted_at: number | null;
}

/** 記録した依頼を、記録した順に返す。 */
export function listRequests(db: Db): RequestRow[] {
  return db
    .prepare(
      `SELECT r.event_id, r.action, r.topic_id, r.deletion_found, r.note, r.requested_at,
              e.pubkey, e.created_at, e.deleted_at
       FROM post_requests r LEFT JOIN events e ON e.id = r.event_id
       ORDER BY r.requested_at, r.event_id, r.action, r.topic_id`,
    )
    .all() as RequestRow[];
}
