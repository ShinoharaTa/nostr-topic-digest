/**
 * 場内の話題(参加者のあいだで、ある語が急に増えた時間)を見つける(design.md 14.4 節)。LLM を使わない。
 *
 * 1. 参加者の投稿から語の候補を取り出す(terms.ts)。
 * 2. 語ごとに、窓(既定 10 分)の中でその語を使った参加者の人数を数え、ふだんの出やすさから見て
 *    偶然では起きにくい人数(ポアソン分布の上側の確率が既定 10 万分の 1 以下)なら、急な増え方とする。
 *    ふだんの出やすさは、前後の期間の全員の投稿で数える。窓の中の投稿数に掛けて、窓の中での期待値にする
 *    (投稿が多い時間ほど、どの語も多く出るため)。
 * 3. 同じ投稿の集まりから見つかった語は 1 つにまとめる。時刻が近く(既定 5 分以内)、話している人の半分以上が
 *    同じものを、1 つの「場面」にまとめる。
 * 4. タイムテーブルは参考にだけ使う。場面の語が企画の題に入っていれば、その企画の場面とみなす。
 *    「全員」の企画の時間内に始まった場面も、その企画の場面とみなす。同じ企画の場面は 1 つにまとめる。
 * 5. 参加者の多い場面(既定 6 人以上)と、「全員」の企画に当たった場面(既定 4 人以上)を、レーンが 1 本に
 *    交わる時間にする。
 */
import {
  candidateTerms,
  normalizeForTerms,
  originalCase,
  toHiragana,
  widenLabel,
} from "./terms.js";

export interface MomentPost {
  readonly id: string;
  readonly author: string;
  /** 投稿の時刻(unix 秒)。 */
  readonly at: number;
  readonly content: string;
}

export interface Baseline {
  /** 数えた投稿の数。 */
  readonly posts: number;
  /** 語 → その語を含む投稿の数。 */
  readonly frequency: ReadonlyMap<string, number>;
}

export interface MomentOptions {
  /** 窓の幅(秒)。 */
  readonly windowSeconds: number;
  /** 急な増え方とみなす、窓の中の人数の下限。 */
  readonly minPeople: number;
  /** 急な増え方とみなす確率の上限。 */
  readonly maxProbability: number;
  /** 近い場面を 1 つにまとめる間の長さ(秒)。 */
  readonly mergeGapSeconds: number;
  /** 企画に当たらない場面で、レーンを交わらせる人数の下限。 */
  readonly togetherPeople: number;
  /** 「全員」の企画に当たった場面で、レーンを交わらせる人数の下限。 */
  readonly scheduledTogetherPeople: number;
  /** 企画の題に場面の語が入っているときに、企画の時刻から離れていてよい時間(秒)。 */
  readonly scheduleSlackSeconds: number;
  /** 候補から除く語(話題そのものの語)。 */
  readonly exclude: readonly string[];
}

export const DEFAULT_MOMENT_OPTIONS: MomentOptions = {
  windowSeconds: 600,
  minPeople: 4,
  maxProbability: 1e-5,
  mergeGapSeconds: 300,
  togetherPeople: 6,
  scheduledTogetherPeople: 4,
  scheduleSlackSeconds: 3600,
  exclude: [],
};

export interface Burst {
  /** 数えた語(ひらがなに直したカタカナを含む)。 */
  readonly term: string;
  /** 見出しに出す形。 */
  readonly label: string;
  readonly from: number;
  /** 最後の投稿の時刻。 */
  readonly until: number;
  readonly people: readonly string[];
  readonly posts: readonly string[];
  readonly probability: number;
}

export interface ScheduleEntry {
  readonly from: number;
  readonly until: number;
  readonly title: string;
  readonly together: boolean;
}

export interface Moment {
  readonly from: number;
  /** 最後の投稿の時刻。 */
  readonly until: number;
  /** 見出しの語(人数の多い順)。 */
  readonly labels: readonly string[];
  readonly people: readonly string[];
  readonly posts: readonly string[];
  /** 当たった企画。 */
  readonly schedule: ScheduleEntry | null;
  /** レーンを 1 本に交わらせるか。 */
  readonly together: boolean;
}

/** 語の候補をまとめて数える(ふだんの出やすさ)。 */
export function countBaseline(contents: Iterable<string>, exclude: readonly string[]): Baseline {
  const frequency = new Map<string, number>();
  let posts = 0;
  for (const content of contents) {
    posts++;
    for (const term of candidateTerms(normalizeForTerms(content, exclude)).keys()) {
      frequency.set(term, (frequency.get(term) ?? 0) + 1);
    }
  }
  return { posts, frequency };
}

