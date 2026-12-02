import { describe, expect, it } from "vitest";
import {
  type BucketInput,
  CONTRACT_VERSION,
  type InputPost,
  LIMITS,
  validateOutput,
} from "../analyze/contract.js";
import { runJudge } from "../analyze/judge.js";
import { ruleJudgeCommand } from "../judge/command.js";
import { CONNECTED_CONFIDENCE, DIRECT_CONFIDENCE, ruleJudge } from "../judge/rule.js";

function post(n: number, text: string, extra: Partial<InputPost> = {}): InputPost {
  return {
    no: `p${n}`,
    author: `a${n}`,
    at: 1000 + n,
    text,
    reply_to: null,
    quotes: [],
    thread: null,
    hashtags: [],
    late: false,
    cluster_hint: null,
    parent_topics: [],
    ...extra,
  };
}

function input(posts: InputPost[], extra: Partial<BucketInput> = {}): BucketInput {
  return {
    contract_version: CONTRACT_VERSION,
    bucket: { start: 0, end: 1800 },
    limits: LIMITS,
    topics: [
      {
        id: "nostrasia",
        name: "Nostrasia",
        description: "",
        include: ["nostrasia"],
        exclude: [],
        lanes: [],
      },
    ],
    clusters: [],
    posts,
    ...extra,
  };
}

describe("ruleJudge: かたまり", () => {
  it("同じスレッドの投稿を、新しいかたまりにまとめる", () => {
    const output = ruleJudge(
      input([
        post(1, "今日の晩ごはん\n何にする?", { thread: "t1" }),
        post(2, "カレー", { thread: "t1", reply_to: "p1" }),
        post(3, "単発"),
      ]),
    );
    expect(output.new_clusters).toEqual([
      {
        key: "n1",
        label: "今日の晩ごはん 何にする?",
        description: "2 件のやり取り。始まりは「今日の晩ごはん 何にする?」",
        posts: ["p1", "p2"],
      },
    ]);
    expect(output.assignments).toEqual([]);
  });

  it("返信先がすでにかたまりに入っていれば、スレッドごとそこへ足す", () => {
    const output = ruleJudge(
      input(
        [
          post(1, "続き", { thread: "t1", cluster_hint: "c5" }),
          post(2, "続きへの返信", { thread: "t1", reply_to: "p1" }),
          post(3, "知らないかたまりを指す", { cluster_hint: "c99" }),
        ],
        { clusters: [{ id: "c5", label: "前からの話", description: "" }] },
      ),
    );
    expect(output.assignments).toEqual([{ cluster: "c5", posts: ["p1", "p2"] }]);
    expect(output.new_clusters).toEqual([]);
  });

  it("スレッドに入らない投稿は、同じハッシュタグでまとめる(同じ名前のかたまりがあれば足す)", () => {
    const posts = [
      post(1, "a", { hashtags: ["nostr"] }),
      post(2, "b", { hashtags: ["nostr", "other"] }),
      post(3, "c", { hashtags: ["foodstr"] }),
      post(4, "d", { hashtags: ["foodstr"] }),
      post(5, "e", { hashtags: ["solo"] }),
    ];
    const output = ruleJudge(
      input(posts, { clusters: [{ id: "c3", label: "#foodstr", description: "" }] }),
    );
    expect(output.new_clusters).toEqual([
      {
        key: "n1",
        label: "#nostr",
        description: "ハッシュタグ #nostr の付いた投稿",
        posts: ["p1", "p2"],
      },
    ]);
    expect(output.assignments).toEqual([{ cluster: "c3", posts: ["p3", "p4"] }]);
  });

  it("長い本文から作るラベルと説明は、上限に収める", () => {
    const long = "あ".repeat(500);
    const output = ruleJudge(
      input([post(1, long, { thread: "t1" }), post(2, long, { thread: "t1" })]),
    );
    const [cluster] = output.new_clusters;
    expect([...(cluster?.label ?? "")]).toHaveLength(LIMITS.label_chars);
    expect([...(cluster?.description ?? "")].length).toBeLessThanOrEqual(LIMITS.description_chars);
  });
});

