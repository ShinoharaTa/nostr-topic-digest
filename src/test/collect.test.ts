import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COLLECT_KINDS, type CollectOptions, collectOnce } from "../collect/collect.js";
import { readCoverage } from "../collect/coverage.js";
import { type Db, openDatabase } from "../db/database.js";
import { FakeRelay, newKey, signEvent } from "./helpers/fake-relay.js";

const LEN = 1800;
const B = 1_800_000_000; // 区間の境界に乗る時刻
const NOW = B + 2 * LEN + 300; // 3 つめの区間に 5 分入ったところ
const WINDOW = 1800;
const SINCE = NOW - WINDOW;

let db: Db;
let relayA: FakeRelay;
let relayB: FakeRelay;
const key = newKey();

beforeEach(async () => {
  db = openDatabase(":memory:");
  relayA = await FakeRelay.start();
  relayB = await FakeRelay.start();
});

afterEach(async () => {
  // どのテストでも、リレーへ送ったのは REQ と CLOSE だけ(EVENT を送っていない)。
  for (const relay of [relayA, relayB]) {
    const types = new Set(relay.messages.map((m) => m[0]));
    expect([...types].filter((t) => t !== "REQ" && t !== "CLOSE")).toEqual([]);
  }
  await relayA.stop();
  await relayB.stop();
  db.close();
});

function options(overrides: Partial<CollectOptions> = {}): CollectOptions {
  return {
    db,
    relays: [relayA.url],
    bucketSeconds: LEN,
    now: NOW,
    firstWindowSeconds: WINDOW,
    limit: 100,
    maxPages: 10,
    connectTimeoutMs: 500,
    requestTimeoutMs: 200,
    ...overrides,
  };
}

const post = (secondsAfterSince: number, content = "") =>
  signEvent(key, { created_at: SINCE + secondsAfterSince, content });

const count = (table: string) =>
  db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;

const state = (url: string) =>
  db
    .prepare("SELECT status, last_received_at, last_error FROM relay_state WHERE relay_url = ?")
    .get(url) as { status: string; last_received_at: number | null; last_error: string | null };

describe("collectOnce: 初回", () => {
  it("直近の時間幅だけを取り、同じ投稿は 1 件にまとめて、見えたリレーを両方記録する", async () => {
    const shared = post(100, "両方にある");
    const onlyA = post(200, "A だけ");
    const tooOld = signEvent(key, { created_at: SINCE - 1, content: "時間幅の外" });
    relayA.events = [shared, onlyA, tooOld];
    relayB.events = [shared];

    const reports = await collectOnce(options({ relays: [relayA.url, relayB.url] }));

    expect(reports.map((r) => [r.outcome, r.received])).toEqual([
      ["complete", 2],
      ["complete", 1],
    ]);
    expect(reports.reduce((sum, r) => sum + r.added, 0)).toBe(2);
    expect(count("events")).toBe(2);
    expect(count("event_relays")).toBe(3);
    expect(
      db.prepare("SELECT relay_url FROM event_relays WHERE event_id = ?").pluck().all(shared.id),
    ).toEqual(expect.arrayContaining([relayA.url, relayB.url]));
    expect(relayA.filters[0]).toMatchObject({ kinds: COLLECT_KINDS, since: SINCE, until: NOW });
  });

  it("保存した行に、イベントの中身と届いた時刻が入る", async () => {
    const event = signEvent(key, {
      created_at: SINCE + 10,
      content: "本文",
      tags: [["t", "nostr"]],
    });
    relayA.events = [event];
    await collectOnce(options());

    expect(db.prepare("SELECT * FROM events").get()).toEqual({
      id: event.id,
      pubkey: event.pubkey,
      created_at: SINCE + 10,
      kind: 1,
      content: "本文",
      tags: '[["t","nostr"]]',
      received_at: NOW,
      deleted_at: null,
    });
  });

  it("保存するときに、返信やハッシュタグのつながりも抜き出す", async () => {
    const root = post(10, "根");
    const reply = signEvent(key, {
      created_at: SINCE + 20,
      content: "返信 https://example.com/",
      tags: [
        ["e", root.id, "", "root"],
        ["t", "Nostr"],
      ],
    });
    relayA.events = [root, reply];
    await collectOnce(options());

    expect(
      db.prepare("SELECT type, target FROM links WHERE event_id = ? ORDER BY type").all(reply.id),
    ).toEqual([
      { type: "hashtag", target: "nostr" },
      { type: "reply", target: root.id },
      { type: "root", target: root.id },
      { type: "url", target: "https://example.com/" },
    ]);
    expect(count("links")).toBe(4);
  });

  it("取れた範囲を区間ごとに記録し、リレーの位置を進める", async () => {
    relayA.events = [post(100)];
    const [report] = await collectOnce(options());

    expect(report?.requested).toEqual({ from: SINCE, until: NOW });
    expect(report?.fetched).toEqual({ from: SINCE, until: NOW });
    expect(state(relayA.url)).toEqual({ status: "ok", last_received_at: NOW, last_error: null });
    // SINCE は 2 つめの区間の 5 分め。2 つめは先頭が欠け、3 つめは進行中。
    expect(readCoverage(db, B + LEN, relayA.url)).toEqual({
      status: "partial",
      covered: { from: SINCE, until: B + 2 * LEN },
    });
    expect(readCoverage(db, B + 2 * LEN, relayA.url)).toEqual({
      status: "partial",
      covered: { from: B + 2 * LEN, until: NOW },
    });
    expect(count("coverage")).toBe(2);
  });
});

