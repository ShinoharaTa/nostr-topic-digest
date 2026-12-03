import { neventEncode, noteEncode, npubEncode, nsecEncode } from "nostr-tools/nip19";
import { getPublicKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, openDatabase } from "../db/database.js";
import type { NostrEvent } from "../nostr/event.js";
import { requestAdd, requestRemove } from "../requests/apply.js";
import {
  listRequests,
  parsePointer,
  RequestError,
  recordAdd,
  recordRemove,
  relaysToAsk,
} from "../requests/requests.js";
import { FakeRelay, newKey, signEvent } from "./helpers/fake-relay.js";

const NOW = 1_800_000_000;
const AT = NOW - 3600;

let db: Db;
let relayA: FakeRelay;
let relayB: FakeRelay;

beforeEach(async () => {
  db = openDatabase(":memory:");
  relayA = await FakeRelay.start();
  relayB = await FakeRelay.start();
});

afterEach(async () => {
  // リレーへ送ったのは REQ と CLOSE だけ。
  for (const relay of [relayA, relayB]) {
    const types = new Set(relay.messages.map((m) => m[0]));
    expect([...types].filter((t) => t !== "REQ" && t !== "CLOSE")).toEqual([]);
  }
  await relayA.stop();
  await relayB.stop();
  db.close();
});

const timeouts = { connectTimeoutMs: 500, requestTimeoutMs: 300 };

function saveLocal(event: NostrEvent): void {
  db.prepare(
    `INSERT INTO events (id, pubkey, created_at, kind, content, tags, received_at)
     VALUES (?, ?, ?, ?, ?, ?, 0)`,
  ).run(
    event.id,
    event.pubkey,
    event.created_at,
    event.kind,
    event.content,
    JSON.stringify(event.tags),
  );
}

const deletionOf = (key: Uint8Array, target: string) =>
  signEvent(key, { kind: 5, created_at: AT + 60, tags: [["e", target]] });

const requests = () =>
  db
    .prepare(
      "SELECT event_id, action, topic_id, deletion_found FROM post_requests ORDER BY action, topic_id",
    )
    .all();

describe("parsePointer", () => {
  const id = "a".repeat(64);
  const author = "b".repeat(64);

  it("note と nevent を読む。先頭の nostr: はあってもなくてもよい", () => {
    expect(parsePointer(noteEncode(id))).toEqual({ id, relays: [], skippedRelays: [] });
    expect(parsePointer(`nostr:${noteEncode(id)}`).id).toBe(id);
    expect(
      parsePointer(` nostr:${neventEncode({ id, author, kind: 1, relays: ["wss://r.example"] })} `),
    ).toEqual({ id, author, kind: 1, relays: ["wss://r.example"], skippedRelays: [] });
  });

  it("nevent の relay は wss:// のものを 3 つまで使い、ほかは使わなかったものとして返す", () => {
    const pointer = parsePointer(
      neventEncode({
        id,
        relays: [
          "ws://127.0.0.1:7000",
          "wss://1.example",
          "https://x.example",
          "wss://2.example",
          "wss://3.example",
          "wss://4.example",
        ],
      }),
    );
    expect(pointer.relays).toEqual(["wss://1.example", "wss://2.example", "wss://3.example"]);
    expect(pointer.skippedRelays).toEqual([
      "ws://127.0.0.1:7000",
      "https://x.example",
      "wss://4.example",
    ]);
  });

  it("note と nevent のほかは断る。nsec は値を出さずに断る", () => {
    const key = newKey();
    expect(() => parsePointer(npubEncode(getPublicKey(key)))).toThrow(/渡されたのは npub/);
    const nsec = nsecEncode(key);
    expect(() => parsePointer(nsec)).toThrow(RequestError);
    try {
      parsePointer(`nostr:${nsec}`);
    } catch (error) {
      expect((error as Error).message).toMatch(/秘密鍵/);
      expect((error as Error).message).not.toContain(nsec);
    }
    expect(() => parsePointer(id)).toThrow(/16 進/);
    expect(() => parsePointer("note1あいう")).toThrow(/読めない/);
    expect(() => parsePointer(`note1${"q".repeat(5000)}`)).toThrow(/長すぎる/);
  });
});

