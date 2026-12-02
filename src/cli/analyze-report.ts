import type { BucketResult } from "../analyze/analyze.js";
import type { Range } from "../collect/coverage.js";
import { formatTime } from "./collect-report.js";

/** 1 区間の解析結果を、コンソールに出す 1 行にする。 */
export function describeResult(bucket: Range, result: BucketResult, timeZone?: string): string {
  const span = `${formatTime(bucket.from, timeZone)}〜${formatTime(bucket.until, timeZone).slice(6)}`;
  switch (result.status) {
    case "skipped":
      return `  ${span}  ${result.reason === "committed" ? "確定済みなので飛ばした" : "不採用で止まっているので飛ばした"}`;
    case "failed":
      return `  ${span}  投稿 ${result.posts} 件  [失敗] ${result.detail}`;
    case "rejected":
      return `  ${span}  投稿 ${result.posts} 件  [不採用] ${result.reasons.join(" / ")}`;
    case "committed": {
      const topics = Object.entries(result.topicPosts)
        .map(([topic, posts]) => `${topic} ${posts} 件`)
        .join("、");
      const late = result.latePosts > 0 ? `(うち遅れて届いたもの ${result.latePosts} 件)` : "";
      const retried = result.attempts === 2 ? "(やり直しで通った)" : "";
      return `  ${span}  投稿 ${result.posts} 件${late} → かたまりに ${result.clusteredPosts} 件(新しいかたまり ${result.newClusters} 個)、話題: ${topics || "なし"}  [確定]${retried}`;
    }
  }
}
