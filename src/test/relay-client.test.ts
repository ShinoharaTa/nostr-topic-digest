import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RelayConnection } from "../collect/relay-client.js";
import { parseEvent } from "../nostr/event.js";
import { FakeRelay, newKey, signEvent } from "./helpers/fake-relay.js";

const T = 1_800_000_000;
const FILTER = { kinds: [1], since: T, until: T + 100, limit: 10 };

describe("parseEvent", () => {
  const event = signEvent(newKey(), { created_at: T, content: "こんにちは", tags: [["t", "a"]] });

  it("署名の正しいイベントを通す", () => {
    expect(parseEvent(JSON.parse(JSON.stringify(event)))).toMatchObject({ id: event.id });
  });

  it.each([
    ["本文を書き換えた", { ...event, content: "書き換え" }],
    ["署名が別物", { ...event, sig: "0".repeat(128) }],
    ["ID が別物", { ...event, id: "0".repeat(64) }],
    ["署名がない", { ...event, sig: undefined }],
    ["kind が範囲外", { ...event, kind: 70000 }],
    ["時刻が小数", { ...event, created_at: T + 0.5 }],
    ["タグが文字列の配列でない", { ...event, tags: [["t", 1]] }],
    ["オブジェクトでない", "event"],
    ["null", null],
  ])("%s ものは通さない", (_name, raw) => {
    expect(parseEvent(raw)).toBeNull();
  });
});

describe("RelayConnection", () => {
  let relay: FakeRelay;

  beforeEach(async () => {
    relay = await FakeRelay.start();
  });

  afterEach(async () => {
    await relay.stop();
  });

  it("REQ を投げ、EOSE までに届いたイベントを新しい順のまま返して CLOSE を送る", async () => {
    const key = newKey();
    relay.events = [
      signEvent(key, { created_at: T + 10, content: "古い" }),
      signEvent(key, { created_at: T + 20, content: "新しい" }),
      signEvent(key, { created_at: T + 500, content: "範囲の外" }),
      signEvent(key, { created_at: T + 30, kind: 7, content: "kind が違う" }),
    ];
    const connection = await RelayConnection.open(relay.url, 1000);
    const result = await connection.request(FILTER, 1000);
    connection.close();

    expect(result.outcome).toBe("eose");
    expect(result.events.map((e) => (e as { content: string }).content)).toEqual([
      "新しい",
      "古い",
    ]);
    await expect.poll(() => relay.messages.map((m) => m[0])).toEqual(["REQ", "CLOSE"]);
    expect(relay.filters).toEqual([FILTER]);
  });

  it("同じ接続で続けて REQ を投げられる(購読 ID は毎回変える)", async () => {
    const connection = await RelayConnection.open(relay.url, 1000);
    await connection.request(FILTER, 1000);
    await connection.request({ ...FILTER, until: T + 50 }, 1000);
    connection.close();

    await expect.poll(() => relay.messages.length).toBe(4);
    const subscriptions = relay.messages.filter((m) => m[0] === "REQ").map((m) => m[1]);
    expect(new Set(subscriptions).size).toBe(2);
  });

  it("EOSE が来なければ timeout。届いていた分は返す", async () => {
    relay.events = [signEvent(newKey(), { created_at: T + 10 })];
    relay.silentFromRequest = 1;
    const connection = await RelayConnection.open(relay.url, 1000);
    const result = await connection.request(FILTER, 100);
    connection.close();

    expect(result.outcome).toBe("timeout");
    expect(result.events).toHaveLength(1);
  });

  it("リレーが CLOSED を返したら closed と、その文言", async () => {
    relay.closedMessage = "rate-limited: slow down";
    const connection = await RelayConnection.open(relay.url, 1000);
    const result = await connection.request(FILTER, 1000);
    connection.close();

    expect(result).toEqual({ outcome: "closed", events: [], detail: "rate-limited: slow down" });
  });

  it("待っている間に接続が切れたら error", async () => {
    relay.silentFromRequest = 1;
    const connection = await RelayConnection.open(relay.url, 1000);
    const pending = connection.request(FILTER, 2000);
    await expect.poll(() => relay.filters.length).toBe(1);
    await relay.stop();

    expect((await pending).outcome).toBe("error");
    expect((await connection.request(FILTER, 100)).outcome).toBe("error");
  });

  it("つながらないリレーには open が失敗する", async () => {
    const url = relay.url;
    await relay.stop();
    await expect(RelayConnection.open(url, 500)).rejects.toThrow(/接続できなかった/);
  });
});
