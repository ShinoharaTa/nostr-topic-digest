/**
 * 削除依頼(NIP-09)、消去依頼(NIP-62)、有効期限(NIP-40)を、手元のデータに反映する(design.md 10 章)。
 * 読み方の根拠は docs/nips.md。
 *
 * 消すときは、行を残して本文とタグを空にし、消した時刻を入れる(もう一度届いても戻らないように。収集は
 * INSERT OR IGNORE なので、同じ ID の行があれば入れ直さない)。あわせて、その投稿から抜き出したつながりと、
 * 判定の結果(理由に本文が入ることがある)を消す。その投稿をリポストした投稿に埋め込まれた本文も空にする。
 * 削除依頼と消去依頼そのものは消さない(あとから届いた投稿にも当てるため)。
 */
import type { Db } from "../db/database.js";

const HEX64 = /^[0-9a-f]{64}$/;

export interface DeletionResult {
  /** 削除依頼で消した投稿の数。 */
  readonly deleted: number;
  /** 消去依頼で消した投稿の数。 */
  readonly vanished: number;
  /** 有効期限が過ぎて消した投稿の数。 */
  readonly expired: number;
  /** 消去依頼で消したプロフィールの数。 */
  readonly profiles: number;
}

function parseTags(text: string): string[][] {
  try {
    const tags = JSON.parse(text) as unknown;
    return Array.isArray(tags) ? (tags.filter((tag) => Array.isArray(tag)) as string[][]) : [];
  } catch {
    return [];
  }
}

/** リレーの URL を比べるための形(大文字と小文字、末尾の「/」をそろえる)。 */
function relayKey(url: string): string {
  return url.trim().toLowerCase().replace(/\/+$/, "");
}

/**
 * 手元のデータに、削除依頼・消去依頼・有効期限を反映する。何度動かしても結果は変わらない。
 * relays は、こちらが読んでいるリレー(消去依頼の宛先と比べる)。now は、有効期限と比べる時刻(秒)。
 */
export function applyDeletions(db: Db, relays: readonly string[], now: number): DeletionResult {
  const erase = db.prepare(
    `UPDATE events SET content = '', tags = '[]', deleted_at = ?
     WHERE id = ? AND deleted_at IS NULL AND kind NOT IN (5, 62)`,
  );
  const dropLinks = db.prepare("DELETE FROM links WHERE event_id = ?");
  const dropMatches = db.prepare("DELETE FROM topic_posts WHERE event_id = ?");
  const blankReposts = db.prepare(
    `UPDATE events SET content = ''
     WHERE kind IN (6, 16) AND content <> ''
       AND id IN (SELECT event_id FROM links WHERE type = 'repost' AND target = ?)`,
  );
  const eraseEvent = (id: string): boolean => {
    if (erase.run(now, id).changes === 0) return false;
    dropLinks.run(id);
    dropMatches.run(id);
    blankReposts.run(id);
    return true;
  };

  let deleted = 0;
  let vanished = 0;
  let expired = 0;
  let profiles = 0;

  db.transaction(() => {
    // NIP-09: 削除依頼と同じ人の投稿だけを消す(違う人の投稿を指していても消さない)。
    const ownerOf = db
      .prepare("SELECT pubkey FROM events WHERE id = ? AND deleted_at IS NULL")
      .pluck();
    for (const request of db.prepare("SELECT pubkey, tags FROM events WHERE kind = 5").all() as {
      pubkey: string;
      tags: string;
    }[]) {
      for (const tag of parseTags(request.tags)) {
        const target = tag[1] ?? "";
        if (tag[0] !== "e" || !HEX64.test(target)) continue;
        if (ownerOf.get(target) !== request.pubkey) continue;
        if (eraseEvent(target)) deleted++;
      }
    }

    // NIP-62: 宛先が ALL_RELAYS か、こちらが読んでいるリレーなら、その人の依頼の時刻までのイベントをすべて消す。
    const ours = new Set(relays.map(relayKey));
    const before = db
      .prepare("SELECT id FROM events WHERE pubkey = ? AND created_at <= ? AND deleted_at IS NULL")
      .pluck();
    const dropProfile = db.prepare(
      "DELETE FROM profiles WHERE pubkey = ? AND event_created_at <= ?",
    );
    for (const request of db
      .prepare("SELECT pubkey, created_at, tags FROM events WHERE kind = 62")
      .all() as {
      pubkey: string;
      created_at: number;
      tags: string;
    }[]) {
      const targeted = parseTags(request.tags).some(
        (tag) =>
          tag[0] === "relay" && (tag[1] === "ALL_RELAYS" || ours.has(relayKey(tag[1] ?? ""))),
      );
      if (!targeted) continue;
      for (const id of before.all(request.pubkey, request.created_at) as string[]) {
        if (eraseEvent(id)) vanished++;
      }
      // 消去依頼の時刻までの削除依頼も、本文を空にする(依頼そのものは、あとから届いた投稿に当てるため残す)。
      db.prepare(
        "UPDATE events SET content = '' WHERE pubkey = ? AND kind = 5 AND created_at <= ? AND content <> ''",
      ).run(request.pubkey, request.created_at);
      profiles += dropProfile.run(request.pubkey, request.created_at).changes;
    }

    // NIP-40: 有効期限が過ぎた投稿を消す。
    for (const row of db
      .prepare(
        `SELECT id, tags FROM events
         WHERE deleted_at IS NULL AND kind NOT IN (5, 62) AND tags LIKE '%"expiration"%'`,
      )
      .all() as { id: string; tags: string }[]) {
      const tag = parseTags(row.tags).find((candidate) => candidate[0] === "expiration");
      const at = Number(tag?.[1]);
      if (!/^\d+$/.test(tag?.[1] ?? "") || !Number.isSafeInteger(at) || at > now) continue;
      if (eraseEvent(row.id)) expired++;
    }
  })();

  return { deleted, vanished, expired, profiles };
}

/** 反映の結果を 1 行にする。 */
export function describeDeletions(result: DeletionResult): string {
  return `削除の反映: 削除依頼で ${result.deleted} 件、消去依頼で ${result.vanished} 件(プロフィール ${result.profiles} 件)、有効期限で ${result.expired} 件を消した`;
}
