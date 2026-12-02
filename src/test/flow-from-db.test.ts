import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordCoverage } from "../collect/coverage.js";
import type { DigestConfig, TopicConfig } from "../config.js";
import { type Db, openDatabase } from "../db/database.js";
import { buildFlow, FlowInputError } from "../flow/build.js";
import { digestAuthors, flowInputFromDb } from "../flow/from-db.js";
import { preprocessRange } from "../preprocess/preprocess.js";

const LEN = 1800;
const B = 1_800_000_000; // 2027-01-15 17:00:00 JST
const DAY = 86_400;
const id = (n: number) => n.toString(16).padStart(64, "0");
const person = (n: number) => (0xa000 + n).toString(16).padStart(64, "0");
const ALICE = person(1);
const BOB = person(2);
const CAROL = person(3);
const DAVE = person(4);
const STRANGER = person(99);

const TOPIC: TopicConfig = {
  id: "nostrasia",
  name: "Nostrasia",
  description: "",
  include: ["nostrasia"],
  exclude: [],
  lanes: [
    { id: "talk", name: "発表", description: "", default: false, include: ["LT"] },
    { id: "meet", name: "交流", description: "", default: false, include: ["名刺"] },
    { id: "venue", name: "ひとこと", description: "", default: true, include: [] },
  ],
};
const DIGEST: DigestConfig = {
  slug: "day",
  title: "当日の流れ",
  topics: ["nostrasia"],
  template: "flow",
  window: { kind: "absolute", from: B, until: B + 3600 },
  minConfidence: 0.5,
  timetable: [{ from: B + 1200, until: B + 2400, title: "じゃんけん zap タイム", together: true }],
  visibility: "private",
};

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

/** 投稿を 1 件足す。match を渡すと、その話題に当たった投稿にする。返り値はイベント ID。 */
function add(
  pubkey: string,
  seconds: number,
  content: string,
  match: { confidence?: number; lane?: string | null; reason?: string } | null = null,
  tags: string[][] = [],
): string {
  const eventId = id(serial++);
  db.prepare(
    `INSERT INTO events (id, pubkey, created_at, kind, content, tags, received_at)
     VALUES (?, ?, ?, 1, ?, ?, 0)`,
  ).run(eventId, pubkey, B + seconds, content, JSON.stringify(tags));
  if (match !== null) {
    db.prepare(
      `INSERT INTO topic_posts (topic_id, event_id, topic_version, confidence, reason, lane)
       VALUES ('nostrasia', ?, 1, ?, ?, ?)`,
    ).run(eventId, match.confidence ?? 0.9, match.reason ?? "", match.lane ?? null);
  }
  return eventId;
}

const build = (digest = DIGEST, topics = [TOPIC]) => {
  preprocessRange(db, { from: B - 2 * DAY, until: B + 2 * DAY });
  return flowInputFromDb({ db, digest, topics, bucketSeconds: LEN, timeZone: "Asia/Tokyo" });
};
const summary = (input: ReturnType<typeof build>) =>
  input.posts.map((post) => [post.content, post.kind, post.lane, post.why]);

