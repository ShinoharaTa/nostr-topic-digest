import { describe, expect, it } from "vitest";
import {
  type BucketInput,
  type BucketOutput,
  CONTRACT_VERSION,
  type InputPost,
  LIMITS,
  validateOutput,
} from "../analyze/contract.js";

const post = (n: number): InputPost => ({
  no: `p${n}`,
  author: "a1",
  at: 1000 + n,
  text: `本文 ${n}`,
  reply_to: null,
  quotes: [],
  thread: null,
  hashtags: [],
  late: false,
  cluster_hint: null,
  parent_topics: [],
});

const INPUT: BucketInput = {
  contract_version: CONTRACT_VERSION,
  bucket: { start: 0, end: 1800 },
  limits: LIMITS,
  topics: [
    { id: "nostrasia", name: "Nostrasia", description: "", include: [], exclude: [], lanes: [] },
  ],
  clusters: [{ id: "c7", label: "朝の挨拶", description: "おはようのやり取り" }],
  posts: [post(1), post(2), post(3)],
};

const GOOD: BucketOutput = {
  assignments: [{ cluster: "c7", posts: ["p1"] }],
  new_clusters: [{ key: "n1", label: "会場の様子", description: "会場からの実況", posts: ["p2"] }],
  topics: [{ topic: "nostrasia", post: "p2", confidence: 0.8, reason: "会場からの投稿", lane: "" }],
  summary: "会場の実況が続いた。",
};

const check = (output: unknown) => validateOutput(INPUT, JSON.stringify(output));
const reasons = (output: unknown) => {
  const result = check(output);
  return result.ok ? [] : result.reasons;
};

describe("validateOutput: 通るもの", () => {
  it("形と ID が合っていれば通り、出力がそのまま返る", () => {
    expect(check(GOOD)).toEqual({ ok: true, output: GOOD, meta: {} });
  });

  it("何もない結果(該当なし)も正常", () => {
    const empty = { assignments: [], new_clusters: [], topics: [], summary: "" };
    expect(check(empty)).toEqual({ ok: true, output: empty, meta: {} });
  });

  it("meta は検証の対象にせず、使える項目だけ取り出す", () => {
    const result = check({
      ...GOOD,
      meta: {
        model: "flash",
        input_tokens: 12000,
        output_tokens: 300,
        thinking_tokens: -1,
        cache_read_tokens: "たくさん",
        tool_use_flagged: true,
        extra: "無視する",
      },
    });
    expect(result).toEqual({
      ok: true,
      output: GOOD,
      meta: { model: "flash", input_tokens: 12000, output_tokens: 300, tool_use_flagged: true },
    });
  });

  it("文字数は Unicode の文字数で数える(上限ちょうどは通る)", () => {
    const label = "😀".repeat(LIMITS.label_chars);
    expect(check({ ...GOOD, new_clusters: [{ ...GOOD.new_clusters[0], label }] }).ok).toBe(true);
    expect(check({ ...GOOD, summary: "あ".repeat(LIMITS.summary_chars) }).ok).toBe(true);
  });
});

