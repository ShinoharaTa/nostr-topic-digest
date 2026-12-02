import { describe, expect, it } from "vitest";
import {
  candidateTerms,
  normalizeForTerms,
  originalCase,
  toHiragana,
  widenLabel,
} from "../flow/terms.js";

describe("normalizeForTerms", () => {
  it("URL、nostr: の参照、ハッシュタグ、話題の語を除き、全角と大文字をならす", () => {
    const text = normalizeForTerms(
      "ＬＴ はじまった https://x.example/a nostr:npub1abc #Nostrasia のすあじ",
      ["のすあじ"],
    );
    expect(text.trim()).toBe("lt はじまった");
    expect(text).not.toMatch(/https|npub|nostrasia|のすあじ/);
  });

  it("同じ文字が 3 つ以上続くところは 2 つにする", () => {
    expect(normalizeForTerms("うんちうんちうんち！！！！")).toBe("うんちうんちうんち!!");
    expect(normalizeForTerms("わああああい")).toBe("わああい");
  });
});

describe("candidateTerms", () => {
  const keys = (text: string) => [...candidateTerms(normalizeForTerms(text)).keys()];

  it("カタカナは、ひらがなに直した形も候補にする(見出しは元のカタカナ)", () => {
    const terms = candidateTerms(normalizeForTerms("ジャンケン"));
    expect(terms.get("ジャンケン")).toBe("ジャンケン");
    expect(terms.get("じゃんけん")).toBe("ジャンケン");
  });

  it("漢字のまとまりと英字の語は、そのまま候補にする(1 文字のものは除く)", () => {
    expect(keys("名刺を交換 LT と NIP-46 と x")).toEqual(
      expect.arrayContaining(["名刺", "交換", "lt", "nip"]),
    );
    expect(keys("名 x")).toEqual([]);
  });

  it("ひらがなは、3〜5 文字の並びをすべて候補にする", () => {
    expect(keys("じゃんけん")).toEqual([
      "じゃん",
      "ゃんけ",
      "んけん",
      "じゃんけ",
      "ゃんけん",
      "じゃんけん",
    ]);
  });
});

describe("toHiragana", () => {
  it("カタカナをひらがなに直す。長音とそのほかの文字はそのまま", () => {
    expect(toHiragana("マジックショー abc 漢字")).toBe("まじっくしょー abc 漢字");
  });
});

describe("widenLabel", () => {
  it("ひらがなの並びを、投稿でいちばん多い形に広げる", () => {
    expect(widenLabel("はじま", ["lt はじまった", "はじまった!", "もうはじまってる"])).toBe(
      "はじまった",
    );
  });

  it("ひらがなでない見出しは、そのまま返す", () => {
    expect(widenLabel("カラオケ", ["カラオケいく"])).toBe("カラオケ");
  });

  it("長すぎるまとまりには広げない", () => {
    expect(widenLabel("うんち", ["うんちうんちうんちうんち"])).toBe("うんち");
  });
});

describe("originalCase", () => {
  it("英字の見出しを、元の投稿でいちばん多い書き方にする", () => {
    expect(originalCase("lt", ["LT はじまった", "次の LT", "lt です"])).toBe("LT");
    expect(originalCase("wired", ["The Wired", "wired"])).toBe("Wired");
  });

  it("英字のない見出しや、見つからない見出しは、そのまま返す", () => {
    expect(originalCase("名刺", ["名刺"])).toBe("名刺");
    expect(originalCase("zap", ["なし"])).toBe("zap");
  });
});