/** X がポアソン分布(平均 lambda)に従うときの、X >= k の確率。 */
export function poissonTail(k: number, lambda: number): number {
  if (k <= 0) return 1;
  let below = 0;
  let term = Math.exp(-lambda);
  for (let i = 0; i < k; i++) {
    below += term;
    term *= lambda / (i + 1);
  }
  return Math.max(0, 1 - below);
}

/** times(昇順)のうち、from 以上 until 未満の数。 */
function countBetween(times: readonly number[], from: number, until: number): number {
  const lower = (value: number) => {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((times[mid] as number) < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return lower(until) - lower(from);
}

/** 見出しを比べるための形(ひらがなにそろえる)。 */
const labelKey = (label: string) => toHiragana(label.normalize("NFKC").toLowerCase());

/** ひらがなだけの見出し(語の切れ目が分からないもの)。 */
const isFragment = (label: string) => /^[\u3041-\u3096\u30fc]+$/.test(label);

/**
 * 同じ投稿から見つかった 2 つの語のうち、a の見出しのほうがよいか。
 * 1. 片方がもう片方を含むなら、含むほう(「じゃん」より「じゃんけん」)。
 * 2. ひらがなだけでないほう(「りなくなったら」より「アドカレ」)。
 * 3. 長いほう。4. 投稿の多いほう。
 */
function betterLabel(a: Burst, b: Burst): boolean {
  const ka = labelKey(a.label);
  const kb = labelKey(b.label);
  if (ka !== kb && ka.includes(kb)) return true;
  if (ka !== kb && kb.includes(ka)) return false;
  if (isFragment(a.label) !== isFragment(b.label)) return !isFragment(a.label);
  if ([...ka].length !== [...kb].length) return [...ka].length > [...kb].length;
  return a.posts.length > b.posts.length;
}

/** posts(参加者の投稿)の中から、語の急な増え方を見つける。 */
export function detectBursts(
  posts: readonly MomentPost[],
  baseline: Baseline,
  options: MomentOptions = DEFAULT_MOMENT_OPTIONS,
): Burst[] {
  const sorted = [...posts].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const times = sorted.map((post) => post.at);
  const normalized = new Map(
    sorted.map((post) => [post.id, normalizeForTerms(post.content, options.exclude)]),
  );
  const byTerm = new Map<string, { post: MomentPost; label: string }[]>();
  for (const post of sorted) {
    for (const [term, label] of candidateTerms(normalized.get(post.id) as string)) {
      const list = byTerm.get(term);
      if (list === undefined) byTerm.set(term, [{ post, label }]);
      else list.push({ post, label });
    }
  }

  const found: Burst[] = [];
  for (const [term, uses] of byTerm) {
    if (new Set(uses.map((use) => use.post.author)).size < options.minPeople) continue;
    const share = ((baseline.frequency.get(term) ?? 0) + 1) / (baseline.posts + 1);
    let best: Burst | undefined;
    for (let i = 0; i < uses.length; i++) {
      const from = (uses[i] as (typeof uses)[number]).post.at;
      const inside = [];
      for (
        let j = i;
        j < uses.length &&
        (uses[j] as (typeof uses)[number]).post.at < from + options.windowSeconds;
        j++
      ) {
        inside.push(uses[j] as (typeof uses)[number]);
      }
      const people = [...new Set(inside.map((use) => use.post.author))];
      if (people.length < options.minPeople) continue;
      const expected = countBetween(times, from, from + options.windowSeconds) * share;
      const probability = poissonTail(people.length, expected);
      if (probability > options.maxProbability) continue;
      if (best !== undefined && best.probability <= probability) continue;
      const label = (inside[0] as (typeof inside)[number]).label;
      const widened =
        label === term
          ? widenLabel(
              term,
              inside.map((use) => normalized.get(use.post.id) as string),
            )
          : label;
      best = {
        term,
        label: originalCase(
          widened,
          inside.map((use) => use.post.content),
        ),
        from,
        until: (inside.at(-1) as (typeof inside)[number]).post.at,
        people,
        posts: inside.map((use) => use.post.id),
        probability,
      };
    }
    if (best !== undefined) found.push(best);
  }

  // 同じ投稿の集まりから見つかった語は 1 つにまとめ、まとめた語の投稿と人も足す。見出しは better で選ぶ。
  found.sort(
    (a, b) =>
      b.posts.length - a.posts.length ||
      a.probability - b.probability ||
      a.term.localeCompare(b.term),
  );
  const kept: Burst[] = [];
  for (const burst of found) {
    const ids = new Set(burst.posts);
    const index = kept.findIndex((other) => {
      const shared = other.posts.filter((id) => ids.has(id)).length;
      return shared >= Math.min(ids.size, other.posts.length) * 0.6;
    });
    if (index < 0) {
      kept.push(burst);
      continue;
    }
    const other = kept[index] as Burst;
    const winner = betterLabel(burst, other) ? burst : other;
    kept[index] = {
      ...winner,
      from: Math.min(other.from, burst.from),
      until: Math.max(other.until, burst.until),
      people: [...new Set([...other.people, ...burst.people])],
      posts: [...new Set([...other.posts, ...burst.posts])],
      probability: Math.min(other.probability, burst.probability),
    };
  }
  return kept.sort((a, b) => a.from - b.from || a.term.localeCompare(b.term));
}

/** 場面の語が、企画の題に入っているか。 */
function titleHas(entry: ScheduleEntry, labels: readonly string[]): boolean {
  const title = toHiragana(entry.title.normalize("NFKC").toLowerCase());
  return labels.some((label) => {
    const needle = toHiragana(label.normalize("NFKC").toLowerCase());
    return needle.length >= 2 && title.includes(needle);
  });
}

/** 場面に当たる企画。語が題に入っている企画を先に、なければ「全員」の企画のうち時間内に始まったもの。 */
function matchSchedule(
  from: number,
  labels: readonly string[],
  schedule: readonly ScheduleEntry[],
  slack: number,
): ScheduleEntry | null {
  const near = (entry: ScheduleEntry) => Math.abs(from - entry.from);
  const byTitle = schedule
    .filter(
      (entry) =>
        from >= entry.from - slack && from <= entry.until + slack && titleHas(entry, labels),
    )
    .sort((a, b) => near(a) - near(b));
  if (byTitle[0] !== undefined) return byTitle[0];
  const byTime = schedule
    .filter((entry) => entry.together && from >= entry.from && from < entry.until)
    .sort((a, b) => near(a) - near(b));
  return byTime[0] ?? null;
}

/** 急な増え方を場面にまとめ、企画と突き合わせて、レーンを交わらせるかを決める。 */
export function groupMoments(
  bursts: readonly Burst[],
  schedule: readonly ScheduleEntry[],
  options: MomentOptions = DEFAULT_MOMENT_OPTIONS,
): Moment[] {
  interface Draft {
    from: number;
    until: number;
    bursts: Burst[];
  }
  // 時刻が近く、同じ人たちが話している増え方を 1 つの場面にする。
  // 時刻が近いだけで人が違うもの(別々の会話)はまとめない。
  const samePeople = (draft: Draft, burst: Burst) => {
    const people = new Set(draft.bursts.flatMap((other) => other.people));
    const shared = burst.people.filter((person) => people.has(person)).length;
    return shared >= Math.ceil(Math.min(people.size, burst.people.length) / 2);
  };
  const drafts: Draft[] = [];
  for (const burst of [...bursts].sort((a, b) => a.from - b.from)) {
    const last = drafts.at(-1);
    if (
      last !== undefined &&
      burst.from <= last.until + options.mergeGapSeconds &&
      samePeople(last, burst)
    ) {
      last.until = Math.max(last.until, burst.until);
      last.bursts.push(burst);
    } else {
      drafts.push({ from: burst.from, until: burst.until, bursts: [burst] });
    }
  }

  // 見出しは人数の多い順。ほかの見出しに含まれるもの(「マジックショー」に対する「マジック」「まじっく」)は除く。
  const labelsOf = (list: readonly Burst[]) => {
    const key = labelKey;
    const labels = [...list]
      .sort((a, b) => b.people.length - a.people.length || a.from - b.from)
      .map((burst) => burst.label);
    return labels.filter(
      (label, index) =>
        labels.indexOf(label) === index &&
        !labels.some(
          (other) =>
            other !== label && key(other) !== key(label) && key(other).includes(key(label)),
        ) &&
        labels.findIndex((other) => key(other) === key(label)) === index,
    );
  };

  // 企画と突き合わせ、同じ企画に当たった場面は 1 つにまとめる。
  const matched: { draft: Draft; schedule: ScheduleEntry | null }[] = [];
  for (const draft of drafts) {
    const entry = matchSchedule(
      draft.from,
      labelsOf(draft.bursts),
      schedule,
      options.scheduleSlackSeconds,
    );
    const previous = matched.at(-1);
    if (entry !== null && previous !== undefined && previous.schedule === entry) {
      previous.draft.until = Math.max(previous.draft.until, draft.until);
      previous.draft.bursts.push(...draft.bursts);
    } else {
      matched.push({ draft, schedule: entry });
    }
  }

  return matched.map(({ draft, schedule: entry }) => {
    const people = [...new Set(draft.bursts.flatMap((burst) => burst.people))].sort();
    const posts = [...new Set(draft.bursts.flatMap((burst) => burst.posts))];
    const threshold =
      entry?.together === true ? options.scheduledTogetherPeople : options.togetherPeople;
    return {
      from: draft.from,
      until: draft.until,
      labels: labelsOf(draft.bursts),
      people,
      posts,
      schedule: entry,
      together: people.length >= threshold,
    };
  });
}