describe("validateOutput: 不採用にするもの", () => {
  it("JSON として読めない", () => {
    const result = validateOutput(INPUT, "わかりました。結果は次のとおりです: {");
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.reasons).toEqual([
      expect.stringMatching(/^JSON として読めない/),
    ]);
  });

  it("一番上がオブジェクトではない", () => {
    expect(reasons([GOOD])).toEqual(["一番上が JSON のオブジェクトではない"]);
    expect(reasons(null)).toEqual(["一番上が JSON のオブジェクトではない"]);
  });

  it.each([
    ["必要な項目がない", { assignments: [], new_clusters: [], topics: [] }],
    ["知らない項目がある", { ...GOOD, note: "おまけ" }],
    ["型が違う", { ...GOOD, summary: 1 }],
    ["確からしさが 1 を超える", { ...GOOD, topics: [{ ...GOOD.topics[0], confidence: 1.2 }] }],
    ["投稿番号の形が違う", { ...GOOD, assignments: [{ cluster: "c7", posts: ["1"] }] }],
    ["投稿のないかたまり", { ...GOOD, assignments: [{ cluster: "c7", posts: [] }] }],
    ["ラベルが空", { ...GOOD, new_clusters: [{ ...GOOD.new_clusters[0], label: "" }] }],
  ])("スキーマに合わない: %s", (_name, output) => {
    expect(reasons(output)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^スキーマに合わない/)]),
    );
  });

  it.each([
    ["ラベル", { ...GOOD, new_clusters: [{ ...GOOD.new_clusters[0], label: "あ".repeat(31) }] }],
    [
      "説明",
      { ...GOOD, new_clusters: [{ ...GOOD.new_clusters[0], description: "あ".repeat(121) }] },
    ],
    ["要約", { ...GOOD, summary: "あ".repeat(201) }],
    ["理由", { ...GOOD, topics: [{ ...GOOD.topics[0], reason: "あ".repeat(101) }] }],
  ])("文字数の上限を超えている: %s", (_name, output) => {
    expect(reasons(output)).toEqual([
      expect.stringMatching(/^スキーマに合わない: \/.+ must NOT have more than \d+ characters$/),
    ]);
  });

  it("渡していない投稿番号", () => {
    expect(reasons({ ...GOOD, assignments: [{ cluster: "c7", posts: ["p9"] }] })).toEqual([
      "渡していない投稿番号 p9 が c7 に入っている",
    ]);
    expect(reasons({ ...GOOD, topics: [{ ...GOOD.topics[0], post: "p9" }] })).toEqual([
      "渡していない投稿番号 p9 が話題 nostrasia に入っている",
    ]);
  });

  it("渡していないかたまり、渡していない話題", () => {
    expect(reasons({ ...GOOD, assignments: [{ cluster: "c8", posts: ["p1"] }] })).toEqual([
      "渡していないかたまり c8 が入っている",
    ]);
    expect(reasons({ ...GOOD, topics: [{ ...GOOD.topics[0], topic: "bitcoin" }] })).toEqual([
      "渡していない話題 bitcoin が入っている",
    ]);
  });

  it("同じ投稿を 2 つのかたまりに入れている", () => {
    expect(
      reasons({
        ...GOOD,
        new_clusters: [{ ...GOOD.new_clusters[0], posts: ["p1", "p2"] }],
      }),
    ).toEqual(["投稿 p1 が c7 と n1 の両方に入っている"]);
    expect(reasons({ ...GOOD, assignments: [{ cluster: "c7", posts: ["p1", "p1"] }] })).toEqual([
      "投稿 p1 が c7 に 2 回入っている",
    ]);
  });

  it("key やかたまりの重なり、同じ話題と投稿の重なり", () => {
    expect(
      reasons({
        ...GOOD,
        new_clusters: [GOOD.new_clusters[0], { ...GOOD.new_clusters[0], posts: ["p3"] }],
      }),
    ).toEqual(["新しいかたまりの key n1 が重なっている"]);
    expect(
      reasons({
        ...GOOD,
        assignments: [
          { cluster: "c7", posts: ["p1"] },
          { cluster: "c7", posts: ["p3"] },
        ],
      }),
    ).toEqual(["かたまり c7 が assignments に 2 回出ている"]);
    expect(reasons({ ...GOOD, topics: [GOOD.topics[0], GOOD.topics[0]] })).toEqual([
      "話題 nostrasia に投稿 p2 が 2 回入っている",
    ]);
  });

  it("理由が複数あれば全部返す", () => {
    const result = reasons({
      assignments: [{ cluster: "c8", posts: ["p9"] }],
      new_clusters: [],
      topics: [{ topic: "x", post: "p9", confidence: 0.5, reason: "", lane: "" }],
      summary: "",
    });
    expect(result).toHaveLength(4);
  });
});

describe("validateOutput: レーン", () => {
  const LANES = [
    { id: "talk", name: "発表", description: "", default: false, include: [] },
    { id: "venue", name: "ひとこと", description: "", default: true, include: [] },
  ];
  const withLanes: BucketInput = {
    ...INPUT,
    topics: [{ ...(INPUT.topics[0] as BucketInput["topics"][number]), lanes: LANES }],
  };
  const output = (lane: unknown) =>
    JSON.stringify({ ...GOOD, topics: [{ ...GOOD.topics[0], lane }] });
  const reasonsFor = (input: BucketInput, lane: unknown) => {
    const result = validateOutput(input, output(lane));
    return result.ok ? [] : result.reasons;
  };

  it("話題のレーンのどれかなら通る", () => {
    expect(reasonsFor(withLanes, "talk")).toEqual([]);
    expect(reasonsFor(withLanes, "venue")).toEqual([]);
  });

  it("渡していないレーン、空のレーンは不採用", () => {
    expect(reasonsFor(withLanes, "shop")).toEqual([
      '話題 nostrasia の投稿 p2 に、渡していないレーン "shop" が入っている',
    ]);
    expect(reasonsFor(withLanes, "")).toEqual([
      '話題 nostrasia の投稿 p2 に、渡していないレーン "" が入っている',
    ]);
  });

  it("レーンのない話題にレーンが入っていたら不採用", () => {
    expect(reasonsFor(INPUT, "talk")).toEqual([
      "話題 nostrasia にレーンはないのに、talk が入っている",
    ]);
  });

  it("レーンの項目がない、文字列でないものはスキーマに合わない", () => {
    const { lane: _lane, ...noLane } = GOOD.topics[0] as BucketOutput["topics"][number];
    const missing = validateOutput(INPUT, JSON.stringify({ ...GOOD, topics: [noLane] }));
    expect(missing.ok ? [] : missing.reasons).toEqual([
      expect.stringMatching(/^スキーマに合わない: .*lane/),
    ]);
    expect(reasonsFor(INPUT, null)).toEqual([expect.stringMatching(/^スキーマに合わない/)]);
  });
});
