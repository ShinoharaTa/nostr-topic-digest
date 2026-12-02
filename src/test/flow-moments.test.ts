import { describe, expect, it } from "vitest";
import {
  type Burst,
  countBaseline,
  DEFAULT_MOMENT_OPTIONS,
  detectBursts,
  groupMoments,
  type MomentPost,
  poissonTail,
  type ScheduleEntry,
} from "../flow/moments.js";

const B = 1_800_000_000;
const MIN = 60;
let serial = 0;
const post = (minutes: number, author: string, content: string): MomentPost => ({
  id: `e${++serial}`,
  author,
  at: B + minutes * MIN,
  content,
});

/** ふだんの投稿(語の出やすさの基準)。いろいろな雑談を 400 件。 */
const BACKGROUND = Array.from(
  { length: 400 },
  (_, i) => `今日は${["いい天気", "眠い", "仕事", "ごはん", "電車"][i % 5]}ですね ${i}`,
);
/** 期間の中の雑談。人と時刻をばらして並べる。 */
const chatter = (count: number, from: number) =>
  Array.from({ length: count }, (_, i) => post(from + i, `u${i % 9}`, BACKGROUND[i] as string));

describe("poissonTail", () => {
  it("平均 lambda のポアソン分布で、k 以上になる確率", () => {
    expect(poissonTail(0, 3)).toBe(1);
    expect(poissonTail(1, 1)).toBeCloseTo(1 - Math.exp(-1), 10);
    expect(poissonTail(4, 0.1)).toBeCloseTo(3.84e-6, 7);
  });
});

describe("detectBursts", () => {
  const baseline = countBaseline(BACKGROUND, []);

  it("参加者のあいだで急に増えた語を見つけ、見出しを広げる", () => {
    const posts = [
      ...chatter(40, 0),
      post(10, "a", "のすあじじゃんけん勝者決定!"),
      post(11, "b", "じゃんけんで3位"),
      post(12, "c", "じゃんけん2位だった"),
      post(13, "d", "ジャンケン大会1位"),
    ];
    const bursts = detectBursts(posts, baseline, {
      ...DEFAULT_MOMENT_OPTIONS,
      exclude: ["のすあじ"],
    });
    expect(bursts.map((burst) => [burst.label, burst.people, burst.from, burst.until])).toEqual([
      ["じゃんけん", ["a", "b", "c", "d"], B + 10 * MIN, B + 13 * MIN],
    ]);
    expect(bursts[0]?.probability).toBeLessThan(1e-5);
  });

  it("同じ人が何度書いても、人数は増えない", () => {
    const posts = [
      ...chatter(40, 0),
      ...Array.from({ length: 6 }, (_, i) => post(10 + i, "a", "カラオケ行く")),
      post(12, "b", "カラオケ"),
    ];
    expect(detectBursts(posts, baseline)).toEqual([]);
  });

  it("窓(10 分)の中に収まらない使い方は、急な増え方にしない", () => {
    const posts = [
      ...chatter(60, 0),
      post(0, "a", "カラオケ"),
      post(15, "b", "カラオケ"),
      post(30, "c", "カラオケ"),
      post(45, "d", "カラオケ"),
    ];
    expect(detectBursts(posts, baseline)).toEqual([]);
  });

  it("ふだんからよく出る語は、急な増え方にしない", () => {
    const posts = [
      ...chatter(40, 0),
      ...["a", "b", "c", "d"].map((author, i) => post(10 + i, author, "今日はいい天気ですね")),
    ];
    expect(detectBursts(posts, baseline).map((burst) => burst.label)).toEqual([]);
  });

  it("同じ投稿から見つかった語は 1 つにまとめ、含むほうの見出しを残す", () => {
    const posts = [
      ...chatter(40, 0),
      post(10, "a", "マジックショーすごい"),
      post(11, "b", "マジックショーはじまった"),
      post(12, "c", "マジックショー待機"),
      post(13, "d", "マジックショー撮影し放題"),
    ];
    const bursts = detectBursts(posts, baseline);
    expect(bursts.map((burst) => burst.label)).toEqual(["マジックショー"]);
    expect(bursts[0]?.posts).toHaveLength(4);
  });
});

describe("groupMoments", () => {
  const burst = (label: string, from: number, until: number, people: string[]): Burst => ({
    term: label,
    label,
    from: B + from * MIN,
    until: B + until * MIN,
    people,
    posts: people.map((person) => `${label}-${person}`),
    probability: 1e-7,
  });
  const entry = (title: string, from: number, until: number, together = true): ScheduleEntry => ({
    title,
    from: B + from * MIN,
    until: B + until * MIN,
    together,
  });

  it("時刻が近く、同じ人たちの増え方を 1 つの場面にする。人が違えばまとめない", () => {
    const moments = groupMoments(
      [
        burst("みてるー", 10, 14, ["a", "b", "c", "d"]),
        burst("うんち", 16, 19, ["a", "b", "c", "e", "f", "g"]),
        burst("ラブライブ", 22, 25, ["x", "y", "z", "w"]),
      ],
      [],
    );
    expect(moments.map((m) => [m.labels, m.people.length, m.together])).toEqual([
      [["うんち", "みてるー"], 7, true],
      [["ラブライブ"], 4, false],
    ]);
  });

  it("場面の語が題に入っている予定に当て、同じ予定の場面は 1 つにまとめる", () => {
    const schedule = [entry("マジックショー", 60, 100), entry("じゃんけん zap タイム", 0, 20)];
    const moments = groupMoments(
      [
        burst("ジャンケン", 7, 11, ["a", "b", "c", "d"]),
        burst("マジックショー", 58, 65, ["a", "b", "c", "d"]),
        burst("マジック", 84, 91, ["e", "f", "g", "h"]),
      ],
      schedule,
    );
    expect(moments.map((m) => [m.labels, m.schedule?.title, m.from, m.until, m.together])).toEqual([
      [["ジャンケン"], "じゃんけん zap タイム", B + 7 * MIN, B + 11 * MIN, true],
      [["マジックショー"], "マジックショー", B + 58 * MIN, B + 91 * MIN, true],
    ]);
  });

  it("語が題に入っていなくても、「全員」の予定の時間内に始まった場面は、その予定に当てる", () => {
    const moments = groupMoments(
      [burst("はじまった", 1, 4, ["a", "b", "c", "d"])],
      [entry("開始あいさつ", 0, 30)],
    );
    expect(moments[0]).toMatchObject({ schedule: { title: "開始あいさつ" }, together: true });
    // 予定の時間を過ぎて始まった場面は当てない(交わる人数にも届かない)。
    const late = groupMoments(
      [burst("出会", 35, 40, ["a", "b", "c", "d", "e"])],
      [entry("じゃんけん", 0, 30)],
    );
    expect(late[0]).toMatchObject({ schedule: null, together: false });
  });

  it("「全員」でない予定に当たった場面は、6 人以上のときだけ交わる", () => {
    const moments = groupMoments(
      [burst("LT", 1, 4, ["a", "b", "c", "d", "e"])],
      [entry("LT 1・2", 0, 30, false)],
    );
    expect(moments[0]).toMatchObject({ schedule: { title: "LT 1・2" }, together: false });
  });

  it("予定から 1 時間より離れた場面は、語が題に入っていても当てない", () => {
    const moments = groupMoments(
      [burst("ランキング", 0, 3, ["a", "b", "c", "d"])],
      [entry("出会いランキング", 120, 150)],
    );
    expect(moments[0]?.schedule).toBeNull();
  });
});
