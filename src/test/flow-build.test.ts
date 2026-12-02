import { describe, expect, it } from "vitest";
import {
  buildFlow,
  type FlowInput,
  FlowInputError,
  type FlowMomentInput,
  type FlowPostInput,
} from "../flow/build.js";

const TZ = "Asia/Tokyo";
const B = 1_800_000_000; // 2027-01-15 17:00:00 JST
const MIN = 60;

const post = (
  minutes: number,
  lane: string,
  content: string,
  extra: Partial<FlowPostInput> = {},
) => ({
  at: B + minutes * MIN,
  name: `人${minutes}`,
  pubkey: `pk${minutes}`,
  lane,
  content,
  ...extra,
});

const moment = (
  from: number,
  until: number,
  extra: Partial<FlowMomentInput> = {},
): FlowMomentInput => ({
  from: B + from * MIN,
  until: B + until * MIN,
  title: "じゃんけん",
  terms: ["じゃんけん"],
  people: 5,
  planned: null,
  together: true,
  ...extra,
});

function input(extra: Partial<FlowInput> = {}): FlowInput {
  return {
    title: "当日の流れ",
    window: { from: B, until: B + 60 * MIN },
    time_zone: TZ,
    lanes: [
      { id: "talk", name: "発表" },
      { id: "meet", name: "交流", color: "#112233" },
      { id: "venue", name: "ひとこと", default: true },
    ],
    moments: [moment(21, 34)],
    posts: [],
    ...extra,
  };
}

const shape = (data: ReturnType<typeof buildFlow>) =>
  data.segments.map((segment) => [
    segment.is_together ? `together:${segment.title}` : "split",
    segment.rows.map((row) => row.time),
  ]);

