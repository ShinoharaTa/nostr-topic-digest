/**
 * 削除・追加の依頼を受けて、リレーに投稿と削除依頼を読み取りに行き、手元に反映して記録する(design.md 10 章)。
 * リレーに送るのは REQ と CLOSE だけ。
 */
import { saveEvents } from "../collect/collect.js";
import { type LookupResult, lookupEvent } from "../collect/lookup.js";
import type { Db } from "../db/database.js";
import type { NostrEvent } from "../nostr/event.js";
import { applyDeletions } from "../preprocess/deletions.js";
import {
  type PostPointer,
  type RecordOutcome,
  RequestError,
  recordAdd,
  recordRemove,
  relaysToAsk,
} from "./requests.js";

export interface RequestOptions {
  readonly db: Db;
  readonly pointer: PostPointer;
  /** 設定のリレー(読みに行く先。nevent の手がかりを足す。消去依頼の宛先とも比べる)。 */
  readonly relays: readonly string[];
  readonly note?: string;
  readonly now: number;
  readonly connectTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

interface LocalEvent {
  readonly pubkey: string;
  readonly kind: number;
  readonly created_at: number;
  readonly content: string;
  readonly deleted_at: number | null;
}

function readLocal(db: Db, id: string): LocalEvent | undefined {
  return db
    .prepare("SELECT pubkey, kind, created_at, content, deleted_at FROM events WHERE id = ?")
    .get(id) as LocalEvent | undefined;
}

/** 手元に、作者が同じ削除依頼(kind 5 の e タグがこの ID)があるか。 */
function hasLocalDeletion(db: Db, id: string, author: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM events d
         WHERE d.kind = 5 AND d.pubkey = ?
           AND EXISTS (SELECT 1 FROM json_each(d.tags) t
                       WHERE json_extract(t.value, '$[0]') = 'e' AND json_extract(t.value, '$[1]') = ?)`,
      )
      .get(author, id) !== undefined
  );
}

/** 届いた削除依頼を保存し、手元のデータに反映する。 */
function saveDeletions(db: Db, options: RequestOptions, lookup: LookupResult): void {
  for (const found of lookup.deletions) saveEvents(db, found.relay, [found.event], options.now);
  applyDeletions(db, options.relays, options.now);
}

export interface RemoveReport {
  /** 依頼の前に、手元に投稿があったか(deleted は、すでに消してあった)。 */
  readonly local: "present" | "deleted" | "absent";
  /**
   * 削除依頼と比べた作者の出どころ。local = 手元の投稿、relay = リレーから届いた投稿、
   * hint = nevent の author(投稿は見つからず、確かめられていない)、null = 分からない(削除依頼は確かめられない)。
   */
  readonly authorFrom: "local" | "relay" | "hint" | null;
  /** 作者の削除依頼が見つかったか(手元にあったものを含む)。 */
  readonly deletionFound: boolean;
  /** この依頼で手元の投稿を消したか(作者の削除依頼による)。 */
  readonly erased: boolean;
  readonly lookup: LookupResult;
  readonly outcome: RecordOutcome;
}

/**
 * 載せない投稿として記録する。リレーに投稿(作者を知るため)と作者の削除依頼を探しに行き、
 * 削除依頼が見つかれば保存して反映する。見つからなくても記録する(書き出しには出さない)。
 * 投稿そのものは保存しない。
 */
export async function requestRemove(options: RequestOptions): Promise<RemoveReport> {
  const { db, pointer } = options;
  const before = readLocal(db, pointer.id);
  const lookup = await lookupEvent({
    relays: relaysToAsk(options.relays, pointer.relays),
    id: pointer.id,
    ...(before === undefined
      ? {
          ...(pointer.author === undefined ? {} : { author: pointer.author }),
          ...(pointer.kind === undefined ? {} : { kind: pointer.kind }),
        }
      : { author: before.pubkey }),
    fetchEvent: before === undefined,
    ...(options.connectTimeoutMs === undefined
      ? {}
      : { connectTimeoutMs: options.connectTimeoutMs }),
    ...(options.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.requestTimeoutMs }),
  });
  saveDeletions(db, options, lookup);
  const after = readLocal(db, pointer.id);
  const deletionFound = lookup.author !== null && hasLocalDeletion(db, pointer.id, lookup.author);
  const outcome = recordRemove(db, {
    id: pointer.id,
    deletionFound,
    ...(options.note === undefined ? {} : { note: options.note }),
    now: options.now,
  });
  return {
    local: before === undefined ? "absent" : before.deleted_at === null ? "present" : "deleted",
    authorFrom:
      before !== undefined
        ? "local"
        : lookup.event !== null
          ? "relay"
          : lookup.author !== null
            ? "hint"
            : null,
    deletionFound,
    erased: before?.deleted_at === null && after?.deleted_at !== null,
    lookup,
    outcome,
  };
}

export interface AddReport {
  /** 足した投稿(手元にあったか、リレーから取ったもの)。 */
  readonly event: Pick<NostrEvent, "id" | "pubkey" | "created_at" | "content">;
  /** リレーから取って保存したか(false は手元にあった)。 */
  readonly fetched: boolean;
  /** 作者が除外リストにいるか(いれば書き出しには出ない)。 */
  readonly ignored: boolean;
  readonly lookup: LookupResult;
  readonly outcome: RecordOutcome;
}

/**
 * 話題に足す投稿として記録する。手元になければリレーから取って保存する。
 * kind 1 でないもの、見つからないもの、消してあるもの、作者の削除依頼があるものは断る(RequestError)。
 */
export async function requestAdd(options: RequestOptions & { topic: string }): Promise<AddReport> {
  const { db, pointer } = options;
  const before = readLocal(db, pointer.id);
  if (before !== undefined && before.deleted_at !== null) {
    throw new RequestError("この投稿は削除依頼などで消してあるので足せない");
  }
  if (before !== undefined && before.kind !== 1) {
    throw new RequestError(`この投稿は kind ${before.kind}。足せるのは kind 1 だけ`);
  }
  const lookup = await lookupEvent({
    relays: relaysToAsk(options.relays, pointer.relays),
    id: pointer.id,
    ...(before === undefined
      ? {
          ...(pointer.author === undefined ? {} : { author: pointer.author }),
          ...(pointer.kind === undefined ? {} : { kind: pointer.kind }),
        }
      : { author: before.pubkey }),
    fetchEvent: before === undefined,
    ...(options.connectTimeoutMs === undefined
      ? {}
      : { connectTimeoutMs: options.connectTimeoutMs }),
    ...(options.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.requestTimeoutMs }),
  });
  if (lookup.deletions.length > 0) {
    saveDeletions(db, options, lookup);
    throw new RequestError(
      "作者がこの投稿に削除依頼を出しているので足せない(削除依頼は保存して反映した)",
    );
  }
  const event = before === undefined ? lookup.event : { id: pointer.id, ...before };
  if (event === null) {
    const detail = lookup.errors.join("、");
    throw new RequestError(
      `リレーで見つからなかった(REQ ${lookup.requests} 回)${detail === "" ? "" : `: ${detail}`}`,
    );
  }
  if (before === undefined && lookup.event !== null) {
    if (lookup.event.kind !== 1) {
      throw new RequestError(`この投稿は kind ${lookup.event.kind}。足せるのは kind 1 だけ`);
    }
    saveEvents(db, lookup.eventRelay as string, [lookup.event], options.now);
  }
  const outcome = recordAdd(db, {
    id: pointer.id,
    topic: options.topic,
    ...(options.note === undefined ? {} : { note: options.note }),
    now: options.now,
  });
  const ignored =
    db.prepare("SELECT 1 FROM ignore WHERE pubkey = ?").get(event.pubkey) !== undefined;
  return {
    event: {
      id: pointer.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      content: event.content,
    },
    fetched: before === undefined,
    ignored,
    lookup,
    outcome,
  };
}
