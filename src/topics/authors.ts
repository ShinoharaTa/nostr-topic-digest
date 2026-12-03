import type { Range } from "../collect/coverage.js";
import type { Db } from "../db/database.js";

/**
 * range のあいだに、話題に当たる投稿(確からしさが minConfidence 以上か、追加の依頼があったもの)をした人。
 * 消した投稿、載せない投稿の依頼があったもの、除外リストの人は入れない。公開鍵の順に返す。
 */
export function topicAuthors(
  db: Db,
  topicId: string,
  range: Range,
  minConfidence: number,
): string[] {
  return db
    .prepare(
      `SELECT DISTINCT e.pubkey FROM events e
       WHERE (EXISTS (SELECT 1 FROM topic_posts t
                      WHERE t.event_id = e.id AND t.topic_id = ? AND t.confidence >= ?)
              OR EXISTS (SELECT 1 FROM post_requests a
                         WHERE a.event_id = e.id AND a.action = 'add' AND a.topic_id = ?))
         AND e.kind = 1 AND e.deleted_at IS NULL
         AND e.created_at >= ? AND e.created_at < ?
         AND NOT EXISTS (SELECT 1 FROM ignore i WHERE i.pubkey = e.pubkey)
         AND NOT EXISTS (SELECT 1 FROM post_requests r WHERE r.event_id = e.id AND r.action = 'remove')
       ORDER BY e.pubkey`,
    )
    .pluck()
    .all(topicId, minConfidence, topicId, range.from, range.until) as string[];
}