describe("relaysToAsk", () => {
  it("設定のリレーに手がかりを足し、大文字小文字と末尾の / の違いは 1 つにまとめる", () => {
    expect(
      relaysToAsk(["wss://a.example/", "wss://b.example"], ["WSS://A.example", "wss://c.example"]),
    ).toEqual(["wss://a.example/", "wss://b.example", "wss://c.example"]);
  });
});

describe("記録", () => {
  const id = "c".repeat(64);

  it("同じ投稿への依頼は、あとのものが勝つ", () => {
    recordAdd(db, { id, topic: "nostrasia", now: 1 });
    recordAdd(db, { id, topic: "other", now: 2 });
    expect(recordRemove(db, { id, deletionFound: false, now: 3 }).replaced).toEqual([
      { action: "add", topic: "nostrasia" },
      { action: "add", topic: "other" },
    ]);
    expect(requests()).toEqual([
      { event_id: id, action: "remove", topic_id: "", deletion_found: 0 },
    ]);
    expect(recordAdd(db, { id, topic: "nostrasia", now: 4 }).replaced).toEqual([
      { action: "remove", topic: "" },
    ]);
    expect(requests()).toEqual([
      { event_id: id, action: "add", topic_id: "nostrasia", deletion_found: 0 },
    ]);
  });

  it("remove を重ねても、削除依頼が見つかった印は消えない。メモは新しいものがあれば書き換える", () => {
    recordRemove(db, { id, deletionFound: true, note: "最初", now: 1 });
    recordRemove(db, { id, deletionFound: false, now: 2 });
    expect(listRequests(db)).toEqual([
      expect.objectContaining({ deletion_found: 1, note: "最初", requested_at: 1, pubkey: null }),
    ]);
    recordRemove(db, { id, deletionFound: false, note: "二度目", now: 3 });
    expect(listRequests(db)[0]?.note).toBe("二度目");
  });
});

