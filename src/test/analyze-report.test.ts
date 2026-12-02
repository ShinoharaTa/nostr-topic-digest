import { describe, expect, it } from "vitest";
import { describeResult } from "../cli/analyze-report.js";

const TZ = "Asia/Tokyo";
const B = 1_800_000_000; // 2027-01-15 17:00:00 JST
const BUCKET = { from: B, until: B + 1800 };

describe("describeResult", () => {
  it("確定した区間は、投稿数・かたまり・話題を出す", () => {
    const committed = {
      status: "committed" as const,
      posts: 120,
      latePosts: 0,
      attempts: 1,
      newClusters: 4,
      clusteredPosts: 30,
      topicPosts: { nostrasia: 12, selfhost: 1 },
      receiptPath: "r.json",
    };
    expect(describeResult(BUCKET, committed, TZ)).toBe(
      "  01/15 17:00:00〜17:30:00  投稿 120 件 → かたまりに 30 件(新しいかたまり 4 個)、話題: nostrasia 12 件、selfhost 1 件  [確定]",
    );
    expect(
      describeResult(BUCKET, { ...committed, latePosts: 3, attempts: 2, topicPosts: {} }, TZ),
    ).toBe(
      "  01/15 17:00:00〜17:30:00  投稿 120 件(うち遅れて届いたもの 3 件) → かたまりに 30 件(新しいかたまり 4 個)、話題: なし  [確定](やり直しで通った)",
    );
  });

  it("不採用、失敗、飛ばした区間は、理由を出す", () => {
    expect(
      describeResult(BUCKET, { status: "rejected", posts: 5, reasons: ["理由 1", "理由 2"] }, TZ),
    ).toBe("  01/15 17:00:00〜17:30:00  投稿 5 件  [不採用] 理由 1 / 理由 2");
    expect(describeResult(BUCKET, { status: "failed", posts: 5, detail: "終了コード 1" }, TZ)).toBe(
      "  01/15 17:00:00〜17:30:00  投稿 5 件  [失敗] 終了コード 1",
    );
    expect(describeResult(BUCKET, { status: "skipped", reason: "committed" }, TZ)).toBe(
      "  01/15 17:00:00〜17:30:00  確定済みなので飛ばした",
    );
    expect(describeResult(BUCKET, { status: "skipped", reason: "rejected" }, TZ)).toBe(
      "  01/15 17:00:00〜17:30:00  不採用で止まっているので飛ばした",
    );
  });
});
