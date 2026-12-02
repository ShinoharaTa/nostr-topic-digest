/**
 * 場内の話題を見つけるための、語の候補の取り出し(LLM を使わない)。
 *
 * 日本語は単語の切れ目が分からないので、文字の種類のまとまりを候補にする。
 * - カタカナのまとまり(2 文字以上)。ひらがなに直した形も候補にする(「ジャンケン」と「じゃんけん」をそろえる)。
 * - 漢字のまとまり(2 文字以上)。
 * - 英数字の語(2 文字以上、英字で始まる)。
 * - ひらがなのまとまりからは、3〜5 文字の並びをすべて。ひらがなは語の切れ目が分からないため。
 */

const URL_PATTERN = /https?:\/\/\S+/g;
const NOSTR_REF = /nostr:[0-9a-z]+/g;
const HASHTAG = /#\S+/g;
const KATAKANA = /[ァ-ヺー]+/g;
const KANJI = /[㐀-鿿々]+/g;
const LATIN = /[a-z][a-z0-9]+/g;
const HIRAGANA = /[ぁ-ゖー]+/g;

/** カタカナをひらがなに直す(長音はそのまま)。 */
export function toHiragana(text: string): string {
  return text.replace(/[ァ-ヶ]/g, (char) =>
    String.fromCharCode((char.codePointAt(0) as number) - 0x60),
  );
}

/**
 * 候補を取り出す前の形にする。URL、nostr: の参照、ハッシュタグを除き、全角と半角・大文字と小文字をならし、
 * 話題そのものの語(exclude)を除く。同じ文字が 3 つ以上続くところは 2 つにする(「うんちうんちうんち」や「！！！」)。
 */
export function normalizeForTerms(text: string, exclude: readonly string[] = []): string {
  let normalized = text
    .replace(URL_PATTERN, " ")
    .replace(NOSTR_REF, " ")
    .replace(HASHTAG, " ")
    .normalize("NFKC")
    .toLowerCase();
  for (const term of exclude) {
    const needle = term.normalize("NFKC").toLowerCase();
    if (needle !== "") normalized = normalized.split(needle).join(" ");
  }
  return normalized.replace(/(.)\1{2,}/gu, "$1$1");
}

/** 候補の語 → 見出しに出す形。ひらがなに直したカタカナは、元のカタカナで出す。 */
export function candidateTerms(normalized: string): Map<string, string> {
  const terms = new Map<string, string>();
  const add = (term: string, label: string) => {
    if (!terms.has(term)) terms.set(term, label);
  };
  for (const [run] of normalized.matchAll(KATAKANA)) {
    if ([...run].length < 2 || /^ー+$/.test(run)) continue;
    add(run, run);
    add(toHiragana(run), run);
  }
  for (const [run] of normalized.matchAll(KANJI)) {
    if ([...run].length >= 2) add(run, run);
  }
  for (const [word] of normalized.matchAll(LATIN)) add(word, word);
  for (const [run] of normalized.matchAll(HIRAGANA)) {
    const chars = [...run];
    for (let length = 3; length <= 5; length++) {
      for (let start = 0; start + length <= chars.length; start++) {
        const gram = chars.slice(start, start + length).join("");
        if (!/^ー/.test(gram)) add(gram, gram);
      }
    }
  }
  return terms;
}

/**
 * 英字を含む見出しを、元の投稿でいちばん多い書き方にする(「lt」→「LT」)。見つからなければそのまま。
 */
export function originalCase(label: string, contents: readonly string[]): string {
  if (!/[a-z]/.test(label)) return label;
  const counts = new Map<string, number>();
  for (const content of contents) {
    const text = content.normalize("NFKC");
    const lower = text.toLowerCase();
    if (lower.length !== text.length) continue;
    let index = lower.indexOf(label);
    while (index >= 0) {
      const form = text.slice(index, index + label.length);
      counts.set(form, (counts.get(form) ?? 0) + 1);
      index = lower.indexOf(label, index + 1);
    }
  }
  let best = label;
  let bestCount = 0;
  for (const [form, count] of counts) {
    if (count > bestCount) {
      best = form;
      bestCount = count;
    }
  }
  return best;
}

/**
 * ひらがなの並びの見出しを、投稿の中でいちばん多く使われている形に広げる。
 * 例: 「はじま」→「はじまった」。ひらがなのまとまりを、前後の文字の種類が変わるところまで取る。
 * ひらがなでない並びは、そのまま返す。
 */
export function widenLabel(term: string, normalizedTexts: readonly string[]): string {
  if (!/^[ぁ-ゖー]+$/.test(term)) return term;
  const counts = new Map<string, number>();
  for (const text of normalizedTexts) {
    for (const [run] of text.matchAll(HIRAGANA)) {
      if (!run.includes(term)) continue;
      counts.set(run, (counts.get(run) ?? 0) + 1);
    }
  }
  let best = term;
  let bestCount = 0;
  for (const [run, count] of counts) {
    // 長すぎるまとまり(文の一部が丸ごと入ったもの)は見出しにしない。
    if ([...run].length > 8) continue;
    if (count > bestCount || (count === bestCount && run.length < best.length)) {
      best = run;
      bestCount = count;
    }
  }
  return best;
}