describe("buildFlow: 交わる時間", () => {
  it("together の場面の時間だけ 1 本にする。分の頭から、最後の投稿の 1 分後まで", () => {
    const data = buildFlow(input());
    expect(shape(data)).toEqual([
      ["split", ["17:00", "17:10", "17:20"]],
      ["together:じゃんけん", ["17:21", "17:30"]],
      ["split", ["17:35", "17:40", "17:50"]],
    ]);
    expect(data.segments[1]).toMatchObject({
      is_together: true,
      anchor: `m-${B + 21 * MIN}`,
      span: "17:21〜17:35",
      people: 5,
      terms: ["じゃんけん"],
    });
    expect(data.segments.map((s) => [s.first, s.last])).toEqual([
      [true, false],
      [false, false],
      [false, true],
    ]);
    expect(data.stats.together).toBe(1);
  });

  it("タイムテーブルの予定では交わらない。予定は、その時刻の行に印として出す", () => {
    const data = buildFlow(
      input({
        moments: [],
        schedule: [
          { from: B + 20 * MIN, until: B + 40 * MIN, title: "じゃんけん zap タイム" },
          { from: B + 45 * MIN, until: B + 50 * MIN, title: "片付け" },
        ],
      }),
    );
    expect(shape(data)).toEqual([
      ["split", ["17:00", "17:10", "17:20", "17:30", "17:40", "17:50"]],
    ]);
    const markers = data.segments[0]?.rows.map((row) => row.markers.map((marker) => marker.text));
    expect(markers).toEqual([[], [], ["予定 じゃんけん zap タイム"], [], ["予定 片付け"], []]);
    expect(data.strip.planned.map((entry) => [entry.left, entry.title])).toEqual([
      [33.33, "予定 17:20 じゃんけん zap タイム"],
      [75, "予定 17:45 片付け"],
    ]);
  });

  it("交わる場面に当たった予定は、行の印にせず、見出しに予定との差を出す", () => {
    const data = buildFlow(
      input({
        moments: [
          moment(27, 34, {
            title: "じゃんけん zap タイム",
            planned: { at: B + 20 * MIN, title: "じゃんけん zap タイム" },
          }),
        ],
        schedule: [{ from: B + 20 * MIN, until: B + 40 * MIN, title: "じゃんけん zap タイム" }],
      }),
    );
    expect(data.segments[1]?.planned).toBe("予定 17:20 じゃんけん zap タイム(7 分あと)");
    expect(data.segments.flatMap((s) => s.rows.flatMap((row) => row.markers))).toEqual([]);

    const early = buildFlow(
      input({ moments: [moment(18, 25, { planned: { at: B + 20 * MIN, title: "x" } })] }),
    );
    expect(early.segments[1]?.planned).toBe("予定 17:20 x(2 分まえ)");
    const onTime = buildFlow(
      input({ moments: [moment(20, 25, { planned: { at: B + 20 * MIN, title: "x" } })] }),
    );
    expect(onTime.segments[1]?.planned).toBe("予定 17:20 x(予定どおり)");
  });

  it("交わらない場面は、その時刻の行に印として出す", () => {
    const data = buildFlow(
      input({
        moments: [moment(13, 16, { title: "場内の話題「名刺」", together: false, people: 4 })],
      }),
    );
    expect(shape(data)).toEqual([
      ["split", ["17:00", "17:10", "17:20", "17:30", "17:40", "17:50"]],
    ]);
    expect(data.segments[0]?.rows[1]?.markers).toEqual([
      { is_moment: true, is_planned: false, time: "17:13", text: "場内の話題「名刺」 4 人" },
    ]);
    expect(data.stats).toMatchObject({ moments: 1, together: 0 });
  });

  it("短い場面は 5 分にのばし、重なる場面は 1 つにまとめる", () => {
    const data = buildFlow(
      input({
        moments: [moment(21, 21, { people: 4 }), moment(25, 31, { title: "マジック", people: 9 })],
      }),
    );
    expect(shape(data)).toEqual([
      ["split", ["17:00", "17:10", "17:20"]],
      ["together:マジック", ["17:21", "17:30"]],
      ["split", ["17:32", "17:40", "17:50"]],
    ]);
    expect(data.segments[1]?.people).toBe(9);
  });

  it("期間の外にはみ出す場面は、期間で切る", () => {
    const data = buildFlow(input({ moments: [moment(-10, 5), moment(55, 70)] }));
    expect(shape(data)).toEqual([
      ["together:じゃんけん", ["17:00"]],
      ["split", ["17:06", "17:10", "17:20", "17:30", "17:40", "17:50"]],
      ["together:じゃんけん", ["17:55"]],
    ]);
  });

  it("日をまたぐ期間は、終わりにも日付を付ける(翌日の 0:00 ちょうどを含む)", () => {
    const data = buildFlow(input({ window: { from: B, until: B + 7 * 3600 }, moments: [] }));
    expect(data.period).toBe("01/15 17:00〜01/16 00:00");
    expect(buildFlow(input()).period).toBe("01/15 17:00〜18:00");
  });
});

