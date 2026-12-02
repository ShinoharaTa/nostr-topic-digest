/**
 * 規則だけで、話題に当たる投稿を選ぶ(LLM を使わない)。
 *
 * 判定役(agy)の代わりではない。拾えるのは、手がかりの語を含む投稿と、
 * それに返信・引用でつながる投稿だけで、語を使わずにその話題を話している投稿は拾えない。
 */

export interface TopicRule {
  /** 手がかりの語。どれか 1 つを含めば当たり。 */
  readonly include: readonly string[];
  /** この語を含む投稿は拾わない。 */
  readonly exclude: readonly string[];
}

export interface MatchPost {
  readonly id: string;
  readonly kind: number;
  readonly content: string;
  /** 根(NIP-10 の root)。 */
  readonly root?: string;
  /** 直接の返信先。 */
  readonly reply?: string;
  /** 引用した投稿。 */
  readonly quotes: readonly string[];
  /** kind 6 / 16 がリポストした投稿。 */
  readonly repost?: string;
  readonly hashtags: readonly string[];
}

/**
 * direct = 手がかりの語を含む投稿。
 * connected = 語は含まないが、direct の投稿に返信・引用でつながる投稿。
 * repost = direct の投稿のリポスト(kind 6 / 16)。
 */
export type MatchKind = "direct" | "connected" | "repost";

export interface TopicMatch {
  readonly kind: MatchKind;
  readonly reason: string;
}

/** 全角と半角、大文字と小文字の違いをならす。 */
export function normalizeText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/**
 * ならした text が、ならした term を含むか。
 * 3 文字以下の英数字だけの語(「LT」「NIP」など)は、英数字の切れ目で区切られているときだけ当たりにする
 * (「salt」の中の「lt」に当てないため)。それ以外は、含んでいれば当たり。
 */
export function containsNormalized(text: string, term: string): boolean {
  if (term === "") return false;
  if (term.length <= 3 && /^[a-z0-9]+$/.test(term)) {
    let from = 0;
    for (;;) {
      const index = text.indexOf(term, from);
      if (index < 0) return false;
      const before = text[index - 1] ?? "";
      const after = text[index + term.length] ?? "";
      if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
      from = index + 1;
    }
  }
  return text.includes(term);
}

/** レーンのうち、手がかりの語を含む最初のものと、当たった語。どれにも当たらなければ null。 */
export function laneByTerms(
  lanes: readonly { readonly id: string; readonly include: readonly string[] }[],
  content: string,
): { lane: string; term: string } | null {
  const text = normalizeText(content);
  for (const lane of lanes) {
    for (const term of lane.include) {
      if (containsNormalized(text, normalizeText(term))) return { lane: lane.id, term };
    }
  }
  return null;
}

/**
 * 本文かハッシュタグに含まれる手がかりの語を、include の順で返す。
 * 除外の語を含むときは空。
 */
export function matchedTerms(
  rule: TopicRule,
  content: string,
  hashtags: readonly string[],
): string[] {
  const text = normalizeText(content);
  const tags = hashtags.map(normalizeText);
  const has = (term: string) => {
    const needle = normalizeText(term);
    return containsNormalized(text, needle) || tags.some((tag) => containsNormalized(tag, needle));
  };
  if (rule.exclude.some(has)) return [];
  return rule.include.filter(has);
}

/** リポストの content(元の投稿の JSON)から、元の本文を取り出す。読めなければ null。 */
function repostedContent(content: string): string | null {
  if (content === "") return null;
  try {
    const original = JSON.parse(content) as unknown;
    if (typeof original === "object" && original !== null && "content" in original) {
      const inner = (original as { content: unknown }).content;
      return typeof inner === "string" ? inner : null;
    }
  } catch {
    // JSON でなければ、元の本文は分からない。
  }
  return null;
}

/**
 * posts のうち話題に当たるものを返す(イベント ID → 当たり方)。
 *
 * - 手がかりの語を含む kind 1 は direct。
 * - direct の投稿への返信と引用は connected。その返信や引用も、たどれる限り connected。
 * - direct の投稿の返信先(根までたどる)と、direct の投稿が引用した投稿も connected。
 *   ここから先(返信先へのほかの返信など)へは広げない。
 * - direct の投稿のリポストは repost。元の投稿が posts になくても、リポストの中に入っている
 *   元の本文が語を含めば repost。
 *
 * つながりは posts の中だけでたどる。posts にない投稿を挟んだ先は見えない。
 */
export function matchTopic(rule: TopicRule, posts: readonly MatchPost[]): Map<string, TopicMatch> {
  const matches = new Map<string, TopicMatch>();
  const notes = posts.filter((post) => post.kind === 1);
  const byId = new Map(notes.map((post) => [post.id, post]));
  const excluded = (post: MatchPost) =>
    rule.exclude.length > 0 &&
    matchedTerms({ include: rule.exclude, exclude: [] }, post.content, post.hashtags).length > 0;

  const direct: MatchPost[] = [];
  for (const post of notes) {
    const terms = matchedTerms(rule, post.content, post.hashtags);
    if (terms.length === 0) continue;
    direct.push(post);
    matches.set(post.id, { kind: "direct", reason: `「${terms.join("」「")}」を含む` });
  }

  const connect = (post: MatchPost | undefined, reason: string): boolean => {
    if (post === undefined || matches.has(post.id) || excluded(post)) return false;
    matches.set(post.id, { kind: "connected", reason });
    return true;
  };

  // 下へ: 当たった投稿への返信と引用を、増えなくなるまでたどる。
  for (let grew = true; grew; ) {
    grew = false;
    for (const post of notes) {
      if (matches.has(post.id)) continue;
      const parents = [post.reply, post.root].filter((id) => id !== undefined);
      if (parents.some((id) => matches.has(id))) {
        grew = connect(post, "当たった投稿への返信") || grew;
      } else if (post.quotes.some((id) => matches.has(id))) {
        grew = connect(post, "当たった投稿の引用") || grew;
      }
    }
  }

  // 上へ: 語を含む投稿の返信先を根までたどる。引用した投稿も 1 つ上として入れる。
  for (const post of direct) {
    const seen = new Set<string>([post.id]);
    let current: MatchPost | undefined = post;
    while (current !== undefined) {
      const root = current.root === undefined ? undefined : byId.get(current.root);
      connect(root, "語を含む投稿の返信先");
      const parentId: string | undefined = current.reply ?? current.root;
      if (parentId === undefined || seen.has(parentId)) break;
      seen.add(parentId);
      current = byId.get(parentId);
      connect(current, "語を含む投稿の返信先");
    }
    for (const id of post.quotes) connect(byId.get(id), "語を含む投稿が引用した投稿");
  }

  const directIds = new Set(direct.map((post) => post.id));
  for (const post of posts) {
    if (post.kind !== 6 && post.kind !== 16) continue;
    if (post.repost !== undefined && directIds.has(post.repost)) {
      matches.set(post.id, { kind: "repost", reason: "語を含む投稿のリポスト" });
      continue;
    }
    const original = repostedContent(post.content);
    if (original === null) continue;
    const terms = matchedTerms(rule, original, []);
    if (terms.length > 0) {
      matches.set(post.id, {
        kind: "repost",
        reason: `「${terms.join("」「")}」を含む投稿のリポスト(元の投稿は手元にない)`,
      });
    }
  }
  return matches;
}
