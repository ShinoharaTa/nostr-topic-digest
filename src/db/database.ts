import Database from "better-sqlite3";
import { MIGRATIONS } from "./migrations.js";

export type Db = Database.Database;

/**
 * 手元の SQLite を開き、スキーマを最新の版まで進めて返す。
 * path に ":memory:" を渡すとメモリ上のデータベースになる(テスト用)。
 */
export function openDatabase(path: string, migrations: readonly string[] = MIGRATIONS): Db {
  const db = new Database(path);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    migrate(db, migrations);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** データベースに記録されているスキーマの版(PRAGMA user_version)。 */
export function schemaVersion(db: Db): number {
  return db.pragma("user_version", { simple: true }) as number;
}

/**
 * まだ当てていない移行を、1 個ずつトランザクションで当てる。
 * 途中で失敗した移行は巻き戻り、版はその手前で止まる。当てた個数を返す。
 */
export function migrate(db: Db, migrations: readonly string[]): number {
  const current = schemaVersion(db);
  if (current > migrations.length) {
    throw new Error(
      `データベースのスキーマの版(${current})が、このコードの知っている版(${migrations.length})より新しい`,
    );
  }
  const pending = migrations.slice(current);
  for (const [offset, sql] of pending.entries()) {
    const version = current + offset + 1;
    db.transaction(() => {
      db.exec(sql);
      db.pragma(`user_version = ${version}`);
    })();
  }
  return pending.length;
}