describe("collectOnce: 2 回目以降(差分)", () => {
  it("前回の位置から 10 分巻き戻した since で取り、新しい投稿だけが増える", async () => {
    relayA.events = [post(100, "1 回目")];
    await collectOnce(options());

    const later = NOW + 900;
    relayA.events.push(signEvent(key, { created_at: NOW + 60, content: "2 回目" }));
    const [report] = await collectOnce(options({ now: later }));

    expect(relayA.filters.at(-2)).toMatchObject({ since: NOW - 600, until: later });
    expect(report).toMatchObject({ outcome: "complete", received: 1, added: 1 });
    expect(count("events")).toBe(2);
    expect(state(relayA.url).last_received_at).toBe(later);
    // 2 つめの区間は先頭の欠けが残ったまま。3 つめは続きがつながって伸びる。
    expect(readCoverage(db, B + 2 * LEN, relayA.url)).toEqual({
      status: "partial",
      covered: { from: B + 2 * LEN, until: later },
    });
  });

  it("区間の終わりを越えて取れたら、その区間は complete になる", async () => {
    await collectOnce(options());
    await collectOnce(options({ now: B + 3 * LEN + 60 }));
    expect(readCoverage(db, B + 2 * LEN, relayA.url)?.status).toBe("complete");
  });
});

describe("collectOnce: 上限に当たったとき", () => {
  it("リレーの上限で切れても、古い側へ REQ を重ねて全部取る", async () => {
    relayA.maxLimit = 3;
    relayA.events = Array.from({ length: 8 }, (_, i) => post(100 + i * 10, `投稿 ${i}`));

    const [report] = await collectOnce(options());

    expect(report).toMatchObject({ outcome: "complete", received: 8, added: 8, requests: 5 });
    expect(count("events")).toBe(8);
    // 2 回目以降の REQ は、前のページのいちばん古い時刻を until にしている。
    expect(relayA.filters.map((f) => f.until)).toEqual([
      NOW,
      SINCE + 150,
      SINCE + 130,
      SINCE + 110,
      SINCE + 100,
    ]);
  });

  it("REQ の回数の上限で打ち切ったら、取れた新しい側だけを記録して位置は進める", async () => {
    relayA.maxLimit = 3;
    relayA.events = Array.from({ length: 8 }, (_, i) => post(100 + i * 10));

    const [report] = await collectOnce(options({ maxPages: 2 }));

    expect(report).toMatchObject({ outcome: "truncated", received: 5, requests: 2 });
    expect(report?.error).toBeUndefined();
    // 2 ページ目のいちばん古い投稿は SINCE + 130。その秒は取り切れたと言えないので、次の秒から。
    expect(report?.fetched).toEqual({ from: SINCE + 131, until: NOW });
    expect(state(relayA.url)).toMatchObject({ status: "ok", last_received_at: NOW });
    expect(readCoverage(db, B + LEN, relayA.url)).toEqual({
      status: "partial",
      covered: { from: SINCE + 131, until: B + 2 * LEN },
    });
  });

  it("同じ 1 秒に上限を超える投稿があると、その秒の残りは取れないが、古い側へは進む", async () => {
    relayA.maxLimit = 3;
    const sameSecond = Array.from({ length: 5 }, (_, i) => post(500, `同じ秒 ${i}`));
    relayA.events = [...sameSecond, post(100, "古い 1"), post(200, "古い 2")];

    const [report] = await collectOnce(options());

    expect(report).toMatchObject({ outcome: "complete", received: 5 });
    const contents = db.prepare("SELECT content FROM events").pluck().all() as string[];
    expect(contents.filter((c) => c.startsWith("同じ秒"))).toHaveLength(3);
    expect(contents).toEqual(expect.arrayContaining(["古い 1", "古い 2"]));
  });
});

