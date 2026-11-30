import type { Range } from "../collect/coverage.js";
import type { Db } from "../db/database.js";
import { extractLinks } from "./links.js";

export interface PreprocessResult {
  /** 見たイベントの数。 */
  readonly events: number;
  /** 新しく入れたつながりの数。 */
  readonly linksAdded: number;
}

/**
 * range(created_at で from 以上 until 未満)のイベントからつながりを抜き出し、links に入れる。
 * 何度動かしても結果は変わらない(すでにあるつながりはそのまま)。消した投稿は見ない。
 */
export function preprocessRange(db: Db, range: Range): PreprocessResult {
  const rows = db
    .prepare(
      `SELECT id, kind, content, tags FROM events
       WHERE created_at >= ? AND created_at < ? AND deleted_at IS NULL`,
    )
    .all(range.from, range.until) as { id: string; kind: number; content: string; tags: string }[];
  const insert = db.prepare(
    "INSERT OR IGNORE INTO links (event_id, type, target) VALUES (?, ?, ?)",
  );
  let linksAdded = 0;
  db.transaction(() => {
    for (const row of rows) {
      const tags = JSON.parse(row.tags) as string[][];
      for (const link of extractLinks({ kind: row.kind, content: row.content, tags })) {
        linksAdded += insert.run(row.id, link.type, link.target).changes;
      }
    }
  })();
  return { events: rows.length, linksAdded };
}