describe("flowInputFromDb: 出どころ", () => {
  it("話題の語かタグを含む投稿は tagged、含まない判定済みの投稿は picked(理由は判定の理由)", () => {
    const root = add(ALICE, 60, "nostrasia 会場ついた", { lane: "venue" });
    add(BOB, 90, "会場ついた", { lane: "venue" }, [["t", "Nostrasia2026"]]);
    add(CAROL, 120, "いいな", { reason: "当たった投稿への返信", lane: null }, [
      ["e", root, "", "root"],
    ]);

    expect(summary(build())).toEqual([
      ["nostrasia 会場ついた", "tagged", "venue", ""],
      ["会場ついた", "tagged", "venue", ""],
      ["いいな", "picked", "venue", "当たった投稿への返信"],
    ]);
  });

  it("参加者のほかの投稿は other。レーンの手がかりの語を含めば picked にして、その語を目立たせる", () => {
    add(ALICE, 60, "nostrasia", { lane: "venue" });
    add(ALICE, 120, "LT はじまった");
    add(ALICE, 180, "名刺どこいった");
    add(ALICE, 240, "晩ごはん");
    add(STRANGER, 300, "LT はじまった(参加者でない人)");

    const input = build();
    expect(summary(input)).toEqual([
      ["nostrasia", "tagged", "venue", ""],
      ["LT はじまった", "picked", "talk", "「LT」"],
      ["名刺どこいった", "picked", "meet", "「名刺」"],
      ["晩ごはん", "other", "venue", ""],
    ]);
    expect(input.posts[1]?.marks).toEqual(["LT"]);
  });

  it("参加者は、前後 1 日のあいだにその話題に当たる投稿をした人", () => {
    add(ALICE, -DAY + 60, "前の日の nostrasia", { lane: "venue" });
    add(BOB, 2 * DAY, "2 日後の nostrasia", { lane: "venue" });
    add(ALICE, 60, "当日の LT");
    add(BOB, 60, "当日の LT");
    // ALICE は参加者なので載る(BOB は載らない)。話題の投稿から 3 時間より離れているので、タグなしでは拾わない。
    expect(summary(build())).toEqual([["当日の LT", "other", "talk", ""]]);
    expect(digestAuthors(db, DIGEST, [TOPIC])).toEqual([ALICE]);
  });

  it("タグなしで拾うのは、その人が前後 3 時間のうちに話題に当たる投稿をしているときだけ", () => {
    add(ALICE, 3 * 3600 + 120, "nostrasia 会場ついた", { lane: "venue" });
    add(ALICE, 60, "LT の準備(3 時間と 1 分まえ)");
    add(ALICE, 120, "LT の準備(ちょうど 3 時間まえ)");
    add(ALICE, 6 * 3600 + 120, "LT おわった(ちょうど 3 時間あと)");
    // 期間の外にはみ出す投稿は載らないので、期間を広げて確かめる。
    const digest = {
      ...DIGEST,
      window: { kind: "absolute" as const, from: B, until: B + 8 * 3600 },
    };
    expect(summary(build(digest))).toEqual([
      ["LT の準備(3 時間と 1 分まえ)", "other", "talk", ""],
      ["LT の準備(ちょうど 3 時間まえ)", "picked", "talk", "「LT」"],
      ["nostrasia 会場ついた", "tagged", "venue", ""],
      ["LT おわった(ちょうど 3 時間あと)", "picked", "talk", "「LT」"],
    ]);
    // 前後の長さは変えられる。
    const narrow = flowInputFromDb({
      db,
      digest,
      topics: [TOPIC],
      bucketSeconds: LEN,
      contextSeconds: 3600,
    });
    expect(narrow.posts.filter((post) => post.kind === "picked")).toEqual([]);
  });

  it("表示中の投稿への返信と引用は picked にする(返信の返信もたどる)", () => {
    add(ALICE, 0, "nostrasia", { lane: "venue" });
    const shown = add(ALICE, 60, "LT はじまった");
    const reply = add(BOB, 120, "それな", null, [["e", shown, "", "root"]]);
    add(BOB, 0, "nostrasia", { lane: "venue" });
    add(ALICE, 180, "ほんとに", null, [
      ["e", reply, "", "reply"],
      ["e", shown, "", "root"],
    ]);
    add(BOB, 240, "これ見て", null, [["q", shown]]);
    add(ALICE, 300, "関係ない話");

    expect(summary(build()).slice(3)).toEqual([
      ["それな", "picked", "venue", "表示中の投稿への返信"],
      ["ほんとに", "picked", "venue", "表示中の投稿への返信"],
      ["これ見て", "picked", "venue", "表示中の投稿への返信"],
      ["関係ない話", "other", "venue", ""],
    ]);
  });

  it("ボットを自己申告した人の投稿は、話題に当たっていれば載せて印を付け、タグなしでは拾わない", () => {
    db.prepare(
      "INSERT INTO profiles (pubkey, name, picture, bot, event_created_at, fetched_at) VALUES (?, 'まとめ', 'https://img.example/b.png', 1, 1, 1)",
    ).run(ALICE);
    add(ALICE, 60, "nostrasia のまとめ", { lane: "venue" });
    add(ALICE, 120, "LT のまとめ");
    const input = build();
    expect(
      input.posts.map((post) => [post.content, post.kind, post.bot, post.name, post.avatar]),
    ).toEqual([
      ["nostrasia のまとめ", "tagged", true, "まとめ", "https://img.example/b.png"],
      ["LT のまとめ", "other", true, "まとめ", "https://img.example/b.png"],
    ]);
  });

  it("公開用(includeOther: false)には、参加者のほかの投稿を入れない", () => {
    add(ALICE, 60, "nostrasia", { lane: "venue" });
    add(ALICE, 120, "LT はじまった");
    add(ALICE, 240, "晩ごはん");
    preprocessRange(db, { from: B - 2 * DAY, until: B + 2 * DAY });
    const published = flowInputFromDb({
      db,
      digest: DIGEST,
      topics: [TOPIC],
      bucketSeconds: LEN,
      includeOther: false,
    });
    expect(published.posts.map((post) => [post.content, post.kind])).toEqual([
      ["nostrasia", "tagged"],
      ["LT はじまった", "picked"],
    ]);
    // 書き出したページには、ほかの投稿の絞り込みも出ない。
    expect(buildFlow(published).kinds.map((kind) => kind.id)).toEqual(["tagged", "picked"]);
  });

  it("確からしさが下限より低い判定は、当たっていないものとして扱う", () => {
    add(ALICE, 0, "nostrasia", { lane: "venue" });
    add(ALICE, 60, "たぶん関係ある", { confidence: 0.4, lane: "talk" });
    // 下限より低い判定は使わないので、レーンも判定のものではなく、手がかりの語か default になる。
    expect(summary(build())[1]).toEqual(["たぶん関係ある", "other", "venue", ""]);
  });

  it("消した投稿、除外リストの人の投稿、期間の外の投稿は載せない", () => {
    add(ALICE, 10, "残る nostrasia", { lane: "venue" });
    const deleted = add(ALICE, 20, "消した nostrasia", { lane: "venue" });
    add(BOB, 30, "除外の人 nostrasia", { lane: "venue" });
    add(ALICE, -1, "期間の前 nostrasia", { lane: "venue" });
    add(ALICE, 3600, "期間の終わりちょうど nostrasia", { lane: "venue" });
    db.prepare("UPDATE events SET content = '', deleted_at = 1 WHERE id = ?").run(deleted);
    db.prepare("INSERT INTO ignore (pubkey, reason, created_at) VALUES (?, 'bot', 0)").run(BOB);
    expect(build().posts.map((post) => post.content)).toEqual(["残る nostrasia"]);
  });

  it("閲覧注意のタグ(NIP-36)が付いた投稿に印を付ける", () => {
    add(ALICE, 10, "ふつう nostrasia", { lane: "talk" });
    add(ALICE, 20, "隠す nostrasia", { lane: "talk" }, [["content-warning", "理由"]]);
    add(ALICE, 30, "理由なし nostrasia", { lane: "talk" }, [["content-warning"]]);
    expect(build().posts.map((post) => post.warning)).toEqual([false, true, true]);
    const posts = buildFlow(build()).segments[0]?.rows[0]?.cells?.[0]?.posts ?? [];
    expect(posts.map((post) => [post.has_text, post.warning])).toEqual([
      [true, false],
      [false, true],
      [false, true],
    ]);
  });
});

