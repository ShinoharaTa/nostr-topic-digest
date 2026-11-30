import { describe, expect, it } from "vitest";
import { extractLinks, extractUrls, type Link } from "../preprocess/links.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const D = "d".repeat(64);
const P = "1".repeat(64);

const note = (tags: string[][], content = "") => extractLinks({ kind: 1, content, tags });
const of = (links: Link[], type: Link["type"]) =>
  links.filter((link) => link.type === type).map((link) => link.target);

describe("extractLinks: 印つきの e タグ(NIP-10)", () => {
  it("root と reply の印から、根と返信先を取る", () => {
    const links = note([
      ["e", A, "wss://r.example", "root"],
      ["e", B, "wss://r.example", "reply"],
    ]);
    expect(of(links, "root")).toEqual([A]);
    expect(of(links, "reply")).toEqual([B]);
    expect(of(links, "quote")).toEqual([]);
  });

  it("根への直接の返信(root の印だけ)は、返信先も根になる", () => {
    const links = note([["e", A, "", "root"]]);
    expect(of(links, "root")).toEqual([A]);
    expect(of(links, "reply")).toEqual([A]);
  });

  it("根でも返信先でもない e タグは引用として取る", () => {
    const links = note([
      ["e", A, "", "root"],
      ["e", B, "", "mention"],
      ["e", C],
      ["e", D, "", "reply"],
    ]);
    expect(of(links, "root")).toEqual([A]);
    expect(of(links, "reply")).toEqual([D]);
    expect(of(links, "quote")).toEqual([B, C]);
  });
});

describe("extractLinks: 位置で読む e タグ(NIP-10 の非推奨の書き方)", () => {
  it("1 個なら返信先だけ(根かどうかは分からない)", () => {
    const links = note([["e", A]]);
    expect(of(links, "reply")).toEqual([A]);
    expect(of(links, "root")).toEqual([]);
  });

  it("2 個なら 1 個目が根、2 個目が返信先", () => {
    const links = note([
      ["e", A],
      ["e", B],
    ]);
    expect(of(links, "root")).toEqual([A]);
    expect(of(links, "reply")).toEqual([B]);
  });

  it("3 個以上なら、あいだは引用", () => {
    const links = note([
      ["e", A],
      ["e", B],
      ["e", C],
      ["e", D],
    ]);
    expect(of(links, "root")).toEqual([A]);
    expect(of(links, "reply")).toEqual([D]);
    expect(of(links, "quote")).toEqual([B, C]);
  });
});

describe("extractLinks: そのほかのタグ", () => {
  it("q タグは引用。イベントのアドレスは取らない", () => {
    const links = note([
      ["q", A, "wss://r.example", P],
      ["q", `30023:${P}:article`],
    ]);
    expect(of(links, "quote")).toEqual([A]);
    // 引用は返信ではない。
    expect(of(links, "reply")).toEqual([]);
  });

  it("p タグは言及、t タグは小文字のハッシュタグ、r タグは URL", () => {
    const links = note([
      ["p", P],
      ["t", "Nostrasia"],
      ["t", "  "],
      ["r", "https://example.com/a"],
      ["r", "wss://relay.example"],
    ]);
    expect(of(links, "mention")).toEqual([P]);
    expect(of(links, "hashtag")).toEqual(["nostrasia"]);
    expect(of(links, "url")).toEqual(["https://example.com/a"]);
  });

  it("形のおかしい ID は捨てる", () => {
    const links = note([
      ["e", "xyz", "", "root"],
      ["e", A.toUpperCase(), "", "reply"],
      ["e"],
      ["q", "短い"],
      ["p", "npub1abc"],
    ]);
    expect(links).toEqual([]);
  });

  it("同じつながりは 1 つにまとめる", () => {
    const links = note(
      [
        ["t", "nostr"],
        ["t", "Nostr"],
        ["r", "https://example.com/"],
      ],
      "https://example.com/ を見て https://example.com/ ",
    );
    expect(of(links, "hashtag")).toEqual(["nostr"]);
    expect(of(links, "url")).toEqual(["https://example.com/"]);
  });
});

describe("extractLinks: リポストとそのほかの kind", () => {
  it("kind 6 と kind 16 は、最初の e タグをリポスト先として取る", () => {
    const tags = [
      ["e", A, "wss://r.example"],
      ["p", P],
    ];
    expect(extractLinks({ kind: 6, content: "", tags })).toEqual([{ type: "repost", target: A }]);
    expect(extractLinks({ kind: 16, content: "", tags: [...tags, ["k", "30023"]] })).toEqual([
      { type: "repost", target: A },
    ]);
  });

  it("リポストの content(元の投稿の JSON)からは URL を取らない", () => {
    const content = JSON.stringify({ content: "https://example.com/" });
    expect(extractLinks({ kind: 6, content, tags: [["e", A]] })).toEqual([
      { type: "repost", target: A },
    ]);
  });

  it("削除依頼(kind 5)などからは何も取らない", () => {
    expect(extractLinks({ kind: 5, content: "https://example.com/", tags: [["e", A]] })).toEqual(
      [],
    );
  });
});

describe("extractUrls", () => {
  it("本文の URL を出てきた順に取る", () => {
    expect(extractUrls("a https://example.com/x?y=1#z b http://example.org c")).toEqual([
      "https://example.com/x?y=1#z",
      "http://example.org",
    ]);
  });

  it("日本語が空白なしで続いても、URL の文字だけで切る", () => {
    expect(extractUrls("これhttps://example.com/pathです。")).toEqual(["https://example.com/path"]);
    expect(extractUrls("https://example.com/a、https://example.com/b")).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);
  });

  it("文末の句読点と、対のない閉じかっこを落とす", () => {
    expect(extractUrls("see https://example.com/a.")).toEqual(["https://example.com/a"]);
    expect(extractUrls("(https://example.com/a)")).toEqual(["https://example.com/a"]);
    expect(extractUrls("https://example.com/wiki/A_(b)")).toEqual([
      "https://example.com/wiki/A_(b)",
    ]);
    expect(extractUrls("https://example.com/a!?")).toEqual(["https://example.com/a"]);
  });

  it("ホストのないものは取らない", () => {
    expect(extractUrls("https:// だけ、http://")).toEqual([]);
  });
});
