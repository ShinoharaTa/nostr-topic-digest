import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectProfiles } from "../collect/profiles.js";
import { type Db, openDatabase } from "../db/database.js";
import { FakeRelay, newKey, signEvent } from "./helpers/fake-relay.js";

const NOW = 1_800_000_000;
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

const profile = (key: Uint8Array, at: number, fields: Record<string, unknown> | string) =>
  signEvent(key, {
    kind: 0,
    created_at: at,
    content: typeof fields === "string" ? fields : JSON.stringify(fields),
  });

const run = (pubkeys: string[], relays = [relayA.url]) =>
  collectProfiles({ db, relays, pubkeys, now: NOW, connectTimeoutMs: 500, requestTimeoutMs: 300 });

const rows = () =>
  db
    .prepare(
      "SELECT pubkey, name, picture, event_created_at, fetched_at FROM profiles ORDER BY name",
    )
    .all();

describe("collectProfiles", () => {
  it("頼んだ人の kind 0 だけを取り、名前と画像を保存する", async () => {
    const [alice, bob, other] = [newKey(), newKey(), newKey()];
    const a = profile(alice, 100, {
      name: "alice",
      display_name: "ありす",
      picture: "https://img.example/a.png",
    });
    const b = profile(bob, 200, { name: "bob", picture: "javascript:alert(1)" });
    relayA.events = [a, b, profile(other, 300, { name: "頼んでいない人" })];

    const report = await run([a.pubkey, b.pubkey]);

    expect(report).toEqual({ requested: 2, found: 2, saved: 2, requests: 1, errors: [] });
    expect(relayA.filters).toEqual([{ kinds: [0], authors: [a.pubkey, b.pubkey], limit: 2 }]);
    expect(rows()).toEqual([
      { pubkey: b.pubkey, name: "bob", picture: null, event_created_at: 200, fetched_at: NOW },
      {
        pubkey: a.pubkey,
        name: "ありす",
        picture: "https://img.example/a.png",
        event_created_at: 100,
        fetched_at: NOW,
      },
    ]);
  });

  it("ボットの自己申告(NIP-24 の bot: true)に印を付ける", async () => {
    const [bot, human, text] = [newKey(), newKey(), newKey()];
    const a = profile(bot, 100, { name: "おもち", bot: true });
    const b = profile(human, 100, { name: "ひと", bot: false });
    const c = profile(text, 100, { name: "文字列", bot: "true" });
    relayA.events = [a, b, c];
    await run([a.pubkey, b.pubkey, c.pubkey]);
    expect(db.prepare("SELECT name, bot FROM profiles ORDER BY name").all()).toEqual([
      { name: "おもち", bot: 1 },
      { name: "ひと", bot: 0 },
      { name: "文字列", bot: 0 },
    ]);
  });

  it("同じプロフィールを取り直すと、あとから足した項目を埋める", async () => {
    const key = newKey();
    const event = profile(key, 100, { name: "おもち", bot: true });
    db.prepare(
      "INSERT INTO profiles (pubkey, name, picture, event_created_at, fetched_at) VALUES (?, 'おもち', NULL, 100, 1)",
    ).run(event.pubkey);
    relayA.events = [event];
    expect(await run([event.pubkey])).toMatchObject({ saved: 1 });
    expect(db.prepare("SELECT bot, fetched_at FROM profiles").get()).toEqual({
      bot: 1,
      fetched_at: NOW,
    });
  });

  it("同じ人のものが複数届いたら、新しいほうを使う", async () => {
    const key = newKey();
    const newer = profile(key, 200, { name: "新しい名前" });
    relayA.events = [newer];
    relayA.extras = [profile(key, 100, { name: "古い名前" })];

    await run([newer.pubkey]);
    expect(rows()).toMatchObject([{ name: "新しい名前", event_created_at: 200 }]);
  });

  it("すでに持っているものより古いプロフィールでは書き換えない", async () => {
    const key = newKey();
    const old = profile(key, 100, { name: "古い名前" });
    db.prepare(
      "INSERT INTO profiles (pubkey, name, picture, event_created_at, fetched_at) VALUES (?, '手元の名前', NULL, 500, 1)",
    ).run(old.pubkey);
    relayA.events = [old];

    const report = await run([old.pubkey]);
    expect(report).toMatchObject({ found: 1, saved: 0 });
    expect(rows()).toMatchObject([{ name: "手元の名前", event_created_at: 500, fetched_at: 1 }]);
  });

  it("見つからなかった人だけを、次のリレーに頼む", async () => {
    const [alice, bob, carol] = [newKey(), newKey(), newKey()];
    const a = profile(alice, 100, { name: "alice" });
    const b = profile(bob, 100, { name: "bob" });
    const c = profile(carol, 100, { name: "carol" });
    relayA.events = [a];
    relayB.events = [a, b];

    const report = await run([a.pubkey, b.pubkey, c.pubkey], [relayA.url, relayB.url]);

    expect(report).toMatchObject({ requested: 3, found: 2, saved: 2, requests: 2 });
    expect(relayB.filters[0]?.authors).toEqual([b.pubkey, c.pubkey]);
  });

  it("全員ぶん取れたら、残りのリレーには頼まない", async () => {
    const a = profile(newKey(), 100, { name: "alice" });
    relayA.events = [a];
    await run([a.pubkey], [relayA.url, relayB.url]);
    expect(relayB.messages).toEqual([]);
  });

  it("形の壊れたもの、別の人のもの、kind 0 でないものは使わない", async () => {
    const key = newKey();
    const good = profile(key, 100, { name: "本物" });
    relayA.events = [good];
    relayA.extras = [
      profile(key, 900, "JSON ではない"),
      profile(key, 901, "[1, 2]"),
      profile(key, 901, '"文字列"'),
      signEvent(key, { kind: 1, created_at: 902, content: JSON.stringify({ name: "kind 1" }) }),
      profile(newKey(), 903, { name: "別の人" }),
      {
        ...profile(key, 904, { name: "署名が合わない" }),
        content: JSON.stringify({ name: "書き換え" }),
      },
    ];

    const report = await run([good.pubkey]);
    expect(report).toMatchObject({ found: 1, saved: 1 });
    expect(rows()).toMatchObject([{ name: "本物", event_created_at: 100 }]);
  });

  it("名前がない、空白だけのプロフィールは、名前なしで保存する", async () => {
    const key = newKey();
    const event = profile(key, 100, { name: "   ", about: "自己紹介だけ" });
    relayA.events = [event];
    await run([event.pubkey]);
    expect(rows()).toMatchObject([{ pubkey: event.pubkey, name: null }]);
  });

  it("つながらないリレーがあっても、ほかのリレーから取る", async () => {
    const dead = await FakeRelay.start();
    await dead.stop();
    const a = profile(newKey(), 100, { name: "alice" });
    relayA.events = [a];

    const report = await run([a.pubkey], [dead.url, relayA.url]);
    expect(report).toMatchObject({ found: 1, saved: 1 });
    expect(report.errors).toEqual([expect.stringMatching(/接続できなかった/)]);
  });

  it("頼む人がいなければ、リレーにつながない", async () => {
    expect(await run([])).toEqual({ requested: 0, found: 0, saved: 0, requests: 0, errors: [] });
    expect(relayA.messages).toEqual([]);
  });
});
