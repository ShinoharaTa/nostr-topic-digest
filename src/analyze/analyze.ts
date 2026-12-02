import type { Range } from "../collect/coverage.js";
import type { TopicConfig } from "../config.js";
import type { Db } from "../db/database.js";
import { preprocessRange } from "../preprocess/preprocess.js";
import { commitBucket } from "./commit.js";
import { type BucketInput, type JudgeMeta, validateOutput } from "./contract.js";
import { type JudgeRun, runJudge } from "./judge.js";
import { prepareBucket } from "./prepare.js";

export interface AnalyzeOptions {
  readonly db: Db;
  /** 解析する区間(from 以上 until 未満)。 */
  readonly bucket: Range;
  readonly bucketSeconds: number;
  readonly topics: readonly TopicConfig[];
  /** syncTopics の結果。 */
  readonly topicVersions: ReadonlyMap<string, number>;
  /** 判定役のコマンド(stdin に JSON、stdout に JSON)。 */
  readonly command: readonly string[];
  readonly timeoutMs: number;
  /** レシートを置くディレクトリ。 */
  readonly receiptsDir: string;
  /** いまの時刻(秒)を返す。 */
  readonly now: () => number;
}

/**
 * 1 区間の結果。
 * committed = 確定した。rejected = やり直しても検証を通らなかった(未解析のまま残る)。
 * failed = 判定役を動かせなかった(区間は pending に戻る。次の回にもう一度試せる)。
 * skipped = すでに確定しているか、不採用で止まっている。
 */
export type BucketResult =
  | { readonly status: "skipped"; readonly reason: "committed" | "rejected" }
  | {
      readonly status: "committed";
      readonly posts: number;
      readonly latePosts: number;
      /** 判定役を呼んだ回数。投稿がなくて呼ばなかったときは 0。 */
      readonly attempts: number;
      readonly newClusters: number;
      readonly clusteredPosts: number;
      readonly topicPosts: Readonly<Record<string, number>>;
      readonly receiptPath: string;
    }
  | { readonly status: "rejected"; readonly posts: number; readonly reasons: readonly string[] }
  | { readonly status: "failed"; readonly posts: number; readonly detail: string };

function failureOf(run: JudgeRun, timeoutMs: number): string | undefined {
  if (run.error !== undefined) return run.error;
  if (run.timedOut) return `${timeoutMs} ms 以内に終わらなかった`;
  if (run.exitCode !== 0) {
    const stderr = run.stderr.replace(/\s+/g, " ").trim().slice(0, 300);
    return `終了コード ${run.exitCode}${stderr === "" ? "" : `: ${stderr}`}`;
  }
  return undefined;
}

/**
 * 1 区間を解析する。入力を組み立て、判定役を呼び、検証を通ったら確定する(design.md 4.4〜4.5 節)。
 * 検証を通らなかったら、理由を添えて 1 回だけやり直す。一部だけ保存することはない。
 */
export async function analyzeBucket(options: AnalyzeOptions): Promise<BucketResult> {
  const { db, bucket, command } = options;
  const existing = db
    .prepare("SELECT status FROM buckets WHERE start_at = ?")
    .pluck()
    .get(bucket.from) as string | undefined;
  if (existing === "committed" || existing === "rejected") {
    return { status: "skipped", reason: existing };
  }

  // 取り込み時につながりを抜き出していない投稿(古い版で取り込んだもの)に備える。
  preprocessRange(db, bucket);
  const prepared = prepareBucket(
    db,
    bucket,
    options.bucketSeconds,
    options.topics,
    options.topicVersions,
  );
  const posts = prepared.input.posts.length;
  const latePosts = prepared.input.posts.filter((post) => post.late).length;
  const setStatus = (status: "prepared" | "pending" | "rejected") =>
    db
      .prepare(
        `INSERT INTO buckets (start_at, end_at, status, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (start_at) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(bucket.from, bucket.until, status, options.now());

  if (posts === 0) {
    // 投稿がなければ判定役を呼ばない。「該当なし」として確定する。
    const empty = { assignments: [], new_clusters: [], topics: [], summary: "" };
    const result = commitBucket(db, prepared, empty, null, options.receiptsDir, options.now());
    return {
      status: "committed",
      posts,
      latePosts,
      attempts: 0,
      newClusters: 0,
      clusteredPosts: 0,
      topicPosts: {},
      receiptPath: result.receiptPath,
    };
  }

  setStatus("prepared");
  const log = db.prepare(
    `INSERT INTO usage_log (called_at, bucket_start, command, model, attempt, input_tokens,
       output_tokens, thinking_tokens, cache_read_tokens, duration_ms, result, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const record = (
    attempt: number,
    run: JudgeRun,
    result: "ok" | "rejected" | "failed",
    meta: JudgeMeta,
    detail: string | null,
  ) =>
    log.run(
      options.now(),
      bucket.from,
      JSON.stringify(command),
      meta.model ?? null,
      attempt,
      meta.input_tokens ?? null,
      meta.output_tokens ?? null,
      meta.thinking_tokens ?? null,
      meta.cache_read_tokens ?? null,
      run.durationMs,
      result,
      detail,
    );

  const rejections: (readonly string[])[] = [];
  for (const attempt of [1, 2]) {
    const input: BucketInput =
      attempt === 1
        ? prepared.input
        : { ...prepared.input, previous_rejection: rejections.at(-1) ?? [] };
    const run = await runJudge(command, JSON.stringify(input), options.timeoutMs);

    const failure = failureOf(run, options.timeoutMs);
    if (failure !== undefined) {
      record(attempt, run, "failed", {}, failure);
      setStatus("pending");
      return { status: "failed", posts, detail: failure };
    }

    const validation = validateOutput(prepared.input, run.stdout);
    if (!validation.ok) {
      record(attempt, run, "rejected", {}, validation.reasons.join(" / "));
      rejections.push(validation.reasons);
      continue;
    }

    const result = commitBucket(
      db,
      prepared,
      validation.output,
      { command, attempts: attempt, rejections, meta: validation.meta, durationMs: run.durationMs },
      options.receiptsDir,
      options.now(),
    );
    record(attempt, run, "ok", validation.meta, null);
    return {
      status: "committed",
      posts,
      latePosts,
      attempts: attempt,
      newClusters: result.newClusterIds.size,
      clusteredPosts: result.clusteredPosts,
      topicPosts: Object.fromEntries(result.topicPosts),
      receiptPath: result.receiptPath,
    };
  }

  setStatus("rejected");
  return { status: "rejected", posts, reasons: rejections.at(-1) ?? [] };
}
