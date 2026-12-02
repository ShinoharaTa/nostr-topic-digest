import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { parseLocalTime } from "./time.js";

export interface SourceConfig {
  /** リレーの URL(wss:// か ws://)。 */
  readonly relays: readonly string[];
}

/** 話題の中のレーン(design.md 14.3 節)。流れのページで、投稿を横に並べる単位。 */
export interface LaneConfig {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** どのレーンにも合わない投稿を入れる先。レーンを書くなら、1 本だけ true にする。 */
  readonly default: boolean;
  /** このレーンの手がかりになる語。判定役への手がかりと、規則での振り分けに使う。 */
  readonly include: readonly string[];
}

/** 興味のある話題の定義(design.md 8 章の topics)。 */
export interface TopicConfig {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** 手がかりになる語。 */
  readonly include: readonly string[];
  /** この語を含む投稿は拾わない。 */
  readonly exclude: readonly string[];
  /** レーン。書かなければ空。 */
  readonly lanes: readonly LaneConfig[];
}

/** まとめの対象の期間。「7d」のような相対の幅か、始まりと終わり(unix 秒)。 */
export type DigestWindow =
  | { readonly kind: "relative"; readonly text: string }
  | { readonly kind: "absolute"; readonly from: number; readonly until: number };

/** まとめの定義(design.md 8 章の digests)。 */
export interface DigestConfig {
  readonly slug: string;
  readonly title: string;
  /** 対象の話題の ID。 */
  readonly topics: readonly string[];
  readonly template: string;
  readonly window: DigestWindow;
  /** 載せる投稿の確からしさの下限。 */
  readonly minConfidence: number;
  /** タイムテーブル(design.md 14.4 節)。時刻は unix 秒。 */
  readonly timetable: readonly {
    readonly from: number;
    readonly until: number;
    readonly title: string;
    readonly together: boolean;
  }[];
  readonly visibility: "private" | "unlisted" | "public";
}

/** 設定ファイルのうち、いま使っている部分。 */
export interface Config {
  readonly sources: Readonly<Record<string, SourceConfig>>;
  /** 区間の長さ(秒)。analyzer.bucket_minutes から。 */
  readonly bucketSeconds: number;
  /** 区間の終わりから解析までの待ち(秒)。analyzer.delay_minutes から。 */
  readonly delaySeconds: number;
  /** 判定役のコマンド。analyzer.command から。書いていなければ null。 */
  readonly judgeCommand: readonly string[] | null;
  readonly topics: readonly TopicConfig[];
  readonly digests: readonly DigestConfig[];
}

export class ConfigError extends Error {}

const DEFAULT_BUCKET_MINUTES = 30;
const DEFAULT_DELAY_MINUTES = 10;
const DEFAULT_MIN_CONFIDENCE = 0.5;
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSource(name: string, raw: unknown): SourceConfig {
  if (!isRecord(raw)) {
    throw new ConfigError(`sources.${name} は項目の集まりで書く`);
  }
  const relays = raw.relays;
  if (!Array.isArray(relays) || relays.length === 0) {
    throw new ConfigError(`sources.${name}.relays にリレーを 1 本以上書く`);
  }
  const seen = new Set<string>();
  for (const url of relays) {
    if (typeof url !== "string" || !/^wss?:\/\/\S+$/.test(url)) {
      throw new ConfigError(
        `sources.${name}.relays の ${JSON.stringify(url)} は wss:// か ws:// で始まる URL にする`,
      );
    }
    if (seen.has(url)) {
      throw new ConfigError(`sources.${name}.relays に ${url} が重複している`);
    }
    seen.add(url);
  }
  const authors = raw.authors ?? "all";
  if (authors !== "all") {
    throw new ConfigError(
      `sources.${name}.authors は all だけに対応している(${JSON.stringify(authors)} は未対応)`,
    );
  }
  return { relays: relays as string[] };
}

function parseTerms(where: string, raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((term) => typeof term !== "string" || term.trim() === "")) {
    throw new ConfigError(`${where} は空でない文字列の並びで書く`);
  }
  return (raw as string[]).map((term) => term.trim());
}

