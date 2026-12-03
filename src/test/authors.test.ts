import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, openDatabase } from "../db/database.js";
import { recordAdd, recordRemove } from "../requests/requests.js";
import { topicAuthors } from "../topics/authors.js";

const B = 1_800_000_000;
const id = (n: number) => n.toString(16).padStart(64, "0");
const person = (n: number) => (0xa000 + n).toString(16).padStart(64, "0");

let db: Db;
let serial = 1;

beforeEach(() => {
  db = openDatabase(":memory:");
  serial = 1;
  db.prepare(
    `INSERT INTO topics (id, version, name, description, include, exclude, lanes, created_at)
     VALUES ('nostrasia', 1, 'Nostrasia', '', '[]', '[]', '[]', 0), ('other', 1, 'Other', '', '[]', '[]', '[]', 0)`,
  ).run();
});

afterEach(() => {
  db.close();
});

function add(pubkey: string, seconds: number, topic: string | null, confidence = 0.9): string {
  const eventId = id(serial++);
  db.prepare(
    `INSERT INTO events (id, pubkey, created_at, kind, content, tags, received_at)
     VALUES (?, ?, ?, 1, '', '[]', 0)`,
  ).run(eventId, pubkey, B + seconds);
  if (topic !== null) {
    db.prepare(
      `INSERT INTO topic_posts (topic_id, event_id, topic_version, confidence, reason)
       VALUES (?, ?, 1, ?, '')`,
    ).run(topic, eventId, confidence);
  }
  return eventId;
}

describe("topicAuthors", () => {
  it("範囲のあいだに話題に当たる投稿をした人を、公開鍵の順に返す", () => {
    add(person(3), 10, "nostrasia");
    add(person(1), 20, "nostrasia");
    add(person(1), 30, "nostrasia");
    add(person(2), 40, null);
    add(person(4), 50, "other");
    expect(topicAuthors(db, "nostrasia", { from: B, until: B + 60 }, 0.5)).toEqual([
      person(1),
      person(3),
    ]);
  });

  it("範囲の外、確からしさが下限より低いもの、消した投稿、除外リストの人は入れない", () => {
    add(person(1), -1, "nostrasia");
    add(person(2), 60, "nostrasia");
    add(person(3), 10, "nostrasia", 0.4);
    const removed = add(person(4), 10, "nostrasia");
    add(person(5), 10, "nostrasia");
    add(person(6), 10, "nostrasia");
    db.prepare("UPDATE events SET deleted_at = 1 WHERE id = ?").run(removed);
    db.prepare("INSERT INTO ignore (pubkey, reason, created_at) VALUES (?, 'bot', 0)").run(
      person(5),
    );
    expect(topicAuthors(db, "nostrasia", { from: B, until: B + 60 }, 0.5)).toEqual([person(6)]);
  });

  it("追加の依頼があった投稿の人は入れ、載せない投稿の依頼があった投稿だけの人は入れない", () => {
    const added = add(person(1), 10, null);
    add(person(2), 10, "other");
    recordAdd(db, { id: id(2), topic: "other", now: 0 });
    const hidden = add(person(3), 10, "nostrasia");
    recordAdd(db, { id: added, topic: "nostrasia", now: 0 });
    recordRemove(db, { id: hidden, deletionFound: false, now: 0 });
    expect(topicAuthors(db, "nostrasia", { from: B, until: B + 60 }, 0.5)).toEqual([person(1)]);
  });
});