describe("buildFlow: 投稿の振り分け", () => {
  it("分かれている時間は、レーンごとのセルに時刻順で入れる", () => {
    const data = buildFlow(
      input({
        moments: [],
        posts: [
          post(7, "meet", "二つめ"),
          post(3, "talk", "一つめ"),
          post(8, "talk", "三つめ"),
          post(12, "venue", "次の行"),
        ],
      }),
    );
    const [row, next] = data.segments[0]?.rows ?? [];
    expect(
      row?.cells?.map((cell) => [cell.lane, cell.posts.map((p) => [p.order, p.parts])]),
    ).toEqual([
      [
        "talk",
        [
          [1, [{ text: "一つめ" }]],
          [3, [{ text: "三つめ" }]],
        ],
      ],
      ["meet", [[2, [{ text: "二つめ" }]]]],
      ["venue", []],
    ]);
    expect(next?.cells?.[2]?.posts.map((p) => p.time)).toEqual(["17:12"]);
    expect(row?.posts).toBeUndefined();
  });

  it("交わっている時間は、レーンをまたいで時刻順の 1 本にする。レーンの名前と色は残す", () => {
    const data = buildFlow(
      input({ posts: [post(25, "meet", "b"), post(21, "talk", "a"), post(26, "talk", "c")] }),
    );
    const row = data.segments[1]?.rows[0];
    expect(row?.cells).toBeUndefined();
    expect(row?.posts?.map((p) => [p.time, p.lane_name, p.color, p.color_dark, p.order])).toEqual([
      ["17:21", "発表", "#257de0", "#338ced", 1],
      ["17:25", "交流", "#112233", "#112233", 2],
      ["17:26", "発表", "#257de0", "#338ced", 3],
    ]);
  });

  it("期間の外の投稿は載せない。知らないレーンは default に入れ、なければ載せない", () => {
    const posts = [
      post(-1, "talk", "前"),
      post(0, "talk", "始まり"),
      post(59, "x", "迷子"),
      post(60, "talk", "終わり"),
    ];
    const data = buildFlow(input({ moments: [], posts }));
    expect(data.stats.posts).toBe(2);
    expect(data.segments[0]?.rows[5]?.cells?.[2]?.posts.map((p) => p.lane)).toEqual(["venue"]);
    expect(
      buildFlow(input({ moments: [], posts, lanes: [{ id: "talk", name: "発表" }] })).stats.posts,
    ).toBe(1);
  });

  it("名前、頭文字、アイコン、ボットの印、拾った理由を出す", () => {
    const data = buildFlow(
      input({
        moments: [],
        posts: [
          post(1, "talk", "a", {
            name: `長い名前${"　".repeat(50)}`,
            avatar: "https://img.example/a.png",
            bot: true,
          }),
          post(2, "talk", "b", {
            name: null,
            pubkey: "0123456789abcdef",
            avatar: "javascript:alert(1)",
          }),
          post(3, "talk", "c", { kind: "picked", why: " 場内の話題「名刺」 " }),
        ],
      }),
    );
    const posts = data.segments[0]?.rows[0]?.cells?.[0]?.posts ?? [];
    expect(
      posts.map((p) => [
        p.name,
        p.initial,
        p.avatar,
        p.has_avatar,
        p.bot,
        p.kind,
        p.why,
        p.has_why,
      ]),
    ).toEqual([
      ["長い名前", "長", "https://img.example/a.png", true, true, "tagged", "", false],
      ["01234567…", "0", "", false, false, "tagged", "", false],
      ["人3", "人", "", false, false, "picked", "場内の話題「名刺」", true],
    ]);
  });

  it("目立たせる語を、本文のかけらに分ける。閲覧注意の投稿は本文も画像も出さない", () => {
    const data = buildFlow(
      input({
        moments: [],
        posts: [
          post(1, "talk", "名刺どっかいった https://img.example/a.jpg", { marks: ["名刺"] }),
          post(2, "talk", "隠す https://img.example/b.jpg", { warning: true, marks: ["隠す"] }),
        ],
      }),
    );
    const [shown, hidden] = data.segments[0]?.rows[0]?.cells?.[0]?.posts ?? [];
    expect(shown).toMatchObject({
      parts: [{ mark: "名刺" }, { text: "どっかいった" }],
      has_text: true,
      images: [{ url: "https://img.example/a.jpg" }],
      has_images: true,
    });
    expect(hidden).toMatchObject({
      parts: [],
      has_text: false,
      images: [],
      has_images: false,
      warning: true,
    });
  });
});

