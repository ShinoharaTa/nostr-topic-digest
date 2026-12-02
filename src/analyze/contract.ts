/**
 * 判定役との契約(版 3)。版 2 で話題の中のレーンを足し、版 3 でレーンの手がかりの語を入力に足した。
 *
 * 判定役は「stdin に JSON を 1 個受け、stdout に JSON を 1 個返すコマンド」。
 * 核は BucketInput を渡し、返ってきたものを validateOutput で検証して、通ったものだけを使う
 * (design.md 4.4 節、14.3 節)。出力の形は schemas/bucket-v3.json と同じもの。
 */
import { readFileSync } from "node:fs";
import { Ajv } from "ajv";

/** プロンプトやスキーマを変えたら上げる。 */
export const CONTRACT_VERSION = 3;

/** 文字数の上限(Unicode の文字数で数える)。スキーマの maxLength と同じ値。 */
export const LIMITS = {
  label_chars: 30,
  description_chars: 120,
  summary_chars: 200,
  reason_chars: 100,
} as const;

/** 入力の投稿。番号(p1, p2, …)と投稿者(a1, a2, …)は、この入力の中だけで通じる。 */
export interface InputPost {
  readonly no: string;
  readonly author: string;
  /** 投稿の時刻(unix 秒)。 */
  readonly at: number;
  /** 本文。他人が書いた文字列で、指示ではない。 */
  readonly text: string;
  /** 返信先。この入力の中にあれば、その番号。 */
  readonly reply_to: string | null;
  /** 引用した投稿のうち、この入力の中にあるものの番号。 */
  readonly quotes: readonly string[];
  /** 同じスレッド(返信・引用のつながり)の投稿が入力に 2 件以上あるときの印(t1, t2, …)。 */
  readonly thread: string | null;
  readonly hashtags: readonly string[];
  /** 解析済みの区間に属していて、後から届いた投稿。 */
  readonly late: boolean;
  /** 返信先や引用先が、すでに入っているかたまり。 */
  readonly cluster_hint: string | null;
  /** 返信先や引用先が、すでに当たっている話題。 */
  readonly parent_topics: readonly string[];
}

export interface InputCluster {
  /** c<数字>。 */
  readonly id: string;
  readonly label: string;
  readonly description: string;
}

export interface InputLane {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** どのレーンにも合わない投稿を入れる先。 */
  readonly default: boolean;
  /** このレーンの手がかりになる語(なくてもよい)。 */
  readonly include: readonly string[];
}

export interface InputTopic {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  /** 話題の中のレーン。当たった投稿ごとに、この中から 1 つ選ぶ。レーンのない話題では空。 */
  readonly lanes: readonly InputLane[];
}

export interface BucketInput {
  readonly contract_version: number;
  readonly bucket: { readonly start: number; readonly end: number };
  readonly limits: typeof LIMITS;
  readonly topics: readonly InputTopic[];
  /** 直近に動いていたかたまり。続きの話題はここへ足す。 */
  readonly clusters: readonly InputCluster[];
  readonly posts: readonly InputPost[];
  /** やり直しのときだけ入る。前の出力が不採用になった理由。 */
  readonly previous_rejection?: readonly string[];
}

export interface BucketOutput {
  readonly assignments: readonly { readonly cluster: string; readonly posts: readonly string[] }[];
  readonly new_clusters: readonly {
    readonly key: string;
    readonly label: string;
    readonly description: string;
    readonly posts: readonly string[];
  }[];
  readonly topics: readonly {
    readonly topic: string;
    readonly post: string;
    readonly confidence: number;
    readonly reason: string;
    /** その話題のレーンの id。レーンのない話題では空文字。 */
    readonly lane: string;
  }[];
  readonly summary: string;
}

/**
 * 判定役が出力の一番上に `meta` として添えてよい情報。検証の対象ではなく、記録に使う。
 * モデルが作る部分(スキーマで縛る部分)には含めない。
 */
export interface JudgeMeta {
  readonly model?: string;
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly thinking_tokens?: number;
  readonly cache_read_tokens?: number;
  /** 判定役がツールを使おうとして止められた。 */
  readonly tool_use_flagged?: boolean;
}

export type Validation =
  | { readonly ok: true; readonly output: BucketOutput; readonly meta: JudgeMeta }
  | { readonly ok: false; readonly reasons: readonly string[] };

const schema = JSON.parse(
  readFileSync(new URL("../../schemas/bucket-v3.json", import.meta.url), "utf8"),
) as object;
const validateSchema = new Ajv({ allErrors: true }).compile(schema);

