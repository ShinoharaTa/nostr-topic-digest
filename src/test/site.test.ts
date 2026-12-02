import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { finishSite, listPages, renderHeaders, renderSiteIndex } from "../site/site.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ntd-site-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function page(slug: string, title: string) {
  mkdirSync(join(dir, slug), { recursive: true });
  writeFileSync(join(dir, slug, "index.html"), `<!doctype html><title>${title}</title>`);
}

describe("finishSite", () => {
  it("index.html を持つディレクトリを一覧にし、題を出す", () => {
    page("nostrasia-2026", "Nostrasia 2026 の流れ");
    page("a-event", "A &amp; B");
    mkdirSync(join(dir, "empty"));
    mkdirSync(join(dir, "Bad Name"));
    writeFileSync(join(dir, "Bad Name", "index.html"), "<title>x</title>");

    expect(listPages(dir)).toEqual([
      { slug: "a-event", title: "A & B" },
      { slug: "nostrasia-2026", title: "Nostrasia 2026 の流れ" },
    ]);
    const pages = finishSite(dir);
    expect(pages).toHaveLength(2);
    const index = readFileSync(join(dir, "index.html"), "utf8");
    expect(index).toContain('<a href="./nostrasia-2026/">Nostrasia 2026 の流れ</a>');
    expect(index).toContain('<a href="./a-event/">A &amp; B</a>');
    expect(index).not.toContain("empty");
    expect(index).not.toContain("Bad Name");
    expect(readFileSync(join(dir, "_headers"), "utf8")).toBe(renderHeaders());
  });

  it("題の HTML は文字として出す", () => {
    expect(renderSiteIndex([{ slug: "x", title: "<script>alert(1)</script>" }])).toContain(
      "&lt;script&gt;alert(1)&lt;/script&gt;",
    );
    expect(renderSiteIndex([])).toContain("まだページがない");
  });
});

describe("renderHeaders", () => {
  it("すべてのパスに、スクリプトを動かさない指定と、検索エンジンに載せない指定を付ける", () => {
    const headers = renderHeaders();
    expect(headers.startsWith("/*\n")).toBe(true);
    expect(headers).toContain(
      "  Content-Security-Policy: default-src 'none'; img-src https: http:; style-src 'unsafe-inline'",
    );
    expect(headers).toContain("  X-Robots-Tag: noindex, nofollow");
    expect(headers).toContain("  X-Frame-Options: DENY");
  });
});
