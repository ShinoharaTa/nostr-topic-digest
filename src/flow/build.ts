/**
 * 流れのページに渡すデータを組み立てる(design.md 14 章)。
 * 行の区切り、レーンへの振り分け、1 本に交わる時間への切り替え、上の帯グラフ、絞り込みの数をここで済ませ、
 * テンプレートは並べるだけにする。
 */
import { type BodyPart, cleanName, markParts, splitBody } from "./text.js";

export class FlowInputError extends Error {}

/** 投稿の出どころ。tagged = 話題の語かタグを含む、picked = タグなしで拾った、other = 参加者のほかの投稿。 */
export type FlowKind = "tagged" | "picked" | "other";

export const KIND_NAMES: Readonly<Record<FlowKind, string>> = {
  tagged: "タグ・語あり",
  picked: "タグなしで拾った",
  other: "参加者のほかの投稿",
};

/** 最初から見せる出どころ。other は絞り込みで見せる。 */
const KINDS_SHOWN: readonly FlowKind[] = ["tagged", "picked"];

export interface FlowLaneInput {
  /** 英小文字・数字・ハイフン・下線。 */
  readonly id: string;
  readonly name: string;
  /** #rrggbb。省くと決まった色を順に使う。 */
  readonly color?: string;
  /** 暗い画面での色。省くと color と同じ(color も省いたときは、決まった色の暗い画面用)。 */
  readonly color_dark?: string;
  /** 知らないレーンの投稿を入れる先。 */
  readonly default?: boolean;
}

/** 場面(参加者のあいだで同じ話題が急に増えた時間)。 */
export interface FlowMomentInput {
  /** 最初と最後の投稿の時刻(unix 秒)。 */
  readonly from: number;
  readonly until: number;
  readonly title: string;
  /** 増えた語。 */
  readonly terms?: readonly string[];
  /** 話していた人数。 */
  readonly people?: number;
  /** 当たったタイムテーブルの企画。 */
  readonly planned?: { readonly at: number; readonly title: string } | null;
  /** レーンを 1 本に交わらせるか。 */
  readonly together: boolean;
}

/** タイムテーブルの企画(参考として、予定の時刻に印を出すだけ)。 */
export interface FlowScheduleInput {
  readonly from: number;
  readonly until: number;
  readonly title: string;
}

export interface FlowPostInput {
  /** 投稿の時刻(unix 秒)。 */
  readonly at: number;
  readonly name?: string | null;
  /** 名前が分からないときに、先頭を代わりに出す。 */
  readonly pubkey?: string;
  /** アイコンの URL(http か https)。 */
  readonly avatar?: string | null;
  readonly lane: string;
  /** 本文そのまま。 */
  readonly content: string;
  /** 閲覧注意(NIP-36)。本文も画像も出さない。 */
  readonly warning?: boolean;
  /** ボットの自己申告(NIP-24)。 */
  readonly bot?: boolean;
  /** 出どころ。省くと tagged。 */
  readonly kind?: FlowKind;
  /** 拾った理由。 */
  readonly why?: string;
  /** 本文の中で目立たせる語。 */
  readonly marks?: readonly string[];
}

export interface FlowInput {
  readonly title: string;
  readonly window: { readonly from: number; readonly until: number };
  readonly lanes: readonly FlowLaneInput[];
  readonly moments?: readonly FlowMomentInput[];
  readonly schedule?: readonly FlowScheduleInput[];
  readonly posts: readonly FlowPostInput[];
  /** 1 行の長さ(分)。既定は 10。 */
  readonly row_minutes?: number;
  /** 時刻の表示に使う時間帯。省くと動かしているマシンの時間帯。 */
  readonly time_zone?: string;
  /** 投稿も印もない行を省く(期間の長いページ用)。既定は省かない(静かな時間も並べる)。 */
  readonly skip_empty_rows?: boolean;
  /** 取得状況などの添え書き。 */
  readonly coverage?: string;
  readonly note?: string;
}