describe("requestRemove", () => {
  it("作者の削除依頼をリレーで見つけたら、保存して反映し、載せない投稿として記録する", async () => {
    const alice = newKey();
    const post = signEvent(alice, { created_at: AT, content: "消したい投稿" });
    saveLocal(post);
    relayA.events = [];
    relayB.events = [deletionOf(alice, post.id)];

    const report = await requestRemove({
      db,
      pointer: parsePointer(noteEncode(post.id)),
      relays: [relayA.url, relayB.url],
      now: NOW,
      ...timeouts,
    });

    expect(report).toMatchObject({
      local: "present",
      authorFrom: "local",
      deletionFound: true,
      erased: true,
    });
    // 手元にあるので、投稿は取りに行かない。削除依頼は作者で絞って探す。
    for (const relay of [relayA, relayB]) {
      expect(relay.filters).toEqual([
        { kinds: [5], "#e": [post.id], authors: [post.pubkey], limit: 10 },
      ]);
    }
    expect(db.prepare("SELECT content, deleted_at FROM events WHERE id = ?").get(post.id)).toEqual({
      content: "",
      deleted_at: NOW,
    });
    expect(requests()).toEqual([
      { event_id: post.id, action: "remove", topic_id: "", deletion_found: 1 },
    ]);
  });

  it("手元にない投稿はリレーで作者を確かめる。投稿そのものは保存しない。削除依頼が見つかれば残りのリレーには行かない", async () => {
    const alice = newKey();
    const post = signEvent(alice, { created_at: AT, content: "手元にない投稿" });
    relayA.events = [post, deletionOf(alice, post.id)];
    relayB.events = [post];

    const report = await requestRemove({
      db,
      pointer: parsePointer(neventEncode({ id: post.id })),
      relays: [relayA.url, relayB.url],
      now: NOW,
      ...timeouts,
    });

    expect(report).toMatchObject({ local: "absent", authorFrom: "relay", deletionFound: true });
    expect(relayA.filters).toEqual([
      { ids: [post.id], limit: 1 },
      { kinds: [5], "#e": [post.id], authors: [post.pubkey], limit: 10 },
    ]);
    expect(relayB.filters).toEqual([]);
    expect(db.prepare("SELECT kind FROM events").pluck().all()).toEqual([5]);
  });

  it("他人の削除依頼は数えない。見つからなくても載せない投稿として記録する", async () => {
    const [alice, mallory] = [newKey(), newKey()];
    const post = signEvent(alice, { created_at: AT, content: "のこす" });
    saveLocal(post);
    relayA.events = [deletionOf(mallory, post.id)];

    const report = await requestRemove({
      db,
      pointer: parsePointer(noteEncode(post.id)),
      relays: [relayA.url],
      now: NOW,
      ...timeouts,
    });

    expect(report).toMatchObject({ deletionFound: false, erased: false });
    expect(
      db.prepare("SELECT deleted_at FROM events WHERE id = ?").pluck().get(post.id),
    ).toBeNull();
    expect(requests()).toEqual([
      { event_id: post.id, action: "remove", topic_id: "", deletion_found: 0 },
    ]);
  });

  it("投稿がどこにもなければ、nevent の author で削除依頼を探す(確かめていないことを返す)", async () => {
    const alice = newKey();
    const gone = signEvent(alice, { created_at: AT, content: "リレーが配らなくなった投稿" });
    relayA.events = [deletionOf(alice, gone.id)];

    const withAuthor = await requestRemove({
      db,
      pointer: parsePointer(neventEncode({ id: gone.id, author: gone.pubkey, relays: [] })),
      relays: [relayA.url],
      now: NOW,
      ...timeouts,
    });
    expect(withAuthor).toMatchObject({ local: "absent", authorFrom: "hint", deletionFound: true });

    const unknown = signEvent(alice, { created_at: AT, content: "作者の分からない投稿" });
    const withoutAuthor = await requestRemove({
      db,
      pointer: parsePointer(noteEncode(unknown.id)),
      relays: [relayA.url],
      now: NOW,
      ...timeouts,
    });
    expect(withoutAuthor).toMatchObject({ authorFrom: null, deletionFound: false });
    expect(
      listRequests(db)
        .map((row) => row.event_id)
        .sort(),
    ).toEqual([gone.id, unknown.id].sort());
  });

  it("nevent の relay も読みに行き、つながらないリレーは失敗として返す", async () => {
    const alice = newKey();
    const post = signEvent(alice, { created_at: AT });
    relayB.events = [post];
    const closed = relayA.url;
    await relayA.stop();

    const report = await requestRemove({
      db,
      pointer: parsePointer(neventEncode({ id: post.id, relays: [] })),
      relays: [closed],
      now: NOW,
      ...timeouts,
    });
    expect(report.lookup.errors).toHaveLength(1);
    expect(report.authorFrom).toBeNull();

    // 手がかりの relay は wss:// のものだけを使うので、偽のリレー(ws://)は直接渡して確かめる。
    const hinted = await requestRemove({
      db,
      pointer: { id: post.id, relays: [relayB.url], skippedRelays: [] },
      relays: [],
      now: NOW,
      ...timeouts,
    });
    expect(hinted.authorFrom).toBe("relay");
    relayA = await FakeRelay.start();
  });
});