function parseLanes(topicId: string, raw: unknown): LaneConfig[] {
  if (raw === undefined || raw === null) return [];
  const where = `topics.${topicId}.lanes`;
  if (!Array.isArray(raw)) throw new ConfigError(`${where} はレーンの並びで書く`);
  const lanes: LaneConfig[] = [];
  for (const [index, lane] of raw.entries()) {
    if (!isRecord(lane)) throw new ConfigError(`${where} の ${index + 1} 個目は項目の集まりで書く`);
    const { id, name } = lane;
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      throw new ConfigError(
        `${where} の ${index + 1} 個目の id は英小文字・数字・ハイフン・下線で書く`,
      );
    }
    if (lanes.some((other) => other.id === id)) {
      throw new ConfigError(`${where} に id ${id} が重複している`);
    }
    if (typeof name !== "string" || name.trim() === "") {
      throw new ConfigError(`${where}.${id}.name にレーンの名前を書く`);
    }
    const description = lane.description ?? "";
    if (typeof description !== "string") {
      throw new ConfigError(`${where}.${id}.description は文字列で書く`);
    }
    if (lane.default !== undefined && typeof lane.default !== "boolean") {
      throw new ConfigError(`${where}.${id}.default は true か false で書く`);
    }
    lanes.push({
      id,
      name: name.trim(),
      description,
      default: lane.default === true,
      include: parseTerms(`${where}.${id}.include`, lane.include),
    });
  }
  if (lanes.length > 0 && lanes.filter((lane) => lane.default).length !== 1) {
    throw new ConfigError(
      `${where} には、どれにも合わない投稿を入れるレーンを 1 本だけ default: true で決める`,
    );
  }
  return lanes;
}

function parseTopics(raw: unknown): TopicConfig[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ConfigError("topics は話題の並びで書く");
  }
  const topics: TopicConfig[] = [];
  for (const [index, topic] of raw.entries()) {
    const where = `topics の ${index + 1} 個目`;
    if (!isRecord(topic)) {
      throw new ConfigError(`${where} は項目の集まりで書く`);
    }
    const { id, name } = topic;
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      throw new ConfigError(`${where} の id は英小文字・数字・ハイフン・下線で書く`);
    }
    if (topics.some((other) => other.id === id)) {
      throw new ConfigError(`topics に id ${id} が重複している`);
    }
    if (typeof name !== "string" || name.trim() === "") {
      throw new ConfigError(`topics.${id}.name に話題の名前を書く`);
    }
    const description = topic.description ?? "";
    if (typeof description !== "string") {
      throw new ConfigError(`topics.${id}.description は文字列で書く`);
    }
    topics.push({
      id,
      name: name.trim(),
      description,
      include: parseTerms(`topics.${id}.include`, topic.include),
      exclude: parseTerms(`topics.${id}.exclude`, topic.exclude),
      lanes: parseLanes(id, topic.lanes),
    });
  }
  return topics;
}

/** 「2026-11-29 15:00」か、時刻だけの「15:00」を読む。時刻だけのときは、base 以降で最初に来るその時刻。 */
function parseTimeIn(where: string, value: unknown, base: number): number {
  if (typeof value === "string") {
    const full = parseLocalTime(value);
    if (full !== null) return full;
    const match = /^(\d{2}):(\d{2})$/.exec(value.trim());
    if (match !== null && Number(match[1]) < 24 && Number(match[2]) < 60) {
      const day = new Date(base * 1000);
      day.setHours(Number(match[1]), Number(match[2]), 0, 0);
      const ts = Math.floor(day.getTime() / 1000);
      return ts >= base ? ts : ts + 86_400;
    }
  }
  throw new ConfigError(
    `${where} は "2026-11-29 15:00" か "15:00" の形で書く(${JSON.stringify(value)} は読めない)`,
  );
}