export interface FlowPost {
  readonly time: string;
  readonly name: string;
  readonly initial: string;
  readonly avatar: string;
  readonly has_avatar: boolean;
  readonly lane: string;
  readonly lane_name: string;
  readonly color: string;
  readonly color_dark: string;
  /** その行の中での時刻順(1 から)。幅の狭い画面で、レーンをまたいで時刻順に並べるのに使う。 */
  readonly order: number;
  readonly kind: FlowKind;
  readonly why: string;
  readonly has_why: boolean;
  readonly parts: readonly BodyPart[];
  readonly has_text: boolean;
  readonly images: readonly { readonly url: string }[];
  readonly has_images: boolean;
  readonly warning: boolean;
  readonly bot: boolean;
}

export interface FlowMarker {
  /** moment = 交わらなかった場面、planned = タイムテーブルの予定。 */
  readonly is_moment: boolean;
  readonly is_planned: boolean;
  readonly time: string;
  readonly text: string;
}

export interface FlowRow {
  readonly time: string;
  /** 期間が 2 日以上にまたがるとき、日が変わる行(と最初の行)に付ける日付(「11/29(日)」)。それ以外は空。 */
  readonly day: string;
  readonly anchor: string;
  /** 参加者のほかの投稿しかない行。その絞り込みを入れたときだけ出す。 */
  readonly quiet: boolean;
  readonly markers: readonly FlowMarker[];
  readonly has_markers: boolean;
  /** 分かれている時間: レーンごとの投稿。 */
  readonly cells?: readonly {
    readonly lane: string;
    readonly color: string;
    readonly color_dark: string;
    readonly posts: readonly FlowPost[];
  }[];
  /** 交わっている時間: 時刻順の投稿。 */
  readonly posts?: readonly FlowPost[];
}

export interface FlowSegment {
  readonly is_split: boolean;
  readonly is_together: boolean;
  readonly first: boolean;
  readonly last: boolean;
  readonly anchor: string;
  /** 交わっている時間の見出し。 */
  readonly title?: string;
  readonly span?: string;
  readonly people?: number;
  readonly terms?: readonly string[];
  readonly planned?: string;
  readonly rows: readonly FlowRow[];
}

export interface FlowData {
  readonly title: string;
  readonly period: string;
  readonly stats: {
    /** 最初から見せる投稿の数と人数。 */
    readonly posts: number;
    readonly people: number;
    readonly together: number;
    readonly moments: number;
  };
  readonly lanes: readonly {
    readonly id: string;
    readonly name: string;
    readonly color: string;
    readonly color_dark: string;
    readonly count: number;
  }[];
  readonly kinds: readonly {
    readonly id: FlowKind;
    readonly name: string;
    readonly count: number;
    readonly on: boolean;
  }[];
  readonly strip: {
    readonly bars: readonly {
      readonly anchor: string;
      readonly label: string;
      readonly height: number;
      readonly stack: readonly {
        readonly color: string;
        readonly color_dark: string;
        readonly height: number;
      }[];
    }[];
    readonly hours: readonly { readonly left: number; readonly label: string }[];
    /** 日付の境の線(期間が 2 日以上にまたがるとき)。 */
    readonly days: readonly { readonly left: number; readonly day_label: string }[];
    /** 棒 1 本の長さ(分)。 */
    readonly bar_minutes: number;
    readonly moments: readonly {
      readonly left: number;
      readonly width: number;
      readonly anchor: string;
      readonly title: string;
      readonly together: boolean;
      readonly number: number;
      /** 前の番号と近すぎて重なるので、1 段下げて出す。 */
      readonly lower: boolean;
    }[];
    readonly planned: readonly { readonly left: number; readonly title: string }[];
    readonly max: number;
  };
  readonly toc: readonly {
    readonly anchor: string;
    readonly time: string;
    readonly title: string;
    readonly detail: string;
    readonly together: boolean;
    readonly number: number;
  }[];
  readonly has_toc: boolean;
  readonly layout: {
    readonly lane_count: number;
    readonly trunk_column: number;
    readonly trunk_span: number;
  };
  /** レーンから幹へ寄る線(merge)と、幹からレーンへ分かれる線(split)。座標は横 100 × 縦 20。 */
  readonly connectors: readonly {
    readonly lane: string;
    readonly color: string;
    readonly color_dark: string;
    readonly merge: string;
    readonly split: string;
  }[];
  readonly segments: readonly FlowSegment[];
  readonly coverage?: string;
  readonly note?: string;
}