describe("flowInputFromDb: 場面", () => {
  function crowd() {
    for (const who of [ALICE, BOB, CAROL, DAVE]) add(who, 0, "nostrasia", { lane: "venue" });
    // ふだんの雑談(参加者でない人。語の出やすさの基準になる)。実際は前後 1 日の数千件になるので、それに近づける。
    db.transaction(() => {
      for (let i = 0; i < 2000; i++) {
        add(
          person(200 + (i % 30)),
          -DAY + i * 80,
          `今日は${["いい天気", "眠い", "仕事", "ごはん"][i % 4]}ですね`,
        );
      }
    })();
    // 当日の参加者の雑談。
    for (let i = 0; i < 20; i++) {
      // ふだんの投稿と同じ言い回しにする(同じ文を 4 人が書くと、それ自体が場面になるため)。
      add(
        [ALICE, BOB, CAROL, DAVE][i % 4] as string,
        60 + i * 170,
        `今日は${["いい天気", "眠い", "仕事", "ごはん"][i % 4]}ですね`,
      );
    }
    // 予定(20 分)より 7 分あとに、4 人が同じ語を使う。
    add(ALICE, 1620, "のすあじじゃんけん勝者決定!");
    add(BOB, 1650, "じゃんけんで3位");
    add(CAROL, 1700, "じゃんけん2位だった");
    add(DAVE, 1760, "ジャンケン大会1位");
  }

  it("参加者のあいだで急に増えた語から場面を見つけ、予定に当てて、1 本に交わらせる", () => {
    crowd();
    const input = build();
    expect(input.moments).toEqual([
      {
        from: B + 1620,
        until: B + 1760,
        title: "じゃんけん zap タイム",
        terms: ["じゃんけん"],
        people: 4,
        planned: { at: B + 1200, title: "じゃんけん zap タイム" },
        together: true,
      },
    ]);
    expect(input.schedule).toEqual([
      { from: B + 1200, until: B + 2400, title: "じゃんけん zap タイム" },
    ]);
    const data = buildFlow(input);
    expect(data.segments[1]).toMatchObject({
      is_together: true,
      title: "じゃんけん zap タイム",
      planned: "予定 17:20 じゃんけん zap タイム(7 分あと)",
    });
  });

  it("場面の語を使った参加者の投稿は、タグがなくても拾い、その語を目立たせる", () => {
    crowd();
    const picked = build().posts.filter((post) => post.why?.startsWith("場内の話題"));
    expect(picked.map((post) => [post.content, post.kind, post.why, post.marks])).toEqual([
      ["のすあじじゃんけん勝者決定!", "picked", "場内の話題「じゃんけん」", ["じゃんけん"]],
      ["じゃんけんで3位", "picked", "場内の話題「じゃんけん」", ["じゃんけん"]],
      ["じゃんけん2位だった", "picked", "場内の話題「じゃんけん」", ["じゃんけん"]],
      ["ジャンケン大会1位", "picked", "場内の話題「じゃんけん」", ["じゃんけん"]],
    ]);
  });

  it("ボットを自己申告した人は、場面の人数に数えない", () => {
    crowd();
    db.prepare(
      "INSERT INTO profiles (pubkey, name, picture, bot, event_created_at, fetched_at) VALUES (?, 'bot', NULL, 1, 1, 1)",
    ).run(DAVE);
    expect(build().moments).toEqual([]);
  });

  it("予定のない場面は、話題の語を見出しにし、6 人に届かなければ交わらせない", () => {
    crowd();
    const input = build({ ...DIGEST, timetable: [] });
    expect(input.moments).toMatchObject([
      { title: "場内の話題 「じゃんけん」", people: 4, planned: null, together: false },
    ]);
  });
});