describe("requestAdd", () => {
  it("手元にない投稿はリレーから取って保存し、話題に足す投稿として記録する", async () => {
    const alice = newKey();
    const post = signEvent(alice, { created_at: AT, content: "足してほしい投稿" });
    relayB.events = [post];
    // 取得状況を持っているリレーなら、見えたリレーとして記録する(取得状況のないリレーは増やさない)。
    db.prepare("INSERT INTO relay_state (relay_url, updated_at) VALUES (?, 0)").run(relayB.url);

    const report = await requestAdd({
      db,
      pointer: parsePointer(neventEncode({ id: post.id, author: post.pubkey, kind: 1 })),
      relays: [relayA.url, relayB.url],
      topic: "nostrasia",
      note: "DM で依頼",
      now: NOW,
      ...timeouts,
    });

    expect(report).toMatchObject({
      fetched: true,
      ignored: false,
      event: { id: post.id, content: "足してほしい投稿" },
    });
    expect(db.prepare("SELECT content FROM events WHERE id = ?").pluck().get(post.id)).toBe(
      "足してほしい投稿",
    );
    expect(
      db.prepare("SELECT relay_url FROM event_relays WHERE event_id = ?").pluck().all(post.id),
    ).toEqual([relayB.url]);
    expect(db.prepare("SELECT relay_url FROM relay_state").pluck().all()).toEqual([relayB.url]);
    expect(requests()).toEqual([
      { event_id: post.id, action: "add", topic_id: "nostrasia", deletion_found: 0 },
    ]);
    // 削除依頼がないことを、どのリレーでも確かめる。
    expect(relayA.filters.map((filter) => Object.keys(filter).sort())).toEqual([
      ["ids", "limit"],
      ["#e", "authors", "kinds", "limit"],
    ]);
    expect(relayB.filters).toHaveLength(2);
  });

  it("手元にある投稿は取りに行かない。作者が除外リストにいれば、そのことを返す", async () => {
    const alice = newKey();
    const post = signEvent(alice, { created_at: AT, content: "手元にある" });
    saveLocal(post);
    db.prepare("INSERT INTO ignore (pubkey, reason, created_at) VALUES (?, 'bot', 0)").run(
      post.pubkey,
    );

    const report = await requestAdd({
      db,
      pointer: parsePointer(noteEncode(post.id)),
      relays: [relayA.url],
      topic: "nostrasia",
      now: NOW,
      ...timeouts,
    });
    expect(report).toMatchObject({ fetched: false, ignored: true });
    expect(relayA.filters).toEqual([
      { kinds: [5], "#e": [post.id], authors: [post.pubkey], limit: 10 },
    ]);
  });

  it("見つからないもの、kind 1 でないもの、消してあるもの、作者の削除依頼があるものは足さない", async () => {
    const alice = newKey();
    const missing = signEvent(alice, { created_at: AT });
    const repost = signEvent(alice, { created_at: AT, kind: 6 });
    const erased = signEvent(alice, { created_at: AT, content: "消した" });
    const deleted = signEvent(alice, { created_at: AT, content: "作者が消した" });
    saveLocal(erased);
    db.prepare("UPDATE events SET deleted_at = 1 WHERE id = ?").run(erased.id);
    relayA.events = [repost, deleted, deletionOf(alice, deleted.id)];

    const add = (event: NostrEvent) =>
      requestAdd({
        db,
        pointer: parsePointer(noteEncode(event.id)),
        relays: [relayA.url],
        topic: "nostrasia",
        now: NOW,
        ...timeouts,
      });
    await expect(add(missing)).rejects.toThrow(/見つからなかった/);
    await expect(add(repost)).rejects.toThrow(/kind 6/);
    await expect(add(erased)).rejects.toThrow(/消してある/);
    await expect(add(deleted)).rejects.toThrow(/削除依頼/);

    expect(requests()).toEqual([]);
    // 作者の削除依頼は保存した。投稿そのものは保存しない。
    expect(db.prepare("SELECT kind FROM events ORDER BY kind").pluck().all()).toEqual([1, 5]);
  });
});