describe("buildFlow: 帯グラフ、目次、絞り込みの数", () => {
  const posts = [
    post(1, "talk", "a"),
    post(2, "meet", "b", { kind: "picked" }),
    post(3, "meet", "c", { kind: "other" }),
    post(15, "talk", "d"),
    post(22, "venue", "e", { pubkey: "pk1" }),
  ];

  it("10 分ごとに、最初に見せる投稿の数をレーンで積む(ほかの投稿は数えない)", () => {
    const data = buildFlow(input({ posts }));
    expect(data.strip.max).toBe(2);
    expect(
      data.strip.bars.map((bar) => [bar.anchor, bar.height, bar.stack.map((s) => s.height)]),
    ).toEqual([
      [`r-${B}`, 100, [50, 50]],
      [`r-${B + 10 * MIN}`, 50, [50]],
      [`r-${B + 20 * MIN}`, 50, [50]],
      [`r-${B + 30 * MIN}`, 0, []],
      [`r-${B + 40 * MIN}`, 0, []],
      [`r-${B + 50 * MIN}`, 0, []],
    ]);
    expect(data.strip.bars[0]?.label).toBe("17:00〜 2 件(発表 1、交流 1)");
  });

  it("場面の位置と、目次を出す。交わる場面は、交わる時間へ飛ぶ", () => {
    const data = buildFlow(
      input({
        posts,
        moments: [
          moment(21, 34, { planned: { at: B + 20 * MIN, title: "じゃんけん" } }),
          moment(45, 48, {
            title: "場内の話題「名刺」",
            terms: ["名刺"],
            people: 4,
            together: false,
          }),
        ],
      }),
    );
    expect(data.strip.moments).toEqual([
      {
        left: 35,
        width: 21.67,
        anchor: `m-${B + 21 * MIN}`,
        title: "じゃんけん(17:21〜17:34、5 人、「じゃんけん」)",
        together: true,
        number: 1,
        lower: false,
      },
      {
        left: 75,
        width: 5,
        anchor: `r-${B + 40 * MIN}`,
        title: "場内の話題「名刺」(17:45〜17:48、4 人、「名刺」)",
        together: false,
        number: 2,
        lower: false,
      },
    ]);
    expect(data.toc).toEqual([
      {
        anchor: `m-${B + 21 * MIN}`,
        time: "17:21",
        title: "じゃんけん",
        detail: "5 人、「じゃんけん」。予定 17:20 じゃんけん(1 分あと)",
        together: true,
        number: 1,
      },
      {
        anchor: `r-${B + 40 * MIN}`,
        time: "17:45",
        title: "場内の話題「名刺」",
        detail: "4 人、「名刺」",
        together: false,
        number: 2,
      },
    ]);
    expect(data.has_toc).toBe(true);
    expect(data.strip.hours).toEqual([]);
  });

  it("レーンと出どころの数を出す。ほかの投稿は最初は隠す", () => {
    const data = buildFlow(input({ posts }));
    expect(data.lanes.map((lane) => [lane.id, lane.count])).toEqual([
      ["talk", 2],
      ["meet", 1],
      ["venue", 1],
    ]);
    expect(data.kinds).toEqual([
      { id: "tagged", name: "タグ・語あり", count: 3, on: true },
      { id: "picked", name: "タグなしで拾った", count: 1, on: true },
      { id: "other", name: "参加者のほかの投稿", count: 1, on: false },
    ]);
    // 22 分の投稿は 1 分の投稿と同じ人(pk1)なので、人は 3 人。
    expect(data.stats).toMatchObject({ posts: 4, people: 3 });
  });

  it("1 時間ごとの目盛りを出す", () => {
    const data = buildFlow(input({ window: { from: B, until: B + 3 * 3600 }, moments: [] }));
    expect(data.strip.hours).toEqual([
      { left: 33.33, label: "18:00" },
      { left: 66.67, label: "19:00" },
    ]);
  });
});

describe("buildFlow: 2 日以上にまたがる期間", () => {
  // 01/15 12:00 から 01/17 12:00 まで(48 時間)。
  const FROM = B - 5 * 3600;
  const long = (extra: Partial<FlowInput> = {}) =>
    buildFlow(input({ window: { from: FROM, until: FROM + 48 * 3600 }, moments: [], ...extra }));

  it("日が変わる行と最初の行に、日付の区切りを付ける", () => {
    const rows = long().segments.flatMap((segment) => segment.rows);
    expect(rows.filter((row) => row.day !== "").map((row) => [row.time, row.day])).toEqual([
      ["12:00", "01/15(金)"],
      ["00:00", "01/16(土)"],
      ["00:00", "01/17(日)"],
    ]);
  });

  it("交わる時間の中で日が変わっても、日付の区切りは 1 回だけ", () => {
    // 01/15 23:57 から 01/16 00:10 までの場面。
    const data = long({ moments: [moment(7 * 60 - 3, 7 * 60 + 10)] });
    const days = data.segments.flatMap((segment) =>
      segment.rows
        .filter((row) => row.day !== "")
        .map((row) => [segment.is_together, row.time, row.day]),
    );
    expect(days).toEqual([
      [false, "12:00", "01/15(金)"],
      [true, "00:00", "01/16(土)"],
      [false, "00:00", "01/17(日)"],
    ]);
  });

  it("帯グラフの棒は 96 本以下になるようにまとめ、目盛りは 12 個以下にし、0 時には日付と境の線を出す", () => {
    const data = long();
    expect(data.strip.bar_minutes).toBe(30);
    expect(data.strip.bars).toHaveLength(96);
    expect(data.strip.hours.map((hour) => hour.label)).toEqual([
      "16:00",
      "20:00",
      "01/16",
      "04:00",
      "08:00",
      "12:00",
      "16:00",
      "20:00",
      "01/17",
      "04:00",
      "08:00",
    ]);
    expect(data.strip.days).toEqual([
      { left: 25, day_label: "01/16(土)" },
      { left: 75, day_label: "01/17(日)" },
    ]);
    expect(data.strip.bars[0]?.label).toBe("01/15 12:00〜 0 件");
  });

  it("目次の時刻に日付を付ける", () => {
    const data = long({ moments: [moment(10, 15, { together: false })] });
    expect(data.toc[0]?.time).toBe("01/15 17:10");
  });

  it("1 日の中の期間には、日付の区切りを付けない", () => {
    const data = buildFlow(input());
    expect(data.segments.flatMap((segment) => segment.rows.map((row) => row.day))).toEqual(
      expect.arrayContaining([""]),
    );
    expect(data.segments.flatMap((segment) => segment.rows).every((row) => row.day === "")).toBe(
      true,
    );
    expect(data.strip.days).toEqual([]);
    expect(data.strip.bar_minutes).toBe(10);
    expect(data.toc).toEqual([expect.objectContaining({ time: "17:21" })]);
  });
});