describe("flowInputFromDb: 添え書きと誤り", () => {
  it("取得状況を、全区間が取れているリレーの数で添える", () => {
    for (const url of ["wss://a.example", "wss://b.example"]) {
      db.prepare("INSERT INTO relay_state (relay_url, updated_at) VALUES (?, 0)").run(url);
    }
    const window = { from: B, until: B + 3600 };
    recordCoverage(db, "wss://a.example", LEN, window, window, 0);
    recordCoverage(db, "wss://b.example", LEN, window, { from: B + 600, until: B + 3600 }, 0);
    expect(build().coverage).toBe("リレー 2 本中 1 本が全区間");
  });

  it("まだどのリレーからも取っていなければ、取得状況は添えない", () => {
    expect(build().coverage).toBeUndefined();
  });

  it("レーンを決めていない話題は、話題の名前のレーン 1 本にする", () => {
    add(ALICE, 10, "nostrasia", { lane: null });
    const input = build(DIGEST, [{ ...TOPIC, lanes: [] }]);
    expect(input.lanes).toEqual([{ id: "nostrasia", name: "Nostrasia", default: true }]);
    expect(input.posts[0]?.lane).toBe("nostrasia");
  });

  it("相対の期間、複数の話題、ない話題は誤りにする", () => {
    expect(() => build({ ...DIGEST, window: { kind: "relative", text: "7d" } })).toThrow(
      FlowInputError,
    );
    expect(() => build({ ...DIGEST, topics: ["nostrasia", "other"] })).toThrow(/topics は 1 つ/);
    expect(() => build(DIGEST, [])).toThrow(/設定にない/);
  });
});