/**
 * 決まった色(明るい画面、暗い画面)。順番も含めて、色覚の違いがあっても隣どうしを見分けられることを確かめてある
 * (dataviz の検査。明るい画面では背景との差が 3:1 に届かない色があるので、レーンの名前を文字でも出す)。
 */
const PALETTE: readonly (readonly [string, string])[] = [
  ["#257de0", "#338ced"],
  ["#f47230", "#e76624"],
  ["#00b894", "#00a888"],
  ["#f2a600", "#d28e05"],
  ["#ee7fac", "#e24d8b"],
  ["#008a17", "#0aac23"],
  ["#6a4ce2", "#9887ef"],
  ["#ec4647", "#eb6263"],
];

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const KINDS: readonly FlowKind[] = ["tagged", "picked", "other"];

function clock(ts: number, timeZone: string | undefined, withDate: boolean): string {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ts * 1000));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const time = `${get("hour")}:${get("minute")}`;
  return withDate ? `${get("month")}/${get("day")} ${time}` : time;
}

/** 「11/29(日)」の形の日付。 */
function dayLabel(ts: number, timeZone: string | undefined): string {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone,
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  }).formatToParts(new Date(ts * 1000));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("month")}/${get("day")}(${get("weekday")})`;
}

/** 帯グラフの棒の数の上限。これを超えるときは、行の長さの倍数に棒をまとめる。 */
const MAX_BARS = 96;
/** 目盛りの間隔の候補(時間)。目盛りが 12 個以下になる、いちばん短いものを使う。 */
const HOUR_STEPS = [1, 2, 3, 4, 6, 12, 24];

function check(input: FlowInput): void {
  const fail = (message: string): never => {
    throw new FlowInputError(message);
  };
  const isTime = (value: unknown) => typeof value === "number" && Number.isInteger(value);
  if (typeof input.title !== "string" || input.title.trim() === "") fail("title に題を書く");
  if (!isTime(input.window?.from) || !isTime(input.window?.until)) {
    fail("window の from と until は unix 時刻(秒)で書く");
  }
  if (input.window.until <= input.window.from) fail("window の until は from より後にする");
  if (!Array.isArray(input.lanes) || input.lanes.length === 0)
    fail("lanes にレーンを 1 本以上書く");
  const ids = new Set<string>();
  for (const lane of input.lanes) {
    // レーンの id は、絞り込みのスタイルシートの中にも書くので、決まった文字だけにする。
    if (typeof lane.id !== "string" || !ID_PATTERN.test(lane.id)) {
      fail("lanes の id は英小文字・数字・ハイフン・下線で書く");
    }
    if (ids.has(lane.id)) fail(`lanes に id ${lane.id} が重複している`);
    ids.add(lane.id);
    if (typeof lane.name !== "string" || lane.name.trim() === "")
      fail(`lanes.${lane.id}.name を書く`);
    for (const color of [lane.color, lane.color_dark]) {
      if (color !== undefined && !COLOR_PATTERN.test(color)) {
        fail(`lanes.${lane.id} の色は #rrggbb の形で書く`);
      }
    }
  }
  if (input.lanes.filter((lane) => lane.default === true).length > 1) {
    fail("default のレーンは 1 本だけにする");
  }
  const minutes = input.row_minutes ?? 10;
  if (!Number.isInteger(minutes) || minutes < 1) fail("row_minutes は 1 以上の整数にする");
  for (const moment of input.moments ?? []) {
    if (!isTime(moment.from) || !isTime(moment.until) || moment.until < moment.from) {
      fail("moments の from と until は unix 時刻(秒)で、until を from 以降にする");
    }
    if (typeof moment.title !== "string" || moment.title.trim() === "")
      fail("moments の title を書く");
  }
  for (const entry of input.schedule ?? []) {
    if (!isTime(entry.from) || !isTime(entry.until) || entry.until <= entry.from) {
      fail("schedule の from と until は unix 時刻(秒)で、until を後にする");
    }
    if (typeof entry.title !== "string" || entry.title.trim() === "")
      fail("schedule の title を書く");
  }
  if (!Array.isArray(input.posts)) fail("posts は投稿の並びで書く");
  for (const post of input.posts) {
    if (!isTime(post.at) || typeof post.lane !== "string" || typeof post.content !== "string") {
      fail("posts の各要素に at(unix 秒)、lane、content を書く");
    }
    if (post.kind !== undefined && !KINDS.includes(post.kind)) {
      fail("posts の kind は tagged / picked / other のどれかにする");
    }
  }
}

