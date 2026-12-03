import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordCoverage } from "../collect/coverage.js";
import type { TopicConfig } from "../config.js";
import { type Db, openDatabase } from "../db/database.js";
import { EXPORT_FORMAT, type ExportLine, type ExportPost, exportTopic } from "../export/export.js";
import { preprocessRange } from "../preprocess/preprocess.js";
import { ADDED_REASON, recordAdd, recordRemove } from "../requests/requests.js";

const LEN = 1800;
const B = 1_800_000_000; // 2027-01-15 17:00:00 JST
const HOUR = 3600;
const id = (n: number) => n.toString(16).padStart(64, "0");
const person = (n: number) => (0xa000 + n).toString(16).padStart(64, "0");
const ALICE = person(1);
const BOB = person(2);
const IGNORED = person(9);

const TOPIC: TopicConfig = {
  id: "nostrasia",
  name: "Nostrasia",
  description: "Nostr のイベント",
  include: ["nostrasia", "のすあじ"],
  exclude: [],
  lanes: [
    { id: "talk", name: "発表", description: "", default: false, include: ["LT"] },
    { id: "venue", name: "ひとこと", description: "", default: true, include: ["会場"] },
  ],
};

const schema = JSON.parse(
  readFileSync(new URL("../../schemas/export-v1.json", import.meta.url), "utf8"),
);
const validate = new Ajv({ allErrors: true }).compile(schema);

let db: Db;
let serial = 1;

beforeEach(() => {
  db = openDatabase(":memory:");
  serial = 1;
  db.prepare(
    `INSERT INTO topics (id, version, name, description, include, exclude, lanes, created_at)
     VALUES ('nostrasia', 1, 'Nostrasia', '', '[]', '[]', '[]', 0)`,
  ).run();
});

afterEach(() => {
  db.close();
});

function add(
  pubkey: string,
  seconds: number,
  content: string,
  options: { match?: { confidence: number; lane: string | null }; tags?: string[][] } = {},
): string {
  const eventId = id(serial++);
  db.prepare(
    `INSERT INTO events (id, pubkey, created_at, kind, content, tags, received_at)
     VALUES (?, ?, ?, 1, ?, ?, 0)`,
  ).run(eventId, pubkey, B + seconds, content, JSON.stringify(options.tags ?? []));
  if (options.match !== undefined) {
    db.prepare(
      `INSERT INTO topic_posts (topic_id, event_id, topic_version, confidence, reason, lane)
       VALUES ('nostrasia', ?, 1, ?, '理由', ?)`,
    ).run(eventId, options.match.confidence, options.match.lane);
  }
  return eventId;
}

function run(window = { from: B, until: B + HOUR }, aroundSeconds = HOUR): ExportLine[] {
  preprocessRange(db, { from: B - 10 * HOUR, until: B + 10 * HOUR });
  return [
    ...exportTopic({
      db,
      topic: TOPIC,
      topicVersion: 1,
      window,
      aroundSeconds,
      bucketSeconds: LEN,
      now: B + 10 * HOUR,
    }),
  ];
}

const posts = (lines: ExportLine[]) =>
  lines.filter((line): line is ExportPost => line.type === "post");

