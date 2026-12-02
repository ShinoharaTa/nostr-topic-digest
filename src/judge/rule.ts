/**
 * 規則だけで判定する、偽の判定役。テストと、agy が使えるまでのつなぎに使う。
 *
 * - かたまり: 同じスレッドの投稿をまとめる。残りは、同じハッシュタグの投稿をまとめる。
 * - 話題: 手がかりの語を含む投稿と、それに返信でつながる投稿を当てる。
 *   レーンは、レーンの手がかりの語を含む最初のものにする。どれも含まなければ、
 *   どれにも合わない投稿を入れるレーンにする(意味では選べない)。
 * - 要約: 件数を並べるだけ。
 *
 * 文章の意味は見ていない。語を使わずにその話題を話している投稿は拾えない。
 */
import {
  type BucketInput,
  type BucketOutput,
  type InputPost,
  LIMITS,
} from "../analyze/contract.js";
import { laneByTerms, type MatchPost, matchTopic } from "../topics/rule-match.js";

/** 語を含む投稿に付ける確からしさと、つながりだけで拾った投稿に付ける確からしさ(決めうちの値)。 */
export const DIRECT_CONFIDENCE = 0.9;
export const CONNECTED_CONFIDENCE = 0.5;

function flat(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を落とすための指定
  return text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();
}

/** max 文字に収める。切ったときは末尾を「…」にする。 */
function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

export function ruleJudge(input: BucketInput): BucketOutput {
  const known = new Set(input.clusters.map((cluster) => cluster.id));
  const existing = new Map<string, string[]>();
  const created: { key: string; label: string; description: string; posts: string[] }[] = [];
  const placed = new Set<string>();
  const toExisting = (cluster: string, post: InputPost) => {
    existing.set(cluster, [...(existing.get(cluster) ?? []), post.no]);
    placed.add(post.no);
  };
  const create = (label: string, description: string, posts: readonly InputPost[]) => {
    created.push({
      key: `n${created.length + 1}`,
      label: cut(label, LIMITS.label_chars),
      description: cut(description, LIMITS.description_chars),
      posts: posts.map((post) => post.no),
    });
    for (const post of posts) placed.add(post.no);
  };

  // 1. スレッド。返信先がすでにかたまりに入っていれば、そこへ足す。
  const threads = new Map<string, InputPost[]>();
  for (const post of input.posts) {
    if (post.thread !== null) threads.set(post.thread, [...(threads.get(post.thread) ?? []), post]);
  }
  const hintOf = (post: InputPost) =>
    post.cluster_hint !== null && known.has(post.cluster_hint) ? post.cluster_hint : undefined;
  for (const post of input.posts) {
    const members = post.thread === null ? [post] : (threads.get(post.thread) ?? [post]);
    const hint = hintOf(post) ?? members.map(hintOf).find((id) => id !== undefined);
    if (hint !== undefined) toExisting(hint, post);
  }
  for (const members of threads.values()) {
    const rest = members.filter((post) => !placed.has(post.no));
    if (rest.length < 2) continue;
    const opening = flat(rest[0]?.text ?? "");
    create(
      opening === "" ? "スレッド" : opening,
      `${rest.length} 件のやり取り。始まりは「${cut(opening, 80)}」`,
      rest,
    );
  }

  // 2. ハッシュタグ。まだ入っていない投稿を、最初のハッシュタグでまとめる。
  const byTag = new Map<string, InputPost[]>();
  for (const post of input.posts) {
    const [tag] = post.hashtags;
    if (placed.has(post.no) || tag === undefined) continue;
    byTag.set(tag, [...(byTag.get(tag) ?? []), post]);
  }
  for (const [tag, members] of byTag) {
    if (members.length < 2) continue;
    const label = cut(`#${flat(tag)}`, LIMITS.label_chars);
    const same = input.clusters.find((cluster) => cluster.label === label);
    if (same !== undefined) {
      for (const post of members) toExisting(same.id, post);
    } else {
      create(label, `ハッシュタグ #${flat(tag)} の付いた投稿`, members);
    }
  }

  // 3. 話題。
  const matchPosts: MatchPost[] = input.posts.map((post) => ({
    id: post.no,
    kind: 1,
    content: post.text,
    quotes: post.quotes,
    hashtags: post.hashtags,
    ...(post.reply_to === null ? {} : { reply: post.reply_to }),
  }));
  const topics: {
    topic: string;
    post: string;
    confidence: number;
    reason: string;
    lane: string;
  }[] = [];
  for (const topic of input.topics) {
    if (topic.include.length === 0) continue;
    const fallback =
      (topic.lanes.find((candidate) => candidate.default) ?? topic.lanes[0])?.id ?? "";
    const laneOf = (post: InputPost) => laneByTerms(topic.lanes, post.text)?.lane ?? fallback;
    const matches = matchTopic(topic, matchPosts);
    for (const post of input.posts) {
      const match = matches.get(post.no);
      if (match !== undefined) {
        topics.push({
          topic: topic.id,
          post: post.no,
          confidence: match.kind === "direct" ? DIRECT_CONFIDENCE : CONNECTED_CONFIDENCE,
          reason: cut(match.reason, LIMITS.reason_chars),
          lane: laneOf(post),
        });
      } else if (post.parent_topics.includes(topic.id)) {
        topics.push({
          topic: topic.id,
          post: post.no,
          confidence: CONNECTED_CONFIDENCE,
          reason: "すでに当たっている投稿への返信・引用",
          lane: laneOf(post),
        });
      }
    }
  }

  // 4. 要約。件数だけ。
  const parts = [
    `投稿 ${input.posts.length} 件、${new Set(input.posts.map((post) => post.author)).size} 人。`,
  ];
  const clusterCount = existing.size + created.length;
  if (clusterCount > 0)
    parts.push(`かたまり ${clusterCount} 個(うち新しいもの ${created.length} 個)。`);
  for (const topic of input.topics) {
    const count = topics.filter((match) => match.topic === topic.id).length;
    if (count > 0) parts.push(`${flat(topic.name)}に当たる投稿 ${count} 件。`);
  }

  return {
    assignments: [...existing].map(([cluster, posts]) => ({ cluster, posts })),
    new_clusters: created,
    topics,
    summary: input.posts.length === 0 ? "" : cut(parts.join(""), LIMITS.summary_chars),
  };
}
