import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AnalyzeOptions, analyzeBucket } from "../analyze/analyze.js";
import { commitBucket, inputHash } from "../analyze/commit.js";
import { prepareBucket } from "../analyze/prepare.js";
import { syncTopics } from "../analyze/topics.js";
import type { TopicConfig } from "../config.js";
import { type Db, openDatabase } from "../db/database.js";
import { ruleJudgeCommand } from "../judge/command.js";
import { preprocessRange } from "../preprocess/preprocess.js";

const LEN = 1800;
const B = 1_800_000_000;
const NOW = B + 10 * LEN;
const TOPIC: TopicConfig = {
  id: "nostrasia",
  name: "Nostrasia",
  description: "",
  include: ["nostrasia"],
  exclude: [],
  lanes: [],
};

const id = (n: number) => n.toString(16).padStart(64, "0");
const ALICE = id(0xa1);
const BOB = id(0xb0);

/** stdin の入力を input に読んでから body を動かす、判定役の代わりのコマンド。 */
const judge = (body: string) => [
  process.execPath,
  "-e",
  `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const input=JSON.parse(s);${body}})`,
];
const GOOD = JSON.stringify({
  assignments: [],
  new_clusters: [{ key: "n1", label: "会場", description: "会場の様子", posts: ["p1", "p2"] }],
  topics: [{ topic: "nostrasia", post: "p1", confidence: 0.9, reason: "語を含む", lane: "" }],
  summary: "会場の話が続いた。",
  meta: { model: "test-model", input_tokens: 1200, output_tokens: 80 },
});
const BAD = JSON.stringify({
  assignments: [{ cluster: "c999", posts: ["p1"] }],
  new_clusters: [],
  topics: [],
  summary: "",
});

let db: Db;
let dir: string;

