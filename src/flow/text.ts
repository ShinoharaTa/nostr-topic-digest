/**
 * 流れのページに出す名前と本文の整形(design.md 14.5 節)。
 * 名前も本文も他人が書いた文字列。ここでは形を整えるだけで、HTML への置き換えはテンプレートの描画が行う。
 */
import { trimUrl, URL_PATTERN } from "../preprocess/links.js";

/** 名前として出す文字数の上限。 */
export const MAX_NAME_CHARS = 24;

// 空白(全角を含む)、制御文字、幅のない文字、文字の向きを変える文字。
// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を落とすための指定
const NAME_NOISE = /[\s\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]+/g;

/**
 * 名前を 1 行に整える。空白と制御文字の並びを 1 つの空白にし、上限で切る。
 * 何も残らなければ fallback(公開鍵の先頭など)を返す。
 */
export function cleanName(raw: string | undefined | null, fallback: string): string {
  const name = (raw ?? "").replace(NAME_NOISE, " ").trim();
  if (name === "") return fallback;
  const chars = [...name];
  return chars.length <= MAX_NAME_CHARS ? name : `${chars.slice(0, MAX_NAME_CHARS).join("")}…`;
}

/** 本文のひとかけら。text はそのまま出す文字、link は短くした URL、mark は目立たせる語(拾った理由の語)。 */
export type BodyPart =
  | { readonly text: string }
  | { readonly link: string }
  | { readonly mark: string };

export interface Body {
  readonly parts: readonly BodyPart[];
  /** 本文から抜き出した画像の URL(出てきた順、重複なし)。 */
  readonly images: readonly string[];
}

const IMAGE_PATH = /\.(?:jpe?g|png|gif|webp)$/i;
const PROFILE_REF = /nostr:(?:npub1|nprofile1)[0-9a-z]+/g;
const EVENT_REF = /nostr:(?:nevent1|note1|naddr1)[0-9a-z]+/g;
// 改行とタブ以外の制御文字と、文字の向きを変える文字。
// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を落とすための指定
const BODY_NOISE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

function isImage(url: string): boolean {
  try {
    return IMAGE_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** URL を「example.com/…」の形に短くする。 */
function shorten(url: string): string {
  try {
    const { host, pathname, search, hash } = new URL(url);
    return pathname === "/" && search === "" && hash === "" ? host : `${host}/…`;
  } catch {
    return url;
  }
}

function tidy(text: string): string {
  return text.replace(BODY_NOISE, "").replace(PROFILE_REF, "@…").replace(EVENT_REF, "↪ 引用");
}

/**
 * 本文を、そのまま出す文字・短くした URL・画像に分ける。本文そのものは書き換えない。
 *
 * - 画像の URL(.jpg / .png / .gif / .webp)は本文から抜き、images に入れる。
 * - それ以外の URL は短くする。
 * - 本文中の nostr: の参照は「@…」「↪ 引用」とだけ出す(NIP-19 / NIP-21 を読むまでの扱い)。
 * - 改行はそのまま。3 つ以上続く改行は 2 つにする。
 */
export function splitBody(content: string): Body {
  const parts: BodyPart[] = [];
  const images: string[] = [];
  let pending = "";
  const flush = () => {
    if (pending !== "") parts.push({ text: pending });
    pending = "";
  };
  let last = 0;
  for (const match of content.matchAll(URL_PATTERN)) {
    const url = trimUrl(match[0]);
    if (!/^https?:\/\/[^/?#]+/.test(url)) continue;
    pending += tidy(content.slice(last, match.index));
    // URL の後ろから落とした句読点は、本文として残す。
    last = match.index + url.length;
    if (isImage(url)) {
      if (!images.includes(url)) images.push(url);
    } else {
      flush();
      parts.push({ link: shorten(url) });
    }
  }
  pending += tidy(content.slice(last));
  flush();

  // 画像を抜いたあとに残る行末の空白と、余分な空行を整える。
  const cleaned = parts
    .map((part) =>
      "text" in part
        ? { text: part.text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n") }
        : part,
    )
    .filter((part) => !("text" in part) || part.text !== "");
  const first = cleaned[0];
  if (first !== undefined && "text" in first) cleaned[0] = { text: first.text.trimStart() };
  const end = cleaned.at(-1);
  if (end !== undefined && "text" in end)
    cleaned[cleaned.length - 1] = { text: end.text.trimEnd() };
  return { parts: cleaned.filter((part) => !("text" in part) || part.text !== ""), images };
}

/**
 * 本文のうち marks の語を、目立たせるかけらに分ける(大文字と小文字は区別しない)。
 * 本文そのものは書き換えない。URL のかけらには手を付けない。
 */
export function markParts(parts: readonly BodyPart[], marks: readonly string[]): BodyPart[] {
  const needles = [
    ...new Set(marks.map((mark) => mark.toLowerCase()).filter((mark) => mark !== "")),
  ].sort((a, b) => b.length - a.length);
  if (needles.length === 0) return [...parts];
  const out: BodyPart[] = [];
  for (const part of parts) {
    if (!("text" in part)) {
      out.push(part);
      continue;
    }
    const lower = part.text.toLowerCase();
    let last = 0;
    let index = 0;
    while (index < part.text.length) {
      const needle = needles.find((candidate) => lower.startsWith(candidate, index));
      // 大文字と小文字で長さの変わる文字があると位置がずれるので、そのときは目立たせない。
      if (needle === undefined || lower.length !== part.text.length) {
        index++;
        continue;
      }
      if (index > last) out.push({ text: part.text.slice(last, index) });
      out.push({ mark: part.text.slice(index, index + needle.length) });
      index += needle.length;
      last = index;
    }
    if (last < part.text.length) out.push({ text: part.text.slice(last) });
  }
  return out;
}