describe("collectOnce: 失敗したとき", () => {
  it("つながらないリレーは failed。位置は進めず、区間は missing。他のリレーには響かない", async () => {
    relayB.events = [post(100)];
    const deadUrl = relayA.url;
    await relayA.stop();

    const reports = await collectOnce(options({ relays: [deadUrl, relayB.url] }));

    expect(reports[0]).toMatchObject({ outcome: "failed", fetched: null, requests: 0 });
    expect(reports[0]?.error).toMatch(/接続できなかった/);
    expect(reports[1]).toMatchObject({ outcome: "complete", added: 1 });
    expect(state(deadUrl)).toMatchObject({ status: "error", last_received_at: null });
    expect(state(deadUrl).last_error).toMatch(/接続できなかった/);
    expect(readCoverage(db, B + LEN, deadUrl)).toEqual({ status: "missing", covered: null });
    expect(readCoverage(db, B + LEN, relayB.url)?.status).toBe("partial");
  });

  it("リレーに断られたら failed。次の回に同じ時間幅から取り直して埋まる", async () => {
    relayA.events = [post(100)];
    relayA.closedMessage = "rate-limited: slow down";

    const [first] = await collectOnce(options());
    expect(first).toMatchObject({ outcome: "failed", fetched: null, received: 0 });
    expect(first?.error).toBe("closed: rate-limited: slow down");
    expect(readCoverage(db, B + LEN, relayA.url)?.status).toBe("missing");

    relayA.closedMessage = null;
    const [second] = await collectOnce(options());
    expect(second).toMatchObject({ outcome: "complete", added: 1 });
    expect(state(relayA.url)).toEqual({ status: "ok", last_received_at: NOW, last_error: null });
    expect(readCoverage(db, B + LEN, relayA.url)?.status).toBe("partial");
  });

  it("EOSE が来なければ failed。届いていた投稿は保存するが、取れた範囲には数えない", async () => {
    relayA.events = [post(100)];
    relayA.silentFromRequest = 1;

    const [report] = await collectOnce(options());

    expect(report).toMatchObject({ outcome: "failed", fetched: null, received: 1, added: 1 });
    expect(report?.error).toMatch(/^timeout/);
    expect(count("events")).toBe(1);
    expect(state(relayA.url)).toMatchObject({ status: "error", last_received_at: null });
  });

  it("2 回目の REQ で失敗したら、取れた新しい側だけを記録し、位置は進めない", async () => {
    relayA.maxLimit = 3;
    relayA.events = Array.from({ length: 8 }, (_, i) => post(100 + i * 10));
    relayA.silentFromRequest = 2;

    const [first] = await collectOnce(options());
    expect(first).toMatchObject({ outcome: "failed", requests: 2 });
    expect(first?.fetched).toEqual({ from: SINCE + 151, until: NOW });
    expect(state(relayA.url)).toMatchObject({ status: "error", last_received_at: null });

    relayA.silentFromRequest = 0;
    const [second] = await collectOnce(options());
    expect(second).toMatchObject({ outcome: "complete", received: 8 });
    expect(second?.fetched).toEqual({ from: SINCE, until: NOW });
    expect(count("events")).toBe(8);
  });
});

describe("collectOnce: リレーが送ってきたものを確かめる", () => {
  const garbage = () => [
    { ...JSON.parse(JSON.stringify(post(110))), content: "書き換えた" },
    "イベントではない",
    signEvent(key, { created_at: SINCE + 120, kind: 7, content: "+" }),
    signEvent(key, { created_at: SINCE - 5000, content: "範囲の外" }),
  ];

  it("署名の合わないもの、頼んでいない kind、範囲の外のものは保存せず、種類ごとに数える", async () => {
    relayA.extras = garbage();

    const [report] = await collectOnce(options());

    expect(report).toMatchObject({
      outcome: "complete",
      requests: 1,
      received: 0,
      added: 0,
      invalid: 2,
      outOfFilter: 2,
    });
    expect(count("events")).toBe(0);
  });

  it("正しい投稿に混ざって届いても、正しいものだけを保存する", async () => {
    const good = post(100, "正しい");
    relayA.events = [good];
    relayA.extras = garbage();

    const [report] = await collectOnce(options());

    expect(report).toMatchObject({ outcome: "complete", received: 1, added: 1 });
    expect(db.prepare("SELECT id FROM events").pluck().all()).toEqual([good.id]);
  });

  it("消した投稿は、もう一度届いても元に戻らない", async () => {
    const event = post(1500, "消す前の本文");
    relayA.events = [event];
    await collectOnce(options());
    db.prepare("UPDATE events SET content = '', deleted_at = ? WHERE id = ?").run(NOW, event.id);

    const [report] = await collectOnce(options({ now: NOW + 60 }));

    expect(report).toMatchObject({ received: 1, added: 0 });
    expect(db.prepare("SELECT content, deleted_at FROM events").get()).toEqual({
      content: "",
      deleted_at: NOW,
    });
  });
});

