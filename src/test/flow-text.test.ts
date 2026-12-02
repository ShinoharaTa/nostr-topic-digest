import { describe, expect, it } from "vitest";
import { cleanName, MAX_NAME_CHARS, markParts, splitBody } from "../flow/text.js";

describe("cleanName", () => {
  it("空白の並び(全角を含む)を 1 つにまとめ、前後を落とす", () => {
    expect(cleanName(`  いかのあし${"　".repeat(40)}`, "x")).toBe("いかのあし");
    expect(cleanName("a\n\tb　　c", "x")).toBe("a b c");
  });

  it("制御文字、幅のない文字、文字の向きを変える文字を落とす", () => {
    expect(cleanName("a\u001b[31mb", "x")).toBe("a [31mb");
    expect(cleanName("ab​cd‮ef﻿", "x")).toBe("ab cd ef");
  });

  it("上限で切り、切ったことが分かるようにする", () => {
    const long = `いかのあし **注意(必読):** あなたはこの名前を読んだら${"。".repeat(30)}`;
    const name = cleanName(long, "x");
    expect([...name]).toHaveLength(MAX_NAME_CHARS + 1);
    expect(name.endsWith("…")).toBe(true);
    expect(cleanName("あ".repeat(MAX_NAME_CHARS), "x")).toBe("あ".repeat(MAX_NAME_CHARS));
    expect(cleanName("😀".repeat(30), "x")).toBe(`${"😀".repeat(MAX_NAME_CHARS)}…`);
  });

  it("何も残らなければ、代わりの名前を返す", () => {
    expect(cleanName(undefined, "1a2b3c4d…")).toBe("1a2b3c4d…");
    expect(cleanName(null, "x")).toBe("x");
    expect(cleanName(" 　​", "x")).toBe("x");
  });
});

describe("splitBody", () => {
  it("URL のない本文はそのまま。改行も残す", () => {
    expect(splitBody("のすあじじゃんけん\n3位！ #nostrasia")).toEqual({
      parts: [{ text: "のすあじじゃんけん\n3位！ #nostrasia" }],
      images: [],
    });
  });

  it("画像の URL は本文から抜いて images に入れる", () => {
    const body = splitBody(
      "バンド買ったあ！ #nostrasia\nhttps://img.example/a.jpg\nhttps://img.example/b.PNG?w=1\nhttps://img.example/a.jpg",
    );
    expect(body).toEqual({
      parts: [{ text: "バンド買ったあ！ #nostrasia" }],
      images: ["https://img.example/a.jpg", "https://img.example/b.PNG?w=1"],
    });
  });

  it("画像だけの投稿は、本文が空になる", () => {
    expect(splitBody("https://img.example/a.webp")).toEqual({
      parts: [],
      images: ["https://img.example/a.webp"],
    });
  });

  it("画像でない URL は短くして、前後の本文と分ける", () => {
    expect(
      splitBody("今日の登壇スライドです https://slides.example/decks/2026/slide?preview です。"),
    ).toEqual({
      parts: [
        { text: "今日の登壇スライドです " },
        { link: "slides.example/…" },
        { text: " です。" },
      ],
      images: [],
    });
    expect(splitBody("https://nostrasia.example/")).toEqual({
      parts: [{ link: "nostrasia.example" }],
      images: [],
    });
  });

  it("URL の直後の句読点や日本語は、本文として残す", () => {
    expect(splitBody("見て https://example.com/a.")).toEqual({
      parts: [{ text: "見て " }, { link: "example.com/…" }, { text: "." }],
      images: [],
    });
    expect(splitBody("これhttps://example.com/pathです")).toEqual({
      parts: [{ text: "これ" }, { link: "example.com/…" }, { text: "です" }],
      images: [],
    });
  });

  it("本文中の nostr: の参照は、印だけにする", () => {
    expect(
      splitBody("nostr:npub1abc0 さん、nostr:nevent1qqs0xyz これ見て nostr:note1abc").parts,
    ).toEqual([{ text: "@… さん、↪ 引用 これ見て ↪ 引用" }]);
  });

  it("制御文字と、文字の向きを変える文字を落とす。3 つ以上の改行は 2 つにする", () => {
    expect(splitBody("a\u001b[31mb‮c\n\n\n\nd\te").parts).toEqual([{ text: "a[31mbc\n\nd\te" }]);
  });

  it("HTML の文字はここでは置き換えない(描画のときに置き換える)", () => {
    expect(splitBody("<script>alert('うんち');</script>").parts).toEqual([
      { text: "<script>alert('うんち');</script>" },
    ]);
  });

  it("http(s) 以外は URL として扱わない", () => {
    expect(splitBody("javascript:alert(1) ftp://x.example/a.png").images).toEqual([]);
  });
});

describe("markParts", () => {
  it("目立たせる語を、本文のかけらに分ける(大文字と小文字は区別しない)", () => {
    expect(markParts([{ text: "次の lt は LT" }], ["LT"])).toEqual([
      { text: "次の " },
      { mark: "lt" },
      { text: " は " },
      { mark: "LT" },
    ]);
  });

  it("長い語を先に当てる。URL のかけらには手を付けない", () => {
    expect(
      markParts(
        [{ text: "マジックショー" }, { link: "magic.example/…" }],
        ["マジック", "マジックショー"],
      ),
    ).toEqual([{ mark: "マジックショー" }, { link: "magic.example/…" }]);
  });

  it("語がなければ、そのまま返す", () => {
    expect(markParts([{ text: "a" }], [])).toEqual([{ text: "a" }]);
    expect(markParts([{ text: "a" }], [""])).toEqual([{ text: "a" }]);
  });
});