const round = (value: number) => Math.round(value * 100) / 100;

/** 交わる時間の表示の範囲。分の頭にそろえ、最後の投稿の 1 分後まで。短すぎるときは 5 分にのばす。 */
function togetherSpan(moment: FlowMomentInput): { from: number; until: number } {
  const from = moment.from - (moment.from % 60);
  let until = moment.until - (moment.until % 60) + 60;
  if (until - from < 300) until = from + 300;
  return { from, until };
}

function plannedText(moment: FlowMomentInput, timeZone: string | undefined): string | undefined {
  if (moment.planned === undefined || moment.planned === null) return undefined;
  const lag = Math.round((moment.from - moment.planned.at) / 60);
  const when = lag >= 1 ? `${lag} 分あと` : lag <= -1 ? `${-lag} 分まえ` : "予定どおり";
  return `予定 ${clock(moment.planned.at, timeZone, false)} ${moment.planned.title.trim()}(${when})`;
}

/**
 * 入力から、テンプレートに渡すデータを組み立てる。
 *
 * - window の外の投稿は載せない。知らないレーンの投稿は default のレーンに入れ、なければ載せない。
 * - together の場面の時間は、レーンを 1 本にまとめる(タイムテーブルでは決めない)。
 * - それ以外の時間は、row_minutes ごとの行にレーンを横に並べる。交わらなかった場面とタイムテーブルの予定は、
 *   その時刻の行に印として出す。
 */
