import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseConfig } from "../config.js";
import { parseLocalTime } from "../time.js";

describe("parseConfig", () => {
  it("リポジトリの config.example.yaml を読める", () => {
    const text = readFileSync(new URL("../../config.example.yaml", import.meta.url), "utf8");
    const config = parseConfig(text);
    expect(Object.keys(config.sources)).toEqual(["jp"]);
    expect(config.sources.jp?.relays).toEqual([
      "wss://relay-jp.shino3.net",
      "wss://yabu.me",
      "wss://r.kojira.io",
      "wss://relay-jp.nostr.wirednet.jp",
      "wss://nrelay-jp.c-stellar.net",
    ]);
    expect(config.bucketSeconds).toBe(1800);
    expect(config.delaySeconds).toBe(600);
    expect(config.judgeCommand).toEqual([
      "agy",
      "--input-format",
      "stream-json",
      "--output-format",
      "json",
    ]);
    expect(config.topics).toEqual([
      {
        id: "example",
        name: "話題の名前",
        description: "どういう投稿を拾いたいかを文章で書く",
        include: [],
        exclude: [],
        lanes: [
          {
            id: "main",
            name: "レーンの名前",
            description: "どういう投稿を入れるかを文章で書く",
            default: false,
            include: ["手がかりの語"],
          },
          {
            id: "other",
            name: "そのほか",
            description: "どれにも合わない投稿",
            default: true,
            include: [],
          },
        ],
      },
    ]);
  });

  it("config.example.yaml のまとめを読む(相対の期間と、流れのページ)", () => {
    const text = readFileSync(new URL("../../config.example.yaml", import.meta.url), "utf8");
    const digests = parseConfig(text).digests;
    expect(digests.map((digest) => [digest.slug, digest.template, digest.window.kind])).toEqual([
      ["example-weekly", "plain", "relative"],
      ["example-flow", "flow", "absolute"],
    ]);
    expect(digests[1]?.timetable.map((entry) => [entry.title, entry.together])).toEqual([
      ["全員が同じ場にいる企画", true],
      ["並行して進む企画", false],
    ]);
    expect(digests.slice(0, 1)).toEqual([
      {
        slug: "example-weekly",
        title: "まとめの題",
        topics: ["example"],
        template: "plain",
        window: { kind: "relative", text: "7d" },
        minConfidence: 0.5,
        timetable: [],
        visibility: "private",
      },
    ]);
  });

  it("話題のレーンと、流れのページのまとめ(期間、タイムテーブル)を読む", () => {
    const config = parseConfig(`
sources:
  a:
    relays: [wss://a.example]
topics:
  - id: nostrasia
    name: Nostrasia
    include: [nostrasia]
    lanes:
      - { id: talk, name: 発表・技術, description: 登壇への反応, include: [LT, 登壇] }
      - { id: venue, name: 会場のひとこと, default: true }
digests:
  - slug: nostrasia-2026
    title: Nostrasia 2026 当日の流れ
    topics: [nostrasia]
    template: flow
    window: { from: "2026-11-29 12:00", until: "2026-11-30 00:00" }
    min_confidence: 0.6
    timetable:
      - { at: "15:00", until: "15:20", title: じゃんけん zap タイム 1, together: true }
      - { at: "2026-11-29 13:30", until: "13:45", title: メインセッション 3 }
`);
    expect(config.topics[0]?.lanes).toEqual([
      {
        id: "talk",
        name: "発表・技術",
        description: "登壇への反応",
        default: false,
        include: ["LT", "登壇"],
      },
      { id: "venue", name: "会場のひとこと", description: "", default: true, include: [] },
    ]);
    const [digest] = config.digests;
    const at = (text: string) => parseLocalTime(text) as number;
    expect(digest).toEqual({
      slug: "nostrasia-2026",
      title: "Nostrasia 2026 当日の流れ",
      topics: ["nostrasia"],
      template: "flow",
      window: { kind: "absolute", from: at("2026-11-29 12:00"), until: at("2026-11-30 00:00") },
      minConfidence: 0.6,
      timetable: [
        {
          from: at("2026-11-29 15:00"),
          until: at("2026-11-29 15:20"),
          title: "じゃんけん zap タイム 1",
          together: true,
        },
        {
          from: at("2026-11-29 13:30"),
          until: at("2026-11-29 13:45"),
          title: "メインセッション 3",
          together: false,
        },
      ],
      visibility: "private",
    });
  });

  it("時刻だけのタイムテーブルは、期間の始まり以降で最初に来るその時刻になる(日をまたぐ)", () => {
    const config = parseConfig(`
sources:
  a:
    relays: [wss://a.example]
topics:
  - { id: x, name: X }
digests:
  - slug: night
    title: 夜
    topics: [x]
    template: flow
    window: { from: "2026-11-29 20:00", until: "2026-11-30 04:00" }
    timetable:
      - { at: "01:00", until: "01:30", title: 深夜の部 }
`);
    const at = (text: string) => parseLocalTime(text) as number;
    expect(config.digests[0]?.timetable).toEqual([
      {
        from: at("2026-11-30 01:00"),
        until: at("2026-11-30 01:30"),
        title: "深夜の部",
        together: false,
      },
    ]);
  });

  it("話題の手がかりの語を読む。topics がなければ空", () => {
    const base = "sources:\n  a:\n    relays: [wss://a.example]\n";
    expect(parseConfig(base).topics).toEqual([]);
    const config = parseConfig(
      `${base}topics:\n  - id: nostrasia\n    name: Nostrasia\n    include: [nostrasia, " のすあじ "]\n`,
    );
    expect(config.topics).toEqual([
      {
        id: "nostrasia",
        name: "Nostrasia",
        description: "",
        include: ["nostrasia", "のすあじ"],
        exclude: [],
        lanes: [],
      },
    ]);
  });

  it("analyzer がなければ区間は 30 分、待ちは 10 分、判定役のコマンドはなし", () => {
    const config = parseConfig("sources:\n  a:\n    relays: [wss://a.example]\n");
    expect(config.bucketSeconds).toBe(1800);
    expect(config.delaySeconds).toBe(600);
    expect(config.judgeCommand).toBeNull();
  });

  it.each([
    ["YAML として壊れている", "sources: [", /YAML/],
    ["sources がない", "analyzer: {}", /sources/],
    ["リレーが空", "sources:\n  a:\n    relays: []\n", /1 本以上/],
    ["URL でない", "sources:\n  a:\n    relays: [relay.example]\n", /wss:\/\//],
    ["リレーの重複", "sources:\n  a:\n    relays: [wss://a.example, wss://a.example]\n", /重複/],
    [
      "未対応の authors",
      "sources:\n  a:\n    relays: [wss://a.example]\n    authors: follows_of:npub1x\n",
      /未対応/,
    ],
    [
      "区間の長さが整数でない",
      "sources:\n  a:\n    relays: [wss://a.example]\nanalyzer:\n  bucket_minutes: 0.5\n",
      /bucket_minutes/,
    ],
    [
      "待ちが負",
      "sources:\n  a:\n    relays: [wss://a.example]\nanalyzer:\n  delay_minutes: -1\n",
      /delay_minutes/,
    ],
    [
      "判定役のコマンドが文字列の並びでない",
      "sources:\n  a:\n    relays: [wss://a.example]\nanalyzer:\n  command: agy -p\n",
      /analyzer\.command/,
    ],
    [
      "default のレーンがない",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a, lanes: [{id: l, name: L}]}\n",
      /default: true/,
    ],
    [
      "レーンの id の重複",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a, lanes: [{id: l, name: L, default: true}, {id: l, name: M}]}\n",
      /重複/,
    ],
    [
      "まとめの話題が topics にない",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a}\ndigests:\n  - {slug: d, title: t, topics: [y], window: 7d}\n",
      /topics にない/,
    ],
    [
      "まとめの期間が読めない",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a}\ndigests:\n  - {slug: d, title: t, topics: [x], window: 先週}\n",
      /window/,
    ],
    [
      "期間の終わりが始まりより前",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a}\ndigests:\n  - {slug: d, title: t, topics: [x], window: {from: '2026-11-30 00:00', until: '2026-11-29 00:00'}}\n",
      /until は from より後/,
    ],
    [
      "相対の期間にタイムテーブル",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a}\ndigests:\n  - {slug: d, title: t, topics: [x], window: 7d, timetable: [{at: '15:00', until: '15:20', title: z}]}\n",
      /始まりと終わりを書いたときだけ/,
    ],
    [
      "確からしさの下限が範囲の外",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a}\ndigests:\n  - {slug: d, title: t, topics: [x], window: 7d, min_confidence: 2}\n",
      /min_confidence/,
    ],
    [
      "公開範囲が決まった値でない",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a}\ndigests:\n  - {slug: d, title: t, topics: [x], window: 7d, visibility: everyone}\n",
      /visibility/,
    ],
    [
      "話題の id がない",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - name: x\n",
      /id/,
    ],
    [
      "話題の id の重複",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a}\n  - {id: x, name: b}\n",
      /重複/,
    ],
    [
      "話題の名前がない",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x}\n",
      /name/,
    ],
    [
      "手がかりの語が文字列でない",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a, include: [1]}\n",
      /include/,
    ],
  ])("%s と ConfigError になる", (_name, text, message) => {
    expect(() => parseConfig(text)).toThrow(ConfigError);
    expect(() => parseConfig(text)).toThrow(message);
  });
});

describe("loadConfig", () => {
  it("ファイルがなければ、写して使うよう案内する", () => {
    expect(() => loadConfig("/nonexistent/config.yaml")).toThrow(/config\.example\.yaml/);
  });
});
