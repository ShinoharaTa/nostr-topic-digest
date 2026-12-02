import { existsSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { parseArgs } from "node:util";
import { createPreviewServer, PreviewError } from "../preview/server.js";
import { integerAtLeast, UsageError } from "./args.js";

const USAGE = `使い方: npm run preview -- --allow <IP アドレス>[,<IP アドレス>...] [オプション]

書き出したページを、この Mac から配信する(Cloudflare に置く前の確認用)。
許可した IP アドレスの端末にだけ返し、それ以外には 403 を返す。この Mac 自身からは、いつでも見られる。

  --allow <list>      許可する IP アドレスとアドレスの範囲を、コンマで区切って書く
                      (例: 10.1.111.5、100.64.0.0/10)。書かなければ、この Mac 自身だけ
  --dir <path>        配信するディレクトリ(既定: data/site)
  --host <address>    待ち受けるアドレス(既定: 0.0.0.0 = この Mac のすべてのアドレス)
  --port <n>          待ち受けるポート(既定: 8787)
  --help              この説明を出す

先に書き出しておく:
  npm run flow -- --config events/nostrasia-2026.yaml --digest nostrasia-2026 --publish --out data/site/nostrasia-2026/index.html`;

function main(): void {
  const { values } = parseArgs({
    options: {
      allow: { type: "string", default: "" },
      dir: { type: "string", default: "data/site" },
      host: { type: "string", default: "0.0.0.0" },
      port: { type: "string", default: "8787" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const port = integerAtLeast(1, "port", values.port);
  if (port > 65535) throw new UsageError("--port は 65535 以下にする");
  if (!existsSync(values.dir) || !statSync(values.dir).isDirectory()) {
    throw new UsageError(`${values.dir} がない。先に npm run flow で書き出す`);
  }
  const allow = values.allow
    .split(",")
    .map((rule) => rule.trim())
    .filter((rule) => rule !== "");

  const server = createPreviewServer({
    root: values.dir,
    allow,
    log: (entry) => {
      const time = new Date().toLocaleTimeString("ja-JP", { hourCycle: "h23" });
      const mark = entry.status === 403 ? "  ← 許可していない IP アドレス" : "";
      console.log(`${time} ${entry.address} ${entry.method} ${entry.path} ${entry.status}${mark}`);
    },
  });
  server.on("error", (error) => {
    console.error(`待ち受けられなかった: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, values.host, () => {
    console.log(`プレビュー: ${values.dir} を配信している(読むだけ)`);
    console.log(
      `許可している端末: この Mac 自身${allow.length > 0 ? `、${allow.join("、")}` : ""}`,
    );
    const addresses =
      values.host === "0.0.0.0"
        ? Object.entries(networkInterfaces()).flatMap(([name, list]) =>
            (list ?? [])
              .filter((address) => address.family === "IPv4")
              .map((address) => ({ name, address: address.address })),
          )
        : [{ name: "", address: values.host }];
    for (const { name, address } of addresses) {
      console.log(`  http://${address}:${port}/${name === "" ? "" : `  (${name})`}`);
    }
    console.log("止めるときは Ctrl+C");
  });
}

try {
  main();
} catch (error) {
  if (error instanceof UsageError || error instanceof PreviewError) {
    console.error(error.message);
    process.exitCode = 2;
  } else if (error instanceof TypeError && "code" in error) {
    console.error(`${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
  } else {
    throw error;
  }
}
