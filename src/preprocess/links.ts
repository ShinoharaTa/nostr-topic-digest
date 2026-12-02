/**
 * 投稿から、ほかの投稿・人・URL・ハッシュタグへのつながりを抜き出す(LLM を使わない前処理)。
 * 読み方の根拠は docs/nips.md の NIP-10 / NIP-18 / NIP-24。
 */

export type LinkType = "root" | "reply" | "quote" | "repost" | "mention" | "url" | "hashtag";

export interface Link {
  readonly type: LinkType;
  /** root / reply / quote / repost はイベント ID、mention は公開鍵、url は URL、hashtag は小文字のタグ。 */
  readonly target: string;
}

export interface LinkSource {
  readonly kind: number;
  readonly content: string;
  readonly tags: readonly (readonly string[])[];
}

const HEX64 = /^[0-9a-f]{64}$/;

// URL に使える ASCII の文字だけを拾う。日本語が空白なしで続いても、そこで切れる。
export const URL_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g;

/** 文末の句読点と、対になる開きのない閉じかっこを落とす。 */
export function trimUrl(url: string): string {
  let text = url;
  for (;;) {
    const last = text.at(-1);
    if (last === undefined) return text;
    if (".,;:!?'\"".includes(last)) {
      text = text.slice(0, -1);
    } else if (last === ")" && !text.includes("(")) {
      text = text.slice(0, -1);
    } else if (last === "]" && !text.includes("[")) {
      text = text.slice(0, -1);
    } else {
      return text;
    }
  }
}

/** 本文から http(s) の URL を、出てきた順に重複なく抜き出す。 */
export function extractUrls(content: string): string[] {
  const urls = new Set<string>();
  for (const match of content.matchAll(URL_PATTERN)) {
    const url = trimUrl(match[0]);
    // 「https://」だけ、のようにホストがないものは捨てる。
    if (/^https?:\/\/[^/?#]+/.test(url)) urls.add(url);
  }
  return [...urls];
}

/** kind 1 の e タグを、NIP-10 に沿って根・返信先・言及に分ける。 */
function threadLinks(tags: readonly (readonly string[])[]): Link[] {
  const eTags = tags.filter((tag) => tag[0] === "e" && HEX64.test(tag[1] ?? ""));
  const ids = eTags.map((tag) => tag[1] as string);
  const links: Link[] = [];

  const marked = eTags.some((tag) => tag[3] === "root" || tag[3] === "reply");
  if (marked) {
    const root = eTags.find((tag) => tag[3] === "root")?.[1];
    // 根への直接の返信は root の印だけを持つ。そのときの返信先は根。
    const reply = eTags.findLast((tag) => tag[3] === "reply")?.[1] ?? root;
    if (root !== undefined) links.push({ type: "root", target: root });
    if (reply !== undefined) links.push({ type: "reply", target: reply });
    for (const tag of eTags) {
      if (tag[3] !== "root" && tag[3] !== "reply") {
        links.push({ type: "quote", target: tag[1] as string });
      }
    }
    return links;
  }

  // 印が 1 つもないときは、位置で読む(非推奨の書き方)。
  const [first] = ids;
  const last = ids.at(-1);
  if (first === undefined || last === undefined) return links;
  if (ids.length === 1) {
    // 1 個だけのときは返信先。根かどうかは分からない。
    links.push({ type: "reply", target: first });
    return links;
  }
  links.push({ type: "root", target: first });
  links.push({ type: "reply", target: last });
  for (const id of ids.slice(1, -1)) links.push({ type: "quote", target: id });
  return links;
}

/**
 * 1 つのイベントのつながりを返す。同じ (type, target) は 1 つにまとめる。
 * kind 1 と kind 6 / 16 以外(削除依頼など)は、つながりを持たない。
 */
export function extractLinks(event: LinkSource): Link[] {
  const links: Link[] = [];

  if (event.kind === 6 || event.kind === 16) {
    const target = event.tags.find((tag) => tag[0] === "e" && HEX64.test(tag[1] ?? ""))?.[1];
    if (target !== undefined) links.push({ type: "repost", target });
  } else if (event.kind === 1) {
    links.push(...threadLinks(event.tags));
    for (const tag of event.tags) {
      const value = tag[1] ?? "";
      if (tag[0] === "q" && HEX64.test(value)) {
        links.push({ type: "quote", target: value });
      } else if (tag[0] === "p" && HEX64.test(value)) {
        links.push({ type: "mention", target: value });
      } else if (tag[0] === "t" && value.trim() !== "") {
        links.push({ type: "hashtag", target: value.trim().toLowerCase() });
      } else if (tag[0] === "r" && /^https?:\/\//.test(value)) {
        for (const url of extractUrls(value)) links.push({ type: "url", target: url });
      }
    }
    for (const url of extractUrls(event.content)) links.push({ type: "url", target: url });
  }

  const seen = new Set<string>();
  return links.filter((link) => {
    const key = `${link.type}\n${link.target}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
