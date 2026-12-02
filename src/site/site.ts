/**
 * Cloudflare Pages に置くディレクトリの仕上げ(design.md 14.11 節)。
 * - index.html: 置いてあるページの一覧(各ページの <title> を出す)。
 * - _headers: Pages が応答に付けるヘッダー(スクリプトを動かさない、検索エンジンに載せない、など)。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { escapeHtml } from "../template/render.js";

/** すべての応答に付けるヘッダー(手元のプレビューと同じもの)。 */
export const SITE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": "default-src 'none'; img-src https: http:; style-src 'unsafe-inline'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "no-store",
};

export interface SitePage {
  /** ディレクトリの名前。 */
  readonly slug: string;
  readonly title: string;
}

/** dir の直下で、index.html を持つディレクトリを、名前の順に返す。 */
export function listPages(dir: string): SitePage[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^[a-z0-9][a-z0-9_-]*$/.test(entry.name))
    .filter((entry) => existsSync(join(dir, entry.name, "index.html")))
    .map((entry) => {
      const html = readFileSync(join(dir, entry.name, "index.html"), "utf8");
      const title = /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? entry.name;
      // <title> はすでに置き換え済みの文字列なので、いったん戻してから、出すときに置き換え直す。
      const plain = title
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&");
      return { slug: entry.name, title: plain };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/** 置いてあるページの一覧のページ。 */
export function renderSiteIndex(pages: readonly SitePage[]): string {
  const items = pages
    .map(
      (page) =>
        `<li><a href="./${page.slug}/">${escapeHtml(page.title)}</a><span>${page.slug}</span></li>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>流れのページ</title>
<style>
:root { color-scheme: light dark; --bg: #f5f4f0; --ink: #191919; --ink-2: #6b6b6b; --card: #fff; }
@media (prefers-color-scheme: dark) { :root { --bg: #0e0e0f; --ink: #eee; --ink-2: #9a9a9a; --card: #18181a; } }
body { margin: 0; background: var(--bg); color: var(--ink); font-family: system-ui, -apple-system, "Hiragino Sans", sans-serif; }
main { max-width: 720px; margin: 0 auto; padding: 32px 16px; }
h1 { font-size: 20px; margin: 0 0 16px; }
ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
a { display: block; padding: 14px 16px; border-radius: 12px; background: var(--card); color: inherit; text-decoration: none; font-weight: 650; }
li { position: relative; }
li span { position: absolute; right: 16px; top: 15px; font-size: 12px; color: var(--ink-2); font-weight: 400; }
</style>
</head>
<body>
<main>
<h1>流れのページ</h1>
<ul>
${items || "<li>まだページがない</li>"}
</ul>
</main>
</body>
</html>
`;
}

/** Pages の _headers の中身(すべてのパスに SITE_HEADERS を付ける)。 */
export function renderHeaders(): string {
  return `/*\n${Object.entries(SITE_HEADERS)
    .map(([name, value]) => `  ${name}: ${value}`)
    .join("\n")}\n`;
}

/** dir に index.html と _headers を書く。置いてあるページの一覧を返す。 */
export function finishSite(dir: string): SitePage[] {
  const pages = listPages(dir);
  writeFileSync(join(dir, "index.html"), renderSiteIndex(pages));
  writeFileSync(join(dir, "_headers"), renderHeaders());
  return pages;
}
