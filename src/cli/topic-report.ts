import type { TopicReport } from "../topics/topic-report.js";
import { formatTime } from "./collect-report.js";

const KIND_LABEL = { direct: "語", connected: "つながり", repost: "リポスト" } as const;

/**
 * 他人が書いた本文を、端末に 1 行で出せる形にする。
 * 改行と制御文字(端末の表示を操作する文字を含む)を空白にし、max 文字で切る。
 */
export function oneLine(text: string, max: number): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を落とすための指定
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();
  const chars = [...flat];
  return chars.length <= max ? flat : `${chars.slice(0, max).join("")}…`;
}

function percent(part: number, whole: number): string {
  return whole === 0 ? "0.0%" : `${((part / whole) * 100).toFixed(1)}%`;
}

export interface RenderOptions {
  readonly timeZone?: string;
  /** 当たった投稿を 1 件 1 行で並べる。 */
  readonly list?: boolean;
  /** 上位として出す件数(人、URL、ハッシュタグ)。既定は 10。 */
  readonly top?: number;
}

/** 話題の判定結果を、コンソールに出す文章にする。 */
export function renderTopicReport(report: TopicReport, options: RenderOptions = {}): string {
  const { timeZone } = options;
  const top = options.top ?? 10;
  const { topic, total, direct, connected, matched, reposts } = report;
  const lines: string[] = [];

  lines.push(`話題: ${topic.name}(${topic.id})`);
  lines.push(
    `期間: ${formatTime(report.range.from, timeZone)}〜${formatTime(report.range.until, timeZone)}(投稿の時刻で数える)`,
  );
  lines.push(
    "判定: 規則(手がかりの語と、返信・引用のつながり)。語を使わずにこの話題を話している投稿は拾えない",
  );
  lines.push(`手がかりの語: ${topic.include.join("、")}`);
  if (topic.exclude.length > 0) lines.push(`除外の語: ${topic.exclude.join("、")}`);

  lines.push("");
  lines.push(`期間内の投稿(kind 1): ${total.posts} 件、投稿者 ${total.authors} 人`);
  lines.push(
    `  語を含む投稿:         ${direct.posts} 件(${direct.authors} 人)  全体の ${percent(direct.posts, total.posts)}`,
  );
  lines.push(`  つながりで拾った投稿: ${connected.posts} 件(${connected.authors} 人)`);
  lines.push(
    `  合わせて:             ${matched.posts} 件(${matched.authors} 人)  全体の ${percent(matched.posts, total.posts)}、投稿者の ${percent(matched.authors, total.authors)}`,
  );
  lines.push(`  語を含む投稿のリポスト(kind 6 / 16): ${reposts.posts} 件(${reposts.authors} 人)`);

  lines.push("");
  lines.push("語ごとの投稿数(1 つの投稿が複数の語を含むことがある)");
  for (const { term, posts } of report.terms) lines.push(`  ${term}: ${posts} 件`);

  lines.push("");
  lines.push("1 時間ごと(当たった投稿 / 全体)");
  const peak = Math.max(1, ...report.hours.map((hour) => hour.matched));
  for (const hour of report.hours) {
    const label = formatTime(hour.start, timeZone).slice(0, 8);
    const bar = "#".repeat(Math.round((hour.matched / peak) * 30));
    lines.push(
      `  ${label}時  ${String(hour.matched).padStart(4)} / ${String(hour.total).padStart(4)}  ${bar}`.trimEnd(),
    );
  }

  lines.push("");
  lines.push(
    `当たった投稿を書いた人(${report.authors.length} 人のうち上位 ${top}。公開鍵の先頭 8 桁)`,
  );
  for (const author of report.authors.slice(0, top)) {
    lines.push(`  ${author.pubkey.slice(0, 8)}  ${author.posts} 件`);
  }

  lines.push("");
  lines.push(`当たった投稿のハッシュタグ(上位 ${top})`);
  for (const row of report.hashtags.slice(0, top)) {
    lines.push(`  #${oneLine(row.target, 40)}  ${row.posts} 件`);
  }
  lines.push("");
  lines.push(`当たった投稿の URL(上位 ${top})`);
  for (const row of report.urls.slice(0, top)) {
    lines.push(`  ${oneLine(row.target, 100)}  ${row.posts} 件`);
  }

  lines.push("");
  const buckets = report.coverage[0];
  const bucketCount =
    buckets === undefined ? 0 : buckets.complete + buckets.partial + buckets.missing;
  lines.push(`取得状況(期間にかかる区間 ${bucketCount} 個のうち、取れている数)`);
  if (report.coverage.length === 0) lines.push("  まだどのリレーからも取っていない");
  for (const relay of report.coverage) {
    const host = relay.relayUrl.replace(/^wss?:\/\//, "");
    const rest =
      relay.partial + relay.missing === 0
        ? ""
        : `(途中まで ${relay.partial} 個、取れていない ${relay.missing} 個)`;
    lines.push(`  ${host}: ${relay.complete} 個${rest}`);
  }

  if (options.list === true) {
    lines.push("");
    lines.push("当たった投稿(古い順。時刻、当たり方、公開鍵の先頭 8 桁、本文の先頭)");
    for (const post of report.posts) {
      lines.push(
        `  ${formatTime(post.createdAt, timeZone)}  [${KIND_LABEL[post.kind]}] ${post.pubkey.slice(0, 8)}  ${oneLine(post.content, 100)}`,
      );
    }
  }
  return lines.join("\n");
}