describe("buildFlow: 投稿のない行", () => {
  const posts = [
    post(5, "talk", "a"),
    post(25, "talk", "b", { kind: "other" }),
    post(45, "venue", "c"),
  ];

  it("既定では、投稿のない行も並べる(静かな時間も分かるように)", () => {
    const rows = buildFlow(input({ moments: [], posts })).segments.flatMap(
      (segment) => segment.rows,
    );
    expect(rows.map((row) => [row.time, row.quiet])).toEqual([
      ["17:00", false],
      ["17:10", false],
      ["17:20", true],
      ["17:30", false],
      ["17:40", false],
      ["17:50", false],
    ]);
  });

  it("skip_empty_rows を付けると、投稿も印もない行を省く。ほかの投稿しかない行は quiet にする", () => {
    const data = buildFlow(
      input({
        moments: [],
        posts,
        schedule: [{ from: B + 52 * MIN, until: B + 55 * MIN, title: "片付け" }],
        skip_empty_rows: true,
      }),
    );
    const rows = data.segments.flatMap((segment) => segment.rows);
    expect(rows.map((row) => [row.time, row.quiet])).toEqual([
      ["17:00", false],
      ["17:20", true],
      ["17:40", false],
      ["17:50", false],
    ]);
    // 帯グラフから飛ぶ先は、最初から見えている行(quiet でない行)。
    expect(data.strip.bars.map((bar) => bar.anchor)).toEqual([
      `r-${B}`,
      `r-${B}`,
      `r-${B}`,
      `r-${B}`,
      `r-${B + 40 * MIN}`,
      `r-${B + 50 * MIN}`,
    ]);
  });

  it("省いた行のあとでも、日付の区切りはその日の最初に残る行に付く", () => {
    const FROM = B - 5 * 3600;
    const data = buildFlow(
      input({
        window: { from: FROM, until: FROM + 24 * 3600 },
        moments: [],
        posts: [post(0, "talk", "a"), post(7 * 60 + 30, "talk", "翌日の 00:30")],
        skip_empty_rows: true,
      }),
    );
    expect(
      data.segments.flatMap((segment) => segment.rows).map((row) => [row.time, row.day]),
    ).toEqual([
      ["17:00", "01/15(金)"],
      ["00:30", "01/16(土)"],
    ]);
  });
});

describe("buildFlow: 帯グラフの番号の段", () => {
  it("近い場面の番号は、段を替えて重ならないようにする", () => {
    const data = buildFlow(
      input({
        moments: [
          moment(10, 11, { together: false }),
          moment(10, 11, { together: false, title: "b" }),
          moment(11, 12, { together: false, title: "c" }),
          moment(40, 41, { together: false, title: "d" }),
        ],
      }),
    );
    expect(data.strip.moments.map((m) => [m.number, m.lower])).toEqual([
      [1, false],
      [2, true],
      [3, false],
      [4, false],
    ]);
  });
});