describe("collectOnce: 範囲の指定", () => {
  // 1 つめの区間の途中から、2 つめの区間の終わりまで。
  const RANGE = { from: B + 600, until: B + 2 * LEN };
  const at = (ts: number, content = "") => signEvent(key, { created_at: ts, content });

  it("指定した範囲(from 以上 until 未満)だけを取る", async () => {
    const first = at(RANGE.from, "始まりちょうど");
    const last = at(RANGE.until - 1, "終わりの 1 秒前");
    relayA.events = [
      at(RANGE.from - 1, "始まりの前"),
      first,
      last,
      at(RANGE.until, "終わりちょうど"),
      at(NOW - 10, "範囲より新しい"),
    ];

    const [report] = await collectOnce(options({ range: RANGE }));

    expect(relayA.filters[0]).toMatchObject({ since: RANGE.from, until: RANGE.until - 1 });
    expect(report).toMatchObject({
      outcome: "complete",
      requested: RANGE,
      fetched: RANGE,
      received: 2,
      added: 2,
    });
    expect(db.prepare("SELECT id FROM events ORDER BY created_at").pluck().all()).toEqual([
      first.id,
      last.id,
    ]);
  });

  it("取れた範囲を区間ごとに記録する", async () => {
    relayA.events = [at(RANGE.from + 10)];
    await collectOnce(options({ range: RANGE }));

    expect(readCoverage(db, B, relayA.url)).toEqual({
      status: "partial",
      covered: { from: RANGE.from, until: B + LEN },
    });
    expect(readCoverage(db, B + LEN, relayA.url)).toEqual({
      status: "complete",
      covered: { from: B + LEN, until: B + 2 * LEN },
    });
    expect(count("coverage")).toBe(2);
  });

  it("差分取得の位置を動かさない", async () => {
    await collectOnce(options({ range: RANGE }));
    expect(state(relayA.url)).toEqual({ status: "ok", last_received_at: null, last_error: null });

    await collectOnce(options());
    expect(state(relayA.url).last_received_at).toBe(NOW);

    await collectOnce(options({ range: RANGE, now: NOW + 60 }));
    expect(state(relayA.url).last_received_at).toBe(NOW);
  });

  it("リレーの上限より多くても、古い側へ REQ を重ねて範囲の始まりまで取る", async () => {
    relayA.maxLimit = 3;
    relayA.events = Array.from({ length: 10 }, (_, i) => at(RANGE.from + i * 60));

    const [report] = await collectOnce(options({ range: RANGE }));

    expect(report).toMatchObject({ outcome: "complete", fetched: RANGE, received: 10, added: 10 });
    expect(count("events")).toBe(10);
  });

  it("REQ の回数の上限で打ち切ったら、取れた新しい側だけを記録する", async () => {
    relayA.maxLimit = 2;
    relayA.events = Array.from({ length: 10 }, (_, i) => at(RANGE.from + i * 60));

    const [report] = await collectOnce(options({ range: RANGE, maxPages: 2 }));

    // 1 回目で 540 秒めと 480 秒め、2 回目で 480 秒め(重ね)と 420 秒めが届く。
    expect(report).toMatchObject({
      outcome: "truncated",
      requests: 2,
      received: 3,
      fetched: { from: RANGE.from + 421, until: RANGE.until },
    });
  });
});

describe("collectOnce: REQ のあいだの待ち", () => {
  it("pauseMs を指定すると、REQ と REQ のあいだを空ける", async () => {
    relayA.maxLimit = 1;
    relayA.events = [post(100), post(200), post(300)];

    const started = Date.now();
    const [report] = await collectOnce(options({ pauseMs: 40 }));
    const elapsed = Date.now() - started;

    expect(report?.outcome).toBe("complete");
    expect(report?.requests).toBeGreaterThanOrEqual(3);
    expect(elapsed).toBeGreaterThanOrEqual(40 * ((report?.requests ?? 0) - 1));
  });
});
