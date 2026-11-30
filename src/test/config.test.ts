import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseConfig } from "../config.js";

describe("parseConfig", () => {
  it("リポジトリの config.example.yaml を読める", () => {
    const text = readFileSync(new URL("../../config.example.yaml", import.meta.url), "utf8");
    const config = parseConfig(text);
    expect(Object.keys(config.sources)).toEqual(["jp"]);
    expect(config.sources.jp?.relays).toEqual([
      "wss://relay-jp.shino3.net",
      "wss://yabu.me",
      "wss://r.kojira.io",
      "wss://relay-jp.nostr.wirednet.jp",
      "wss://nrelay-jp.c-stellar.net",
    ]);
    expect(config.bucketSeconds).toBe(1800);
    expect(config.topics).toEqual([
      {
        id: "example",
        name: "話題の名前",
        description: "どういう投稿を拾いたいかを文章で書く",
        include: [],
        exclude: [],
      },
    ]);
  });

  it("話題の手がかりの語を読む。topics がなければ空", () => {
    const base = "sources:\n  a:\n    relays: [wss://a.example]\n";
    expect(parseConfig(base).topics).toEqual([]);
    const config = parseConfig(
      `${base}topics:\n  - id: nostrasia\n    name: Nostrasia\n    include: [nostrasia, " のすあじ "]\n`,
    );
    expect(config.topics).toEqual([
      {
        id: "nostrasia",
        name: "Nostrasia",
        description: "",
        include: ["nostrasia", "のすあじ"],
        exclude: [],
      },
    ]);
  });

  it("analyzer がなければ区間は 30 分", () => {
    const config = parseConfig("sources:\n  a:\n    relays: [wss://a.example]\n");
    expect(config.bucketSeconds).toBe(1800);
  });

  it.each([
    ["YAML として壊れている", "sources: [", /YAML/],
    ["sources がない", "analyzer: {}", /sources/],
    ["リレーが空", "sources:\n  a:\n    relays: []\n", /1 本以上/],
    ["URL でない", "sources:\n  a:\n    relays: [relay.example]\n", /wss:\/\//],
    ["リレーの重複", "sources:\n  a:\n    relays: [wss://a.example, wss://a.example]\n", /重複/],
    [
      "未対応の authors",
      "sources:\n  a:\n    relays: [wss://a.example]\n    authors: follows_of:npub1x\n",
      /未対応/,
    ],
    [
      "区間の長さが整数でない",
      "sources:\n  a:\n    relays: [wss://a.example]\nanalyzer:\n  bucket_minutes: 0.5\n",
      /bucket_minutes/,
    ],
    [
      "話題の id がない",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - name: x\n",
      /id/,
    ],
    [
      "話題の id の重複",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a}\n  - {id: x, name: b}\n",
      /重複/,
    ],
    [
      "話題の名前がない",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x}\n",
      /name/,
    ],
    [
      "手がかりの語が文字列でない",
      "sources:\n  a:\n    relays: [wss://a.example]\ntopics:\n  - {id: x, name: a, include: [1]}\n",
      /include/,
    ],
  ])("%s と ConfigError になる", (_name, text, message) => {
    expect(() => parseConfig(text)).toThrow(ConfigError);
    expect(() => parseConfig(text)).toThrow(message);
  });
});

describe("loadConfig", () => {
  it("ファイルがなければ、写して使うよう案内する", () => {
    expect(() => loadConfig("/nonexistent/config.yaml")).toThrow(/config\.example\.yaml/);
  });
});