function parseDigests(raw: unknown, topics: readonly TopicConfig[]): DigestConfig[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ConfigError("digests はまとめの並びで書く");
  const digests: DigestConfig[] = [];
  for (const [index, digest] of raw.entries()) {
    if (!isRecord(digest))
      throw new ConfigError(`digests の ${index + 1} 個目は項目の集まりで書く`);
    const { slug, title } = digest;
    if (typeof slug !== "string" || !ID_PATTERN.test(slug)) {
      throw new ConfigError(
        `digests の ${index + 1} 個目の slug は英小文字・数字・ハイフン・下線で書く`,
      );
    }
    const where = `digests.${slug}`;
    if (digests.some((other) => other.slug === slug)) {
      throw new ConfigError(`digests に slug ${slug} が重複している`);
    }
    if (typeof title !== "string" || title.trim() === "") {
      throw new ConfigError(`${where}.title にまとめの題を書く`);
    }
    const topicIds = digest.topics;
    if (!Array.isArray(topicIds) || topicIds.length === 0) {
      throw new ConfigError(`${where}.topics に話題の id を 1 つ以上書く`);
    }
    for (const id of topicIds) {
      if (!topics.some((topic) => topic.id === id)) {
        throw new ConfigError(`${where}.topics の ${JSON.stringify(id)} は topics にない`);
      }
    }
    const template = digest.template ?? "plain";
    if (typeof template !== "string" || !ID_PATTERN.test(template)) {
      throw new ConfigError(`${where}.template は英小文字・数字・ハイフン・下線で書く`);
    }

    let window: DigestWindow;
    if (typeof digest.window === "string" && /^[1-9]\d*[hd]$/.test(digest.window)) {
      window = { kind: "relative", text: digest.window };
    } else if (isRecord(digest.window)) {
      const from = parseTimeIn(`${where}.window.from`, digest.window.from, 0);
      const until = parseTimeIn(`${where}.window.until`, digest.window.until, from);
      if (until <= from) throw new ConfigError(`${where}.window の until は from より後にする`);
      window = { kind: "absolute", from, until };
    } else {
      throw new ConfigError(
        `${where}.window は "7d" のような幅か、{ from, until } で始まりと終わりを書く`,
      );
    }

    const minConfidence = digest.min_confidence ?? DEFAULT_MIN_CONFIDENCE;
    if (typeof minConfidence !== "number" || minConfidence < 0 || minConfidence > 1) {
      throw new ConfigError(`${where}.min_confidence は 0 以上 1 以下の数にする`);
    }

    const timetable: DigestConfig["timetable"][number][] = [];
    if (digest.timetable !== undefined && digest.timetable !== null) {
      if (!Array.isArray(digest.timetable)) {
        throw new ConfigError(`${where}.timetable は企画の並びで書く`);
      }
      if (window.kind !== "absolute") {
        throw new ConfigError(
          `${where}.timetable は、window に始まりと終わりを書いたときだけ使える`,
        );
      }
      for (const [n, entry] of digest.timetable.entries()) {
        const at = `${where}.timetable の ${n + 1} 個目`;
        if (!isRecord(entry)) throw new ConfigError(`${at} は項目の集まりで書く`);
        if (typeof entry.title !== "string" || entry.title.trim() === "") {
          throw new ConfigError(`${at} の title に企画の題を書く`);
        }
        const from = parseTimeIn(`${at} の at`, entry.at, window.from);
        const until = parseTimeIn(`${at} の until`, entry.until, from);
        if (until <= from) throw new ConfigError(`${at} の until は at より後にする`);
        if (entry.together !== undefined && typeof entry.together !== "boolean") {
          throw new ConfigError(`${at} の together は true か false で書く`);
        }
        timetable.push({
          from,
          until,
          title: entry.title.trim(),
          together: entry.together === true,
        });
      }
    }

    const visibility = digest.visibility ?? "private";
    if (visibility !== "private" && visibility !== "unlisted" && visibility !== "public") {
      throw new ConfigError(`${where}.visibility は private / unlisted / public のどれかにする`);
    }

    digests.push({
      slug,
      title: title.trim(),
      topics: topicIds as string[],
      template,
      window,
      minConfidence,
      timetable,
      visibility,
    });
  }
  return digests;
}

/** 設定の sources に書いたリレーを、重なりなく並べる(消去依頼の宛先と比べるのに使う)。 */
export function allRelays(config: Config): string[] {
  return [...new Set(Object.values(config.sources).flatMap((source) => source.relays))];
}

/** 設定ファイルの中身(YAML)を読み、使う部分を検査して返す。 */
export function parseConfig(text: string): Config {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new ConfigError(`設定ファイルを YAML として読めない: ${(error as Error).message}`);
  }
  if (!isRecord(raw)) {
    throw new ConfigError("設定ファイルの一番上は項目の集まりで書く");
  }
  if (!isRecord(raw.sources) || Object.keys(raw.sources).length === 0) {
    throw new ConfigError("sources に収集元を 1 つ以上書く");
  }
  const sources: Record<string, SourceConfig> = {};
  for (const [name, source] of Object.entries(raw.sources)) {
    sources[name] = parseSource(name, source);
  }

  const analyzer = raw.analyzer ?? {};
  if (!isRecord(analyzer)) {
    throw new ConfigError("analyzer は項目の集まりで書く");
  }
  const bucketMinutes = analyzer.bucket_minutes ?? DEFAULT_BUCKET_MINUTES;
  if (typeof bucketMinutes !== "number" || !Number.isInteger(bucketMinutes) || bucketMinutes < 1) {
    throw new ConfigError("analyzer.bucket_minutes は 1 以上の整数にする");
  }

  const topics = parseTopics(raw.topics);
  const delayMinutes = analyzer.delay_minutes ?? DEFAULT_DELAY_MINUTES;
  if (typeof delayMinutes !== "number" || !Number.isInteger(delayMinutes) || delayMinutes < 0) {
    throw new ConfigError("analyzer.delay_minutes は 0 以上の整数にする");
  }
  const command = analyzer.command ?? null;
  if (
    command !== null &&
    (!Array.isArray(command) ||
      command.length === 0 ||
      command.some((part) => typeof part !== "string" || part === ""))
  ) {
    throw new ConfigError("analyzer.command は、コマンドと引数を並べた文字列の並びで書く");
  }

  return {
    sources,
    bucketSeconds: bucketMinutes * 60,
    delaySeconds: delayMinutes * 60,
    judgeCommand: command as string[] | null,
    topics,
    digests: parseDigests(raw.digests, topics),
  };
}

export function loadConfig(path: string): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ConfigError(
      `設定ファイル ${path} を読めない(config.example.yaml を config.yaml に写して使う)`,
    );
  }
  return parseConfig(text);
}
