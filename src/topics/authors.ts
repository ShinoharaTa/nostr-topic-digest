import type { Range } from "../collect/coverage.js";
import type { Db } from "../db/database.js";

/**
 * range のあいだに、話題に当たる投稿(確からしさが minConfidence 以上)をした人。
 * 消した投稿と、除外リストの人は入れない。公開鍵の順に返す。
 */
export function topicAuthors(
  db: Db,
  topicId: string,
  range: Range,
  minConfidence: number,
): string[] {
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
    .all(topicId, minConfidence, range.from, range.until) as string[];
}