describe("ruleJudge: 話題と要約", () => {
  it("語を含む投稿と、その返信、すでに当たっている投稿への返信を当てる", () => {
    const output = ruleJudge(
      input([
        post(1, "Nostrasia 会場ついた"),
        post(2, "いいな", { reply_to: "p1" }),
        post(3, "前の区間の投稿への返信", { parent_topics: ["nostrasia"] }),
        post(4, "関係ない"),
        post(5, "タグだけ", { hashtags: ["nostrasia2026"] }),
        post(6, "これ見て", { quotes: ["p1"] }),
      ]),
    );
    expect(output.topics).toEqual([
      {
        topic: "nostrasia",
        post: "p1",
        confidence: DIRECT_CONFIDENCE,
        reason: "「nostrasia」を含む",
        lane: "",
      },
      {
        topic: "nostrasia",
        post: "p2",
        confidence: CONNECTED_CONFIDENCE,
        reason: "当たった投稿への返信",
        lane: "",
      },
      {
        topic: "nostrasia",
        post: "p3",
        confidence: CONNECTED_CONFIDENCE,
        reason: "すでに当たっている投稿への返信・引用",
        lane: "",
      },
      {
        topic: "nostrasia",
        post: "p5",
        confidence: DIRECT_CONFIDENCE,
        reason: "「nostrasia」を含む",
        lane: "",
      },
      {
        topic: "nostrasia",
        post: "p6",
        confidence: CONNECTED_CONFIDENCE,
        reason: "当たった投稿の引用",
        lane: "",
      },
    ]);
  });

  it("レーンは手がかりの語で選び、どれも含まなければ、どれにも合わない投稿を入れるレーンにする", () => {
    const lanes = [
      { id: "talk", name: "発表", description: "", default: false, include: ["LT", "登壇"] },
      { id: "shop", name: "フリマ", description: "", default: false, include: ["買った"] },
      { id: "venue", name: "ひとこと", description: "", default: true, include: [] },
    ];
    const topics = [
      {
        id: "nostrasia",
        name: "Nostrasia",
        description: "",
        include: ["nostrasia"],
        exclude: [],
        lanes,
      },
    ];
    const bucket = input(
      [
        post(1, "nostrasia の LT はじまった"),
        post(2, "nostrasia でステッカー買った"),
        post(3, "nostrasia 会場ついた"),
        post(4, "へえ", { reply_to: "p1" }),
        post(5, "nostrasia の salt"),
      ],
      { topics },
    );
    expect(ruleJudge(bucket).topics.map((match) => [match.post, match.lane])).toEqual([
      ["p1", "talk"],
      ["p2", "shop"],
      ["p3", "venue"],
      ["p4", "venue"],
      // 3 文字以下の英字の語は、単語の切れ目で見る(salt の中の lt には当てない)。
      ["p5", "venue"],
    ]);
    const result = validateOutput(bucket, JSON.stringify(ruleJudge(bucket)));
    expect(result.ok ? [] : result.reasons).toEqual([]);
  });

  it("手がかりの語がない話題には、何も当てない", () => {
    const topics = [
      { id: "x", name: "X", description: "説明だけ", include: [], exclude: [], lanes: [] },
    ];
    expect(ruleJudge(input([post(1, "X の話")], { topics })).topics).toEqual([]);
  });

  it("要約は件数を並べる。投稿がなければ空", () => {
    const output = ruleJudge(
      input([
        post(1, "nostrasia", { thread: "t1" }),
        post(2, "へえ", { thread: "t1", reply_to: "p1" }),
      ]),
    );
    expect(output.summary).toBe(
      "投稿 2 件、2 人。かたまり 1 個(うち新しいもの 1 個)。Nostrasiaに当たる投稿 2 件。",
    );
    expect(ruleJudge(input([]))).toEqual({
      assignments: [],
      new_clusters: [],
      topics: [],
      summary: "",
    });
  });

  it("どんな入力でも、出力は検証を通る", () => {
    const posts = Array.from({ length: 60 }, (_, i) =>
      post(i + 1, i % 7 === 0 ? `nostrasia ${"長".repeat(i * 20)}` : `投稿 ${i}\u0007\n`, {
        thread: i % 3 === 0 ? `t${(i % 9) + 1}` : null,
        reply_to: i % 3 === 0 && i > 9 ? `p${i - 8}` : null,
        hashtags: i % 4 === 0 ? [`tag${i % 8}${"x".repeat(40)}`] : [],
        cluster_hint: i % 11 === 0 ? "c1" : null,
        parent_topics: i % 13 === 0 ? ["nostrasia"] : [],
      }),
    );
    const bucket = input(posts, { clusters: [{ id: "c1", label: "前から", description: "" }] });
    const result = validateOutput(bucket, JSON.stringify(ruleJudge(bucket)));
    expect(result.ok ? [] : result.reasons).toEqual([]);
  });
});

describe("規則の判定役をコマンドとして動かす", () => {
  it("stdin の入力を読み、検証を通る出力を stdout に 1 個返す", async () => {
    const bucket = input([
      post(1, "Nostrasia", { thread: "t1" }),
      post(2, "へえ", { thread: "t1" }),
    ]);
    const run = await runJudge(ruleJudgeCommand(), JSON.stringify(bucket), 20_000);

    expect(run.error).toBeUndefined();
    expect(run.exitCode).toBe(0);
    const result = validateOutput(bucket, run.stdout);
    expect(result).toMatchObject({ ok: true, meta: { model: "rule-v1" } });
    expect(result.ok && result.output).toEqual(ruleJudge(bucket));
  });

  it("入力が JSON でなければ、終了コード 1 で終わる", async () => {
    const run = await runJudge(ruleJudgeCommand(), "これは JSON ではない", 20_000);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("入力を読めない");
  });
});