describe("buildFlow: 列と線", () => {
  const layoutFor = (count: number) =>
    buildFlow(
      input({ lanes: Array.from({ length: count }, (_, i) => ({ id: `l${i}`, name: `L${i}` })) }),
    );

  it("幹は、レーンの並びの真ん中に、両端の 1 本ずつを残した幅で置く", () => {
    expect(layoutFor(5).layout).toEqual({ lane_count: 5, trunk_column: 3, trunk_span: 3 });
    expect(layoutFor(4).layout).toEqual({ lane_count: 4, trunk_column: 3, trunk_span: 2 });
    expect(layoutFor(3).layout).toEqual({ lane_count: 3, trunk_column: 3, trunk_span: 1 });
    expect(layoutFor(2).layout).toEqual({ lane_count: 2, trunk_column: 2, trunk_span: 2 });
    expect(layoutFor(1).layout).toEqual({ lane_count: 1, trunk_column: 2, trunk_span: 1 });
  });

  it("レーンの真ん中から幹の真ん中へ寄る線と、幹から分かれる線を出す", () => {
    const { connectors } = layoutFor(5);
    expect(connectors.map((c) => [c.lane, c.merge])).toEqual([
      ["l0", "M 10 0 C 10 12 50 8 50 20"],
      ["l1", "M 30 0 C 30 12 50 8 50 20"],
      ["l2", "M 50 0 C 50 12 50 8 50 20"],
      ["l3", "M 70 0 C 70 12 50 8 50 20"],
      ["l4", "M 90 0 C 90 12 50 8 50 20"],
    ]);
    expect(connectors[0]?.split).toBe("M 50 0 C 50 12 10 8 10 20");
  });

  it("決まった色を順に使う。8 本を超えたら最初の色に戻る", () => {
    const lanes = layoutFor(9).lanes;
    expect(lanes.map((lane) => lane.color)).toEqual([
      "#257de0",
      "#f47230",
      "#00b894",
      "#f2a600",
      "#ee7fac",
      "#008a17",
      "#6a4ce2",
      "#ec4647",
      "#257de0",
    ]);
    expect(lanes[0]?.color_dark).toBe("#338ced");
  });
});

describe("buildFlow: 入力の誤り", () => {
  it.each([
    ["題がない", { title: " " }, /title/],
    ["期間が逆", { window: { from: B, until: B } }, /until は from より後/],
    ["レーンがない", { lanes: [] }, /1 本以上/],
    [
      "レーンの重複",
      {
        lanes: [
          { id: "a", name: "A" },
          { id: "a", name: "B" },
        ],
      },
      /重複/,
    ],
    ["レーンの id に記号", { lanes: [{ id: 'a"]{}', name: "A" }] }, /英小文字/],
    ["色の形が違う", { lanes: [{ id: "a", name: "A", color: "red" }] }, /#rrggbb/],
    [
      "暗い画面の色の形が違う",
      { lanes: [{ id: "a", name: "A", color_dark: "#fff; x" }] },
      /#rrggbb/,
    ],
    [
      "default が 2 本",
      {
        lanes: [
          { id: "a", name: "A", default: true },
          { id: "b", name: "B", default: true },
        ],
      },
      /1 本だけ/,
    ],
    ["行の長さが 0", { row_minutes: 0 }, /row_minutes/],
    ["場面の時刻が逆", { moments: [moment(10, 5)] }, /moments/],
    ["予定の時刻が逆", { schedule: [{ from: B + 10, until: B, title: "x" }] }, /schedule/],
    ["投稿に時刻がない", { posts: [{ lane: "talk", content: "x" } as never] }, /posts/],
    [
      "出どころが決まった値でない",
      { posts: [{ at: B, lane: "talk", content: "x", kind: "spam" } as never] },
      /kind/,
    ],
  ])("%s と FlowInputError になる", (_name, extra, message) => {
    expect(() => buildFlow(input(extra as Partial<FlowInput>))).toThrow(FlowInputError);
    expect(() => buildFlow(input(extra as Partial<FlowInput>))).toThrow(message);
  });
});