describe("exportTopic", () => {
  it("1 行目は header。期間と、前後に広げた範囲と、話題の定義を書く", () => {
    const [header] = run();
    expect(header).toMatchObject({
      type: "header",
      format: EXPORT_FORMAT,
      version: 1,
      window: { from: B, until: B + HOUR },
      range: { from: B - HOUR, until: B + 2 * HOUR },
      bucket_seconds: LEN,
      topic: {
        id: "nostrasia",
        version: 1,
        include: ["nostrasia", "のすあじ"],
        lanes: [
          { id: "talk", default: false, include: ["LT"] },
          { id: "venue", default: true, include: ["会場"] },
        ],
      },
    });
  });

  it("前後に広げた範囲の kind 1 を時刻順に出す。範囲の外、消したもの、除外リストの人は出さない", () => {
    add(ALICE, -HOUR - 1, "範囲の前");
    add(ALICE, -HOUR, "範囲の始まり");
    const removed = add(ALICE, 10, "消した");
    add(IGNORED, 20, "除外リストの人");
    add(BOB, 2 * HOUR - 1, "範囲の終わりの直前");
    add(BOB, 2 * HOUR, "範囲の終わり");
    db.prepare("UPDATE events SET deleted_at = 1 WHERE id = ?").run(removed);
    db.prepare("INSERT INTO ignore (pubkey, reason, created_at) VALUES (?, 'bot', 0)").run(IGNORED);

    expect(posts(run()).map((post) => post.content)).toEqual([
      "範囲の始まり",
      "範囲の終わりの直前",
    ]);
  });

  it("判定、つながり、話題の語、レーンの語、閲覧注意の印を 1 件に入れる", () => {
    const root = add(ALICE, 60, "NostrAsia の LT はじまった", {
      match: { confidence: 0.9, lane: "talk" },
    });
    add(BOB, 120, "会場どこ", {
      tags: [
        ["e", root, "", "root"],
        ["t", "のすあじ"],
        ["content-warning", ""],
      ],
    });

    const [first, second] = posts(run());
    expect(first).toMatchObject({
      match: { confidence: 0.9, lane: "talk", reason: "理由", topic_version: 1 },
      terms: ["nostrasia"],
      lane_term: { lane: "talk", term: "LT" },
      warning: false,
    });
    expect(second).toMatchObject({
      match: null,
      root: [root],
      reply: [root],
      quote: [],
      hashtags: ["のすあじ"],
      terms: ["のすあじ"],
      lane_term: { lane: "venue", term: "会場" },
      warning: true,
    });
  });

  it("プロフィールは、書き出した投稿の投稿者のうち持っている人だけ", () => {
    add(ALICE, 60, "nostrasia");
    db.prepare(
      `INSERT INTO profiles (pubkey, name, picture, event_created_at, fetched_at, bot)
       VALUES (?, 'alice', 'https://example.com/a.png', 0, 0, 0), (?, 'bob', NULL, 0, 0, 1)`,
    ).run(ALICE, BOB);

    expect(run().filter((line) => line.type === "profile")).toEqual([
      {
        type: "profile",
        pubkey: ALICE,
        name: "alice",
        picture: "https://example.com/a.png",
        bot: false,
      },
    ]);
  });

  it("取得状況は、リレーごとに、範囲にかかる区間をすべて出す(記録のない区間は missing)", () => {
    db.prepare("INSERT INTO relay_state (relay_url, updated_at) VALUES ('wss://a', 0)").run();
    recordCoverage(db, "wss://a", LEN, { from: B, until: B + LEN }, { from: B, until: B + LEN }, 0);

    const coverage = run().filter((line) => line.type === "coverage");
    expect(coverage.map((line) => [line.bucket_start - B, line.status])).toEqual([
      [-2 * LEN, "missing"],
      [-LEN, "missing"],
      [0, "complete"],
      [LEN, "missing"],
      [2 * LEN, "missing"],
      [3 * LEN, "missing"],
    ]);
  });

  it("載せない投稿の依頼があったものは出さない(その人のほかの投稿がなければ、プロフィールも出さない)", () => {
    const hidden = add(ALICE, 60, "nostrasia 消してほしい", {
      match: { confidence: 0.9, lane: "talk" },
    });
    add(BOB, 120, "nostrasia のこる");
    db.prepare(
      `INSERT INTO profiles (pubkey, name, picture, event_created_at, fetched_at, bot)
       VALUES (?, 'alice', NULL, 0, 0, 0), (?, 'bob', NULL, 0, 0, 0)`,
    ).run(ALICE, BOB);
    recordRemove(db, { id: hidden, deletionFound: false, now: 0 });

    const lines = run();
    expect(posts(lines).map((post) => post.content)).toEqual(["nostrasia のこる"]);
    expect(lines.filter((line) => line.type === "profile").map((line) => line.pubkey)).toEqual([
      BOB,
    ]);
  });

  it("追加の依頼があったものは、判定より優先して「依頼で追加」として出す(判定のレーンは残す)", () => {
    const judged = add(ALICE, 60, "LT よかった", { match: { confidence: 0.3, lane: "talk" } });
    const plain = add(BOB, 120, "ただの投稿");
    const other = add(BOB, 180, "べつの話題に足したもの");
    recordAdd(db, { id: judged, topic: "nostrasia", now: 0 });
    recordAdd(db, { id: plain, topic: "nostrasia", now: 0 });
    recordAdd(db, { id: other, topic: "other", now: 0 });

    const [first, second, third] = posts(run());
    const added = { confidence: 1, reason: ADDED_REASON, topic_version: 1 };
    expect(first?.match).toEqual({ ...added, lane: "talk" });
    expect(second?.match).toEqual({ ...added, lane: null });
    expect(third?.match).toBeNull();
  });

  it("どの行も schemas/export-v1.json に合う", () => {
    db.prepare("INSERT INTO relay_state (relay_url, updated_at) VALUES ('wss://a', 0)").run();
    const root = add(ALICE, 60, "nostrasia LT", { match: { confidence: 0.7, lane: null } });
    add(BOB, 120, "いいね", { tags: [["q", root]] });
    db.prepare(
      `INSERT INTO profiles (pubkey, name, picture, event_created_at, fetched_at, bot)
       VALUES (?, NULL, NULL, 0, 0, 0)`,
    ).run(ALICE);

    const lines = run();
    expect(new Set(lines.map((line) => line.type))).toEqual(
      new Set(["header", "coverage", "profile", "post"]),
    );
    for (const line of lines) {
      expect(validate(JSON.parse(JSON.stringify(line))), JSON.stringify(validate.errors)).toBe(
        true,
      );
    }
  });
});