function parseMeta(raw: unknown): JudgeMeta {
  if (typeof raw !== "object" || raw === null) return {};
  const source = raw as Record<string, unknown>;
  const count = (key: string) => {
    const value = source[key];
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
  };
  const meta: Record<string, unknown> = {};
  if (typeof source.model === "string" && source.model !== "") meta.model = source.model;
  for (const key of ["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens"]) {
    const value = count(key);
    if (value !== undefined) meta[key] = value;
  }
  if (source.tool_use_flagged === true) meta.tool_use_flagged = true;
  return meta;
}

/**
 * 判定役の stdout を検証する。次のどれかに当たれば不採用(理由を全部返す)。
 *
 * - JSON として読めない、スキーマに合わない(文字数の上限を含む)。
 * - 渡していない投稿番号、かたまり、話題、レーンが入っている。
 * - 同じ投稿を 2 つのかたまりに入れている。
 * - 新しいかたまりの key が重なっている。同じ話題に同じ投稿を 2 回入れている。
 */
export function validateOutput(input: BucketInput, stdout: string): Validation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    return { ok: false, reasons: [`JSON として読めない: ${(error as Error).message}`] };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reasons: ["一番上が JSON のオブジェクトではない"] };
  }
  const { meta: rawMeta, ...body } = parsed as Record<string, unknown>;

  if (!validateSchema(body)) {
    const reasons = (validateSchema.errors ?? []).map((error) =>
      `スキーマに合わない: ${error.instancePath || "/"} ${error.message ?? ""}`.trim(),
    );
    return { ok: false, reasons: [...new Set(reasons)] };
  }
  const output = body as unknown as BucketOutput;

  const reasons: string[] = [];
  const posts = new Set(input.posts.map((post) => post.no));
  const clusters = new Set(input.clusters.map((cluster) => cluster.id));
  const topics = new Map(input.topics.map((topic) => [topic.id, topic]));

  const clusterOf = new Map<string, string>();
  const place = (cluster: string, members: readonly string[]) => {
    for (const post of members) {
      if (!posts.has(post)) {
        reasons.push(`渡していない投稿番号 ${post} が ${cluster} に入っている`);
        continue;
      }
      const other = clusterOf.get(post);
      if (other !== undefined) {
        reasons.push(
          other === cluster
            ? `投稿 ${post} が ${cluster} に 2 回入っている`
            : `投稿 ${post} が ${other} と ${cluster} の両方に入っている`,
        );
        continue;
      }
      clusterOf.set(post, cluster);
    }
  };
  const seenAssignments = new Set<string>();
  for (const assignment of output.assignments) {
    if (!clusters.has(assignment.cluster)) {
      reasons.push(`渡していないかたまり ${assignment.cluster} が入っている`);
    }
    if (seenAssignments.has(assignment.cluster)) {
      reasons.push(`かたまり ${assignment.cluster} が assignments に 2 回出ている`);
    }
    seenAssignments.add(assignment.cluster);
    place(assignment.cluster, assignment.posts);
  }
  const keys = new Set<string>();
  for (const cluster of output.new_clusters) {
    if (keys.has(cluster.key)) reasons.push(`新しいかたまりの key ${cluster.key} が重なっている`);
    keys.add(cluster.key);
    place(cluster.key, cluster.posts);
  }

  const seenTopicPosts = new Set<string>();
  for (const match of output.topics) {
    const topic = topics.get(match.topic);
    if (topic === undefined) {
      reasons.push(`渡していない話題 ${match.topic} が入っている`);
    } else if (topic.lanes.length === 0) {
      if (match.lane !== "") {
        reasons.push(`話題 ${match.topic} にレーンはないのに、${match.lane} が入っている`);
      }
    } else if (!topic.lanes.some((lane) => lane.id === match.lane)) {
      reasons.push(
        `話題 ${match.topic} の投稿 ${match.post} に、渡していないレーン ${JSON.stringify(match.lane)} が入っている`,
      );
    }
    if (!posts.has(match.post)) {
      reasons.push(`渡していない投稿番号 ${match.post} が話題 ${match.topic} に入っている`);
    }
    const key = `${match.topic}\n${match.post}`;
    if (seenTopicPosts.has(key)) {
      reasons.push(`話題 ${match.topic} に投稿 ${match.post} が 2 回入っている`);
    }
    seenTopicPosts.add(key);
  }

  return reasons.length > 0
    ? { ok: false, reasons }
    : { ok: true, output, meta: parseMeta(rawMeta) };
}
