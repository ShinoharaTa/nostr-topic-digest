import { existsSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { finishSite } from "../site/site.js";
import { UsageError } from "./args.js";

const USAGE = `使い方: npm run site -- [--dir data/site]

Cloudflare Pages に置くディレクトリを仕上げる。置いてあるページの一覧(index.html)と、
応答に付けるヘッダーの指定(_headers)を書く。ページは先に npm run flow -- ... --publish で書き出しておく。

  --dir <path>   仕上げるディレクトリ(既定: data/site)
  --help         この説明を出す

置くとき(許可する IP アドレスは、Pages の秘密の値 ALLOWED_IPS に書いておく):
  npx wrangler pages deploy data/site --project-name nostr-topic-digest --branch main`;

function main(): void {
  const { values } = parseArgs({
    options: {
      dir: { type: "string", default: "data/site" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (!existsSync(values.dir) || !statSync(values.dir).isDirectory()) {
    throw new UsageError(`${values.dir} がない。先に npm run flow で書き出す`);
  }
  const pages = finishSite(values.dir);
  console.log(
    `${values.dir}: ページ ${pages.length} 個の一覧(index.html)と、ヘッダーの指定(_headers)を書いた`,
  );
  for (const page of pages) console.log(`  /${page.slug}/  ${page.title}`);
}

try {
  main();
} catch (error) {
  if (error instanceof UsageError) {
    console.error(error.message);
    process.exitCode = 2;
  } else if (error instanceof TypeError && "code" in error) {
    console.error(`${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
  } else {
    throw error;
  }
}
