import { describe, expect, it } from "vitest";
import {
  type MatchPost,
  matchedTerms,
  matchTopic,
  normalizeText,
  type TopicRule,
} from "../topics/rule-match.js";

const RULE: TopicRule = { include: ["nostrasia", "のすあじ"], exclude: [] };

function note(id: string, content: string, links: Partial<MatchPost> = {}): MatchPost {
  return { id, kind: 1, content, quotes: [], hashtags: [], ...links };
}

const kinds = (matches: Map<string, { kind: string }>) =>
  Object.fromEntries([...matches].map(([id, match]) => [id, match.kind]));

describe("normalizeText", () => {
  it("全角と半角、大文字と小文字の違いをならす", () => {
    expect(normalizeText("ＮＯＳＴＲasia")).toBe("nostrasia");
  });
});

describe("matchedTerms", () => {
  it("本文に含まれる語を、include の順で返す", () => {
    expect(matchedTerms(RULE, "のすあじ行ってきた #Nostrasia", [])).toEqual([
      "nostrasia",
      "のすあじ",
    ]);
    expect(matchedTerms(RULE, "ＮＯＳＴＲＡＳＩＡ", [])).toEqual(["nostrasia"]);
    expect(matchedTerms(RULE, "https://nostrasia.example/", [])).toEqual(["nostrasia"]);
  });

  it("ハッシュタグに含まれていても当たる", () => {
    expect(matchedTerms(RULE, "会場ついた", ["nostrasia2026"])).toEqual(["nostrasia"]);
  });

  it("どの語も含まなければ空", () => {
    expect(matchedTerms(RULE, "nostr の話", ["nostr"])).toEqual([]);
  });

  it("除外の語を含むと空", () => {
    const rule = { include: ["nostrasia"], exclude: ["宣伝"] };
    expect(matchedTerms(rule, "nostrasia の宣伝", [])).toEqual([]);
    expect(matchedTerms(rule, "nostrasia", ["宣伝"])).toEqual([]);
  });
});

describe("matchTopic", () => {
  it("語を含む投稿は direct。理由に当たった語が入る", () => {
    const matches = matchTopic(RULE, [note("a", "Nostrasia 楽しみ"), note("b", "晩ごはん")]);
    expect(kinds(matches)).toEqual({ a: "direct" });
    expect(matches.get("a")?.reason).toBe("「nostrasia」を含む");
  });

  it("語を含む投稿への返信と、その返信への返信は connected", () => {
    const matches = matchTopic(RULE, [
      note("a", "Nostrasia 楽しみ"),
      note("b", "いいね", { root: "a", reply: "a" }),
      note("c", "ね", { root: "a", reply: "b" }),
      note("d", "根だけ分かる返信", { root: "a", reply: "zz" }),
      note("e", "関係ない"),
    ]);
    expect(kinds(matches)).toEqual({ a: "direct", b: "connected", c: "connected", d: "connected" });
    expect(matches.get("b")?.reason).toBe("当たった投稿への返信");
  });

  it("根の印がなく返信先だけの投稿も、返信先をたどって拾う", () => {
    const matches = matchTopic(RULE, [
      note("a", "のすあじ"),
      note("b", "1", { reply: "a" }),
      note("c", "2", { reply: "b" }),
    ]);
    expect(kinds(matches)).toEqual({ a: "direct", b: "connected", c: "connected" });
  });

  it("語を含む投稿の引用と、引用への返信は connected", () => {
    const matches = matchTopic(RULE, [
      note("a", "Nostrasia の写真"),
      note("b", "これ", { quotes: ["a"] }),
      note("c", "ほんとだ", { root: "b", reply: "b" }),
    ]);
    expect(kinds(matches)).toEqual({ a: "direct", b: "connected", c: "connected" });
    expect(matches.get("b")?.reason).toBe("当たった投稿の引用");
  });

  it("語を含む投稿の返信先は根まで connected。返信先へのほかの返信には広げない", () => {
    const matches = matchTopic(RULE, [
      note("root", "明日どこ行く?"),
      note("mid", "まだ決めてない", { root: "root", reply: "root" }),
      note("hit", "nostrasia でしょ", { root: "root", reply: "mid" }),
      note("sibling", "私は家", { root: "root", reply: "root" }),
      note("under-sibling", "わかる", { root: "root", reply: "sibling" }),
    ]);
    expect(kinds(matches)).toEqual({ hit: "direct", root: "connected", mid: "connected" });
    expect(matches.get("mid")?.reason).toBe("語を含む投稿の返信先");
  });

  it("語を含む投稿が引用した投稿は connected", () => {
    const matches = matchTopic(RULE, [
      note("a", "登壇します"),
      note("b", "nostrasia のこれ", { quotes: ["a"] }),
    ]);
    expect(kinds(matches)).toEqual({ b: "direct", a: "connected" });
    expect(matches.get("a")?.reason).toBe("語を含む投稿が引用した投稿");
  });

  it("手元にない投稿を挟んだ先は拾えない(根も分からないとき)", () => {
    const matches = matchTopic(RULE, [
      note("a", "Nostrasia"),
      // b(手元にない)が a への返信で、c は b への返信。c は返信先しか持たない。
      note("c", "それな", { reply: "b" }),
    ]);
    expect(kinds(matches)).toEqual({ a: "direct" });
  });

  it("返信が輪になっていても止まる", () => {
    const matches = matchTopic(RULE, [
      note("a", "nostrasia", { reply: "b" }),
      note("b", "x", { reply: "a" }),
    ]);
    expect(kinds(matches)).toEqual({ a: "direct", b: "connected" });
  });

  it("除外の語を含む投稿は、つながっていても拾わない", () => {
    const rule = { include: ["nostrasia"], exclude: ["宣伝"] };
    const matches = matchTopic(rule, [
      note("a", "nostrasia"),
      note("b", "宣伝です", { root: "a", reply: "a" }),
    ]);
    expect(kinds(matches)).toEqual({ a: "direct" });
  });

  it("語を含む投稿のリポストは repost。つながりで拾った投稿のリポストは数えない", () => {
    const matches = matchTopic(RULE, [
      note("a", "Nostrasia"),
      note("b", "いいね", { root: "a", reply: "a" }),
      { id: "r1", kind: 6, content: "", quotes: [], hashtags: [], repost: "a" },
      { id: "r2", kind: 6, content: "", quotes: [], hashtags: [], repost: "b" },
      { id: "r3", kind: 16, content: "", quotes: [], hashtags: [], repost: "a" },
    ]);
    expect(kinds(matches)).toEqual({ a: "direct", b: "connected", r1: "repost", r3: "repost" });
  });

  it("元の投稿が手元になくても、リポストの中の本文が語を含めば repost", () => {
    const inside = (content: string) => JSON.stringify({ id: "x", content, tags: [] });
    const matches = matchTopic(RULE, [
      { id: "r1", kind: 6, content: inside("のすあじ最高"), quotes: [], hashtags: [], repost: "x" },
      { id: "r2", kind: 6, content: inside("晩ごはん"), quotes: [], hashtags: [], repost: "y" },
      { id: "r3", kind: 6, content: "nostrasia(JSON ではない)", quotes: [], hashtags: [] },
    ]);
    expect(kinds(matches)).toEqual({ r1: "repost" });
    expect(matches.get("r1")?.reason).toContain("元の投稿は手元にない");
  });

  it("kind 1 以外の本文は direct にしない", () => {
    const matches = matchTopic(RULE, [
      { id: "d", kind: 5, content: "nostrasia", quotes: [], hashtags: [] },
    ]);
    expect(kinds(matches)).toEqual({});
  });
});