beforeEach(() => {
  db = openDatabase(":memory:");
  dir = mkdtempSync(join(tmpdir(), "ntd-analyze-"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function add(n: number, pubkey: string, at: number, content: string, tags: string[][] = []) {
  db.prepare(
    `INSERT INTO events (id, pubkey, created_at, kind, content, tags, received_at)
     VALUES (?, ?, ?, 1, ?, ?, 0)`,
  ).run(id(n), pubkey, at, content, JSON.stringify(tags));
}

function options(command: string[], bucketStart = B): AnalyzeOptions {
  return {
    db,
    bucket: { from: bucketStart, until: bucketStart + LEN },
    bucketSeconds: LEN,
    topics: [TOPIC],
    topicVersions: syncTopics(db, [TOPIC], NOW),
    command,
    timeoutMs: 20_000,
    receiptsDir: join(dir, "receipts"),
    now: () => NOW,
  };
}

const count = (table: string) =>
  db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
const bucketRow = (start = B) =>
  db
    .prepare("SELECT status, contract_version, receipt_path FROM buckets WHERE start_at = ?")
    .get(start);
const usage = () =>
  db
    .prepare("SELECT attempt, result, model, input_tokens, detail FROM usage_log ORDER BY id")
    .all();

function seed() {
  add(1, ALICE, B + 10, "Nostrasia 会場ついた");
  add(2, BOB, B + 20, "いいな", [["e", id(1), "", "root"]]);
  add(3, BOB, B + 30, "晩ごはん");
}

describe("analyzeBucket: 確定", () => {
  it("検証を通った結果を、かたまり・話題・要約・レシートとして残す", async () => {
    seed();
    const result = await analyzeBucket(options(judge(`console.log(${JSON.stringify(GOOD)})`)));

    const receiptPath = join(dir, "receipts", `${B}-v3.json`);
    expect(result).toEqual({
      status: "committed",
      posts: 3,
      latePosts: 0,
      attempts: 1,
      newClusters: 1,
      clusteredPosts: 2,
      topicPosts: { nostrasia: 1 },
      receiptPath,
    });
    expect(bucketRow()).toEqual({
      status: "committed",
      contract_version: 3,
      receipt_path: receiptPath,
    });
    expect(
      db
        .prepare(
          "SELECT label, description, first_post_at, last_post_at, post_count, author_count FROM clusters",
        )
        .all(),
    ).toEqual([
      {
        label: "会場",
        description: "会場の様子",
        first_post_at: B + 10,
        last_post_at: B + 20,
        post_count: 2,
        author_count: 2,
      },
    ]);
    expect(
      db.prepare("SELECT event_id, bucket_start FROM cluster_posts ORDER BY event_id").all(),
    ).toEqual([
      { event_id: id(1), bucket_start: B },
      { event_id: id(2), bucket_start: B },
    ]);
    expect(db.prepare("SELECT * FROM topic_posts").all()).toEqual([
      {
        topic_id: "nostrasia",
        event_id: id(1),
        topic_version: 1,
        confidence: 0.9,
        reason: "語を含む",
        bucket_start: B,
        lane: null,
      },
    ]);
    expect(db.prepare("SELECT kind, window_start, window_end, body FROM summaries").all()).toEqual([
      { kind: "bucket", window_start: B, window_end: B + LEN, body: "会場の話が続いた。" },
    ]);
    // かたまりにも話題にも入らなかった投稿も、判定に回したことは残る。
    expect(count("bucket_posts")).toBe(3);
    expect(usage()).toEqual([
      { attempt: 1, result: "ok", model: "test-model", input_tokens: 1200, detail: null },
    ]);
  });

  it("レシートに、入力のハッシュ・番号と ID の対応・出力を残す(本文は入れない)", async () => {
    seed();
    const opts = options(judge(`console.log(${JSON.stringify(GOOD)})`));
    // 解析と同じ入力になるよう、先につながりを抜き出しておく。
    preprocessRange(db, opts.bucket);
    const prepared = prepareBucket(db, opts.bucket, LEN, opts.topics, opts.topicVersions);
    await analyzeBucket(opts);

    const text = readFileSync(join(dir, "receipts", `${B}-v3.json`), "utf8");
    const receipt = JSON.parse(text);
    expect(receipt).toMatchObject({
      contract_version: 3,
      bucket: { start: B, end: B + LEN },
      created_at: NOW,
      judge: {
        command: opts.command,
        attempts: 1,
        rejections: [],
        model: "test-model",
        input_tokens: 1200,
        output_tokens: 80,
      },
      input_sha256: inputHash(prepared),
      posts: { p1: id(1), p2: id(2), p3: id(3) },
      topic_versions: { nostrasia: 1 },
      new_cluster_ids: { n1: 1 },
      output: { summary: "会場の話が続いた。" },
    });
    expect(receipt.output.meta).toBeUndefined();
    expect(text).not.toContain("会場ついた");
    expect(text).not.toContain("晩ごはん");
    expect(readdirSync(join(dir, "receipts"))).toEqual([`${B}-v3.json`]);
  });

  it("判定役が選んだレーンを保存する", async () => {
    seed();
    const lanes = [
      { id: "talk", name: "発表", description: "", default: false, include: [] },
      { id: "venue", name: "ひとこと", description: "", default: true, include: [] },
    ];
    const topic = { ...TOPIC, lanes };
    const output = JSON.stringify({
      assignments: [],
      new_clusters: [],
      topics: [
        { topic: "nostrasia", post: "p1", confidence: 0.9, reason: "", lane: "talk" },
        { topic: "nostrasia", post: "p2", confidence: 0.6, reason: "", lane: "venue" },
      ],
      summary: "",
    });
    const result = await analyzeBucket({
      ...options(judge(`console.log(${JSON.stringify(output)})`)),
      topics: [topic],
      topicVersions: syncTopics(db, [topic], NOW),
    });

    expect(result.status).toBe("committed");
    expect(db.prepare("SELECT event_id, lane FROM topic_posts ORDER BY event_id").all()).toEqual([
      { event_id: id(1), lane: "talk" },
      { event_id: id(2), lane: "venue" },
    ]);
    // レーンを足したので、話題の定義は版 2 になっている。
    expect(db.prepare("SELECT DISTINCT topic_version FROM topic_posts").pluck().all()).toEqual([2]);
  });

  it("規則の判定役をコマンドとして通しても確定できる", async () => {
    seed();
    const result = await analyzeBucket(options(ruleJudgeCommand()));
    expect(result).toMatchObject({
      status: "committed",
      posts: 3,
      attempts: 1,
      newClusters: 1,
      clusteredPosts: 2,
      topicPosts: { nostrasia: 2 },
    });
    expect(
      db.prepare("SELECT event_id, confidence FROM topic_posts ORDER BY event_id").all(),
    ).toEqual([
      { event_id: id(1), confidence: 0.9 },
      { event_id: id(2), confidence: 0.5 },
    ]);
  });

  it("投稿のない区間は、判定役を呼ばずに「該当なし」で確定する", async () => {
    const result = await analyzeBucket(options(["/nonexistent/judge-command"]));
    expect(result).toMatchObject({ status: "committed", posts: 0, attempts: 0 });
    expect(bucketRow()).toMatchObject({ status: "committed" });
    expect(count("usage_log")).toBe(0);
    expect(
      JSON.parse(readFileSync(join(dir, "receipts", `${B}-v3.json`), "utf8")).judge,
    ).toBeNull();
  });

  it("確定した区間は 2 度解析しない", async () => {
    seed();
    await analyzeBucket(options(judge(`console.log(${JSON.stringify(GOOD)})`)));
    const again = await analyzeBucket(options(["/nonexistent/judge-command"]));
    expect(again).toEqual({ status: "skipped", reason: "committed" });
    expect(count("usage_log")).toBe(1);
  });

  it("確定済みの区間に後から届いた投稿は、次の区間の入力に late として混ざる", async () => {
    seed();
    await analyzeBucket(options(ruleJudgeCommand()));
    add(4, ALICE, B + 40, "遅れて届いた nostrasia の話");
    add(5, ALICE, B + LEN + 10, "次の区間の投稿");

    const echoLate = judge(
      'console.log(JSON.stringify({assignments:[],new_clusters:[],topics:[],summary:input.posts.map(p=>p.no+":"+p.late).join(",")}))',
    );
    const result = await analyzeBucket(options(echoLate, B + LEN));

    expect(result).toMatchObject({ status: "committed", posts: 2, latePosts: 1 });
    expect(
      db
        .prepare("SELECT body FROM summaries WHERE window_start = ?")
        .pluck()
        .get(B + LEN),
    ).toBe("p1:true,p2:false");
    expect(
      db.prepare("SELECT bucket_start FROM bucket_posts WHERE event_id = ?").pluck().get(id(4)),
    ).toBe(B + LEN);
  });
});

describe("analyzeBucket: 不採用とやり直し", () => {
  it("検証を通らなければ、理由を添えて 1 回だけやり直す", async () => {
    seed();
    const command = judge(
      `console.log(input.previous_rejection ? ${JSON.stringify(GOOD)} : ${JSON.stringify(BAD)})`,
    );
    const result = await analyzeBucket(options(command));

    expect(result).toMatchObject({ status: "committed", attempts: 2, clusteredPosts: 2 });
    expect(usage()).toEqual([
      {
        attempt: 1,
        result: "rejected",
        model: null,
        input_tokens: null,
        detail: "渡していないかたまり c999 が入っている",
      },
      { attempt: 2, result: "ok", model: "test-model", input_tokens: 1200, detail: null },
    ]);
    const receipt = JSON.parse(readFileSync(join(dir, "receipts", `${B}-v3.json`), "utf8"));
    expect(receipt.judge).toMatchObject({
      attempts: 2,
      rejections: [["渡していないかたまり c999 が入っている"]],
    });
  });

  it("やり直しの入力には、前の不採用の理由が入る", async () => {
    seed();
    const command = judge(
      `if (!input.previous_rejection) { console.log("壊れた出力"); return; }
       console.log(JSON.stringify({assignments:[],new_clusters:[],topics:[],summary:input.previous_rejection.join("|").slice(0,150)}))`,
    );
    await analyzeBucket(options(command));
    expect(db.prepare("SELECT body FROM summaries").pluck().get()).toMatch(/^JSON として読めない/);
  });

  it("やり直しても通らなければ、何も保存せずに未解析として残す", async () => {
    seed();
    const result = await analyzeBucket(options(judge(`console.log(${JSON.stringify(BAD)})`)));

    expect(result).toEqual({
      status: "rejected",
      posts: 3,
      reasons: ["渡していないかたまり c999 が入っている"],
    });
    expect(bucketRow()).toEqual({ status: "rejected", contract_version: null, receipt_path: null });
    for (const table of ["clusters", "cluster_posts", "topic_posts", "summaries", "bucket_posts"]) {
      expect(count(table), table).toBe(0);
    }
    expect(usage().map((row) => (row as { result: string }).result)).toEqual([
      "rejected",
      "rejected",
    ]);
    expect(existsSync(join(dir, "receipts"))).toBe(false);
    // 明示のやり直しをするまで、もう一度は呼ばない。
    expect(await analyzeBucket(options(["/nonexistent/judge-command"]))).toEqual({
      status: "skipped",
      reason: "rejected",
    });
  });

  it("通る部分があっても、一部だけ保存することはない", async () => {
    seed();
    const half = JSON.stringify({
      assignments: [],
      new_clusters: [{ key: "n1", label: "会場", description: "会場の様子", posts: ["p1", "p2"] }],
      topics: [{ topic: "nostrasia", post: "p99", confidence: 0.9, reason: "", lane: "" }],
      summary: "",
    });
    const result = await analyzeBucket(options(judge(`console.log(${JSON.stringify(half)})`)));
    expect(result.status).toBe("rejected");
    expect(count("clusters")).toBe(0);
    expect(count("cluster_posts")).toBe(0);
  });
});

describe("analyzeBucket: 判定役を動かせなかったとき", () => {
  it.each([
    [
      "終了コードが 0 でない",
      judge('console.error("authentication required");process.exitCode=1'),
      /^終了コード 1: authentication required$/,
    ],
    ["起動できない", ["/nonexistent/judge-command"], /^起動できなかった/],
  ])("%s ときは、やり直さずに止め、区間を pending に戻す", async (_name, command, detail) => {
    seed();
    const result = await analyzeBucket(options(command));

    expect(result).toMatchObject({ status: "failed", posts: 3 });
    expect((result as { detail: string }).detail).toMatch(detail);
    expect(bucketRow()).toMatchObject({ status: "pending" });
    expect(usage().map((row) => (row as { result: string }).result)).toEqual(["failed"]);
    expect(count("bucket_posts")).toBe(0);
  });

  it("時間内に終わらないときも同じ", async () => {
    seed();
    const result = await analyzeBucket({
      ...options(judge("setTimeout(()=>{},60000)")),
      timeoutMs: 300,
    });
    expect(result).toMatchObject({ status: "failed", detail: "300 ms 以内に終わらなかった" });
    expect(bucketRow()).toMatchObject({ status: "pending" });
  });

  it("pending に戻った区間は、次の回にもう一度解析できる", async () => {
    seed();
    await analyzeBucket(options(["/nonexistent/judge-command"]));
    const result = await analyzeBucket(options(judge(`console.log(${JSON.stringify(GOOD)})`)));
    expect(result.status).toBe("committed");
  });
});

describe("commitBucket", () => {
  it("途中で失敗したら、何も残らない", () => {
    seed();
    const versions = syncTopics(db, [TOPIC], NOW);
    const prepared = prepareBucket(db, { from: B, until: B + LEN }, LEN, [TOPIC], versions);
    const output = JSON.parse(GOOD);
    delete output.meta;
    // レシートを置く場所をファイルにしておき、書き込みを失敗させる。
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "");

    expect(() => commitBucket(db, prepared, output, null, blocked, NOW)).toThrow();
    for (const table of [
      "buckets",
      "clusters",
      "cluster_posts",
      "topic_posts",
      "summaries",
      "bucket_posts",
    ]) {
      expect(count(table), table).toBe(0);
    }
  });

  it("すでに確定している区間には書かない", () => {
    seed();
    const versions = syncTopics(db, [TOPIC], NOW);
    const prepared = prepareBucket(db, { from: B, until: B + LEN }, LEN, [TOPIC], versions);
    const output = JSON.parse(GOOD);
    delete output.meta;
    commitBucket(db, prepared, output, null, join(dir, "receipts"), NOW);

    expect(() => commitBucket(db, prepared, output, null, join(dir, "receipts"), NOW)).toThrow(
      /すでに確定している/,
    );
    expect(count("clusters")).toBe(1);
  });
});