export function buildFlow(input: FlowInput): FlowData {
  check(input);
  const timeZone = input.time_zone;
  const rowSeconds = (input.row_minutes ?? 10) * 60;
  const { from: windowFrom, until: windowUntil } = input.window;
  const length = windowUntil - windowFrom;
  const dayOf = (ts: number) => clock(ts, timeZone, true).slice(0, 5);
  /** 期間が 2 日以上にまたがるか(終わりが翌日の 0:00 ちょうどなら、またがない)。 */
  const multiDay = dayOf(windowFrom) !== dayOf(windowUntil - 1);

  const lanes = input.lanes.map((lane, index) => {
    const [light, dark] = PALETTE[index % PALETTE.length] as readonly [string, string];
    return {
      id: lane.id,
      name: lane.name.trim(),
      color: lane.color ?? light,
      color_dark: lane.color_dark ?? lane.color ?? dark,
    };
  });
  const laneById = new Map(lanes.map((lane) => [lane.id, lane]));
  const fallback = input.lanes.find((lane) => lane.default === true)?.id;

  // 載せる投稿。
  const placed = input.posts
    .map((post, index) => ({
      post,
      index,
      lane: laneById.get(post.lane) ?? laneById.get(fallback ?? ""),
    }))
    .filter(
      (item): item is typeof item & { lane: (typeof lanes)[number] } =>
        item.lane !== undefined && item.post.at >= windowFrom && item.post.at < windowUntil,
    )
    .sort((a, b) => a.post.at - b.post.at || a.index - b.index);

  const toPost = (item: (typeof placed)[number], order: number): FlowPost => {
    const { post, lane } = item;
    const warning = post.warning === true;
    const body = warning ? { parts: [], images: [] } : splitBody(post.content);
    const parts = markParts(body.parts, post.marks ?? []);
    const name = cleanName(post.name, `${(post.pubkey ?? "").slice(0, 8)}…`);
    const avatar =
      typeof post.avatar === "string" && /^https?:\/\/[^\s"'<>]+$/.test(post.avatar)
        ? post.avatar
        : "";
    const why = (post.why ?? "").replace(/\s+/g, " ").trim();
    return {
      time: clock(post.at, timeZone, false),
      name,
      initial: [...name][0] ?? "?",
      avatar,
      has_avatar: avatar !== "",
      lane: lane.id,
      lane_name: lane.name,
      color: lane.color,
      color_dark: lane.color_dark,
      order,
      kind: post.kind ?? "tagged",
      why,
      has_why: why !== "",
      parts,
      has_text: parts.length > 0,
      images: body.images.map((url) => ({ url })),
      has_images: body.images.length > 0,
      warning,
      bot: post.bot === true,
    };
  };

  // 交わる時間(重なるものは 1 つにする)。
  const together: { from: number; until: number; moments: FlowMomentInput[] }[] = [];
  for (const moment of [...(input.moments ?? [])]
    .filter((candidate) => candidate.together)
    .sort((a, b) => a.from - b.from)) {
    const span = togetherSpan(moment);
    const from = Math.max(span.from, windowFrom);
    const until = Math.min(span.until, windowUntil);
    if (until <= from) continue;
    const last = together.at(-1);
    if (last !== undefined && from <= last.until) {
      last.until = Math.max(last.until, until);
      last.moments.push(moment);
    } else {
      together.push({ from, until, moments: [moment] });
    }
  }
  const plannedShown = new Set(
    together.flatMap((span) => span.moments.map((moment) => moment.planned?.title).filter(Boolean)),
  );

  // 行ごとの印(交わらなかった場面、タイムテーブルの予定)。
  const markersAt = (from: number, until: number): FlowMarker[] => {
    const markers: (FlowMarker & { at: number })[] = [];
    for (const moment of input.moments ?? []) {
      if (moment.together || moment.from < from || moment.from >= until) continue;
      const people = moment.people === undefined ? "" : ` ${moment.people} 人`;
      markers.push({
        at: moment.from,
        is_moment: true,
        is_planned: false,
        time: clock(moment.from, timeZone, false),
        text: `${moment.title.trim()}${people}`,
      });
    }
    for (const entry of input.schedule ?? []) {
      if (entry.from < from || entry.from >= until || plannedShown.has(entry.title)) continue;
      markers.push({
        at: entry.from,
        is_moment: false,
        is_planned: true,
        time: clock(entry.from, timeZone, false),
        text: `予定 ${entry.title.trim()}`,
      });
    }
    return markers.sort((a, b) => a.at - b.at).map(({ at: _at, ...marker }) => marker);
  };

  const postsBetween = (from: number, until: number) =>
    placed.filter((item) => item.post.at >= from && item.post.at < until);

  /** from から until までを、row_minutes の境界で区切った行にする。 */
  let lastDay = "";
  const rowsBetween = (from: number, until: number, split: boolean): FlowRow[] => {
    const rows: FlowRow[] = [];
    let start = from;
    while (start < until) {
      const boundary = start - (((start % rowSeconds) + rowSeconds) % rowSeconds) + rowSeconds;
      const end = Math.min(boundary, until);
      const posts = postsBetween(start, end).map((item, index) => toPost(item, index + 1));
      const markers = markersAt(start, end);
      const quiet = markers.length === 0 && posts.every((post) => post.kind === "other");
      if (input.skip_empty_rows === true && posts.length === 0 && markers.length === 0) {
        start = end;
        continue;
      }
      const day = multiDay && dayOf(start) !== lastDay ? dayLabel(start, timeZone) : "";
      lastDay = dayOf(start);
      const base = {
        time: clock(start, timeZone, false),
        day,
        anchor: `r-${start}`,
        quiet: quiet && posts.length > 0,
        markers,
        has_markers: markers.length > 0,
      };
      rows.push(
        split
          ? {
              ...base,
              cells: lanes.map((lane) => ({
                lane: lane.id,
                color: lane.color,
                color_dark: lane.color_dark,
                posts: posts.filter((post) => post.lane === lane.id),
              })),
            }
          : { ...base, posts },
      );
      start = end;
    }
    return rows;
  };

  // 区切り: 分かれている時間と、交わっている時間を交互に並べる。
  const segments: Omit<FlowSegment, "first" | "last">[] = [];
  let cursor = windowFrom;
  for (const span of together) {
    if (span.from > cursor) {
      segments.push({
        is_split: true,
        is_together: false,
        anchor: `s-${cursor}`,
        rows: rowsBetween(cursor, span.from, true),
      });
    }
    const main = [...span.moments].sort(
      (a, b) => (b.people ?? 0) - (a.people ?? 0),
    )[0] as FlowMomentInput;
    const people = Math.max(...span.moments.map((moment) => moment.people ?? 0));
    const terms = [...new Set(span.moments.flatMap((moment) => moment.terms ?? []))];
    const planned = plannedText(main, timeZone);
    segments.push({
      is_split: false,
      is_together: true,
      anchor: `m-${span.from}`,
      title: main.title.trim(),
      span: `${clock(span.from, timeZone, false)}〜${clock(span.until, timeZone, false)}`,
      ...(people > 0 ? { people } : {}),
      terms,
      ...(planned === undefined ? {} : { planned }),
      rows: rowsBetween(span.from, span.until, false),
    });
    cursor = span.until;
  }
  if (cursor < windowUntil) {
    segments.push({
      is_split: true,
      is_together: false,
      anchor: `s-${cursor}`,
      rows: rowsBetween(cursor, windowUntil, true),
    });
  }

  // 帯グラフ: 行の長さごとの、最初から見せる投稿の数(レーンで積む)。
  const shown = placed.filter((item) => KINDS_SHOWN.includes(item.post.kind ?? "tagged"));
  const barSeconds = rowSeconds * Math.max(1, Math.ceil(length / rowSeconds / MAX_BARS));
  const barStart = windowFrom - (((windowFrom % barSeconds) + barSeconds) % barSeconds);
  const barCounts: { start: number; byLane: Map<string, number>; total: number }[] = [];
  for (let start = barStart; start < windowUntil; start += barSeconds) {
    const byLane = new Map<string, number>();
    for (const item of shown) {
      if (item.post.at >= start && item.post.at < start + barSeconds) {
        byLane.set(item.lane.id, (byLane.get(item.lane.id) ?? 0) + 1);
      }
    }
    barCounts.push({ start, byLane, total: [...byLane.values()].reduce((a, b) => a + b, 0) });
  }
  const max = Math.max(1, ...barCounts.map((bar) => bar.total));
  // 帯グラフと目次から飛ぶ先は、最初から見えている行にする。
  const allRows = segments.flatMap((segment) =>
    segment.rows.filter((row) => !row.quiet).map((row) => Number(row.anchor.slice(2))),
  );
  const anchorFor = (ts: number) => {
    let found = allRows[0] ?? windowFrom;
    for (const start of allRows) if (start <= ts) found = start;
    return `r-${found}`;
  };
  const strip = {
    bars: barCounts.map((bar) => {
      const label = `${clock(bar.start, timeZone, multiDay)}〜 ${bar.total} 件${
        bar.total > 0
          ? `(${lanes
              .filter((lane) => (bar.byLane.get(lane.id) ?? 0) > 0)
              .map((lane) => `${lane.name} ${bar.byLane.get(lane.id)}`)
              .join("、")})`
          : ""
      }`;
      return {
        anchor: anchorFor(Math.max(bar.start, windowFrom)),
        label,
        height: round((bar.total / max) * 100),
        stack: lanes
          .filter((lane) => (bar.byLane.get(lane.id) ?? 0) > 0)
          .map((lane) => ({
            color: lane.color,
            color_dark: lane.color_dark,
            height: round((((bar.byLane.get(lane.id) ?? 0) as number) / max) * 100),
          })),
      };
    }),
    hours: [] as { left: number; label: string }[],
    days: [] as { left: number; day_label: string }[],
    bar_minutes: barSeconds / 60,
    moments: [] as FlowData["strip"]["moments"][number][],
    planned: (input.schedule ?? [])
      .filter((entry) => entry.from >= windowFrom && entry.from < windowUntil)
      .map((entry) => ({
        left: round(((entry.from - windowFrom) / length) * 100),
        title: `予定 ${clock(entry.from, timeZone, false)} ${entry.title.trim()}`,
      })),
    max,
  };
  // 目盛り: 12 個以下になる間隔で、切りのよい時刻に置く。期間が 2 日以上にまたがるときは、0 時に日付を出す。
  const step = HOUR_STEPS.find((hours) => length / 3600 / hours <= 12) ?? 24;
  for (let hour = windowFrom - (windowFrom % 3600) + 3600; hour < windowUntil; hour += 3600) {
    const time = clock(hour, timeZone, false);
    if (Number(time.slice(0, 2)) % step !== 0) continue;
    const left = round(((hour - windowFrom) / length) * 100);
    const midnight = time === "00:00" && multiDay;
    strip.hours.push({ left, label: midnight ? dayOf(hour) : time });
    if (midnight) strip.days.push({ left, day_label: dayLabel(hour, timeZone) });
  }

  // 場面の一覧(目次)。
  const moments = [...(input.moments ?? [])]
    .filter((moment) => moment.from >= windowFrom && moment.from < windowUntil)
    .sort((a, b) => a.from - b.from);
  const toc = moments.map((moment, index) => {
    const span = together.find(
      (candidate) => moment.from >= candidate.from - 60 && moment.from < candidate.until,
    );
    const anchor =
      moment.together && span !== undefined ? `m-${span.from}` : anchorFor(moment.from);
    const details = [
      `${clock(moment.from, timeZone, multiDay)}〜${clock(moment.until, timeZone, false)}`,
      ...(moment.people === undefined ? [] : [`${moment.people} 人`]),
      ...(moment.terms === undefined || moment.terms.length === 0
        ? []
        : [moment.terms.map((term) => `「${term}」`).join("")]),
    ];
    strip.moments.push({
      left: round(((moment.from - windowFrom) / length) * 100),
      width: round(Math.max(0.6, ((moment.until - moment.from) / length) * 100)),
      anchor,
      title: `${moment.title.trim()}(${details.join("、")})`,
      together: moment.together,
      number: index + 1,
      // 番号の丸は幅 1.6% ほど。前の番号(同じ段)と近ければ、段を替える。
      lower: (() => {
        const left = round(((moment.from - windowFrom) / length) * 100);
        const previous = strip.moments.at(-1);
        if (previous === undefined || left - previous.left >= 1.6) return false;
        return !previous.lower;
      })(),
    });
    return {
      anchor,
      time: clock(moment.from, timeZone, multiDay),
      title: moment.title.trim(),
      detail: [details.slice(1).join("、"), plannedText(moment, timeZone)]
        .filter(Boolean)
        .join("。"),
      together: moment.together,
      number: index + 1,
    };
  });

  // 列の割り当て: 幹は、レーンの並びの真ん中に置く。3 本以上なら、両端の 1 本ずつを残した幅にする。
  const trunkSpan = lanes.length <= 2 ? lanes.length : lanes.length - 2;
  const before = (lanes.length - trunkSpan) / 2;
  const layout = { lane_count: lanes.length, trunk_column: 2 + before, trunk_span: trunkSpan };
  const trunkX = ((before + trunkSpan / 2) / lanes.length) * 100;
  const connectors = lanes.map((lane, index) => {
    const x = round(((index + 0.5) / lanes.length) * 100);
    const t = round(trunkX);
    return {
      lane: lane.id,
      color: lane.color,
      color_dark: lane.color_dark,
      merge: `M ${x} 0 C ${x} 12 ${t} 8 ${t} 20`,
      split: `M ${t} 0 C ${t} 12 ${x} 8 ${x} 20`,
    };
  });

  const sameDay =
    clock(windowFrom, timeZone, true).slice(0, 5) ===
    clock(windowUntil, timeZone, true).slice(0, 5);
  const period = `${clock(windowFrom, timeZone, true)}〜${clock(windowUntil, timeZone, !sameDay)}`;

  const countOf = (lane: string) => shown.filter((item) => item.lane.id === lane).length;
  return {
    title: input.title.trim(),
    period,
    stats: {
      posts: shown.length,
      people: new Set(shown.map((item) => item.post.pubkey ?? item.post.name ?? "")).size,
      together: together.length,
      moments: moments.length,
    },
    lanes: lanes.map((lane) => ({ ...lane, count: countOf(lane.id) })),
    kinds: KINDS.map((id) => ({
      id,
      name: KIND_NAMES[id],
      count: placed.filter((item) => (item.post.kind ?? "tagged") === id).length,
      on: KINDS_SHOWN.includes(id),
    })).filter((kind) => kind.count > 0 || kind.on),
    strip,
    toc,
    has_toc: toc.length > 0,
    layout,
    connectors,
    segments: segments.map((segment, index) => ({
      ...segment,
      first: index === 0,
      last: index === segments.length - 1,
    })),
    ...(input.coverage === undefined ? {} : { coverage: input.coverage }),
    ...(input.note === undefined ? {} : { note: input.note }),
  };
}
