// HTML のページ全体を、端末の幅を指定して PNG に撮る(見た目の確認用。幅 375px と 1280px で撮る)。
// ヘッドレスの Chrome を起動して使う。ページが画像を読み込む場合を除き、外へは通信しない。
//
// 使い方: node tools/shot.mjs <HTML のパスか URL> <出力.png> [--width 375] [--scale 2] [--scheme light|dark]
//         [--top <px> --height <px>](ページの縦の一部だけを撮る)[--anchor <id>](その要素の少し上から撮る)
// Chrome の場所は環境変数 CHROME_PATH で変えられる。
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    width: { type: "string", default: "375" },
    scale: { type: "string" },
    scheme: { type: "string", default: "light" },
    top: { type: "string" },
    height: { type: "string" },
    anchor: { type: "string" },
  },
});
const [target, out] = positionals;
const width = Number(values.width);
const scale = Number(values.scale ?? (width < 768 ? 2 : 1));
const clipTop = values.top === undefined ? undefined : Number(values.top);
const clipHeight = values.height === undefined ? undefined : Number(values.height);
if (
  target === undefined ||
  out === undefined ||
  !Number.isInteger(width) ||
  width < 200 ||
  !(scale > 0) ||
  !["light", "dark"].includes(values.scheme) ||
  (clipTop !== undefined && !(clipTop >= 0)) ||
  (clipHeight !== undefined && !(clipHeight > 0))
) {
  console.error(
    "使い方: node tools/shot.mjs <HTML のパスか URL> <出力.png> [--width 375] [--scale 2] [--scheme light|dark] [--top <px> --height <px>]",
  );
  process.exit(2);
}
const chromePath =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!existsSync(chromePath)) {
  console.error(`Chrome が見つからない(${chromePath})。CHROME_PATH で場所を指定する`);
  process.exit(2);
}
const url = /^https?:\/\//.test(target) ? target : pathToFileURL(resolve(target)).href;

/** 1 枚の画像として撮れる高さの上限(ピクセル)。超えるときは倍率を下げる。 */
const MAX_PIXELS = 16000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const port = 9300 + Math.floor(Math.random() * 600);
const profile = mkdtempSync(join(tmpdir(), "ntd-shot-"));
const chrome = spawn(
  chromePath,
  ["--headless=new", "--disable-gpu", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"],
  { stdio: "ignore" },
);
try {
  let page;
  for (let i = 0; i < 50 && page === undefined; i++) {
    await sleep(200);
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      page = pages.find((entry) => entry.type === "page");
    } catch {}
  }
  if (page === undefined) throw new Error("Chrome につながらない");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.onopen = done;
    socket.onerror = fail;
  });
  let id = 0;
  const waiting = new Map();
  const events = [];
  socket.onmessage = (message) => {
    const data = JSON.parse(message.data);
    if (data.id !== undefined) waiting.get(data.id)?.(data);
    else events.push(data.method);
  };
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      const mine = ++id;
      waiting.set(mine, (data) => (data.error ? fail(new Error(data.error.message)) : done(data.result)));
      socket.send(JSON.stringify({ id: mine, method, params }));
    });
  const evaluate = async (expression) =>
    JSON.parse((await send("Runtime.evaluate", { expression: `JSON.stringify(${expression})` })).result.value);
  const metrics = (height, deviceScaleFactor) =>
    send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: width < 768 });

  await send("Page.enable");
  // 明るい画面と暗い画面のどちらで撮るか(既定は明るい画面。動かしているマシンの設定には寄せない)。
  await send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: values.scheme }],
  });
  await metrics(800, scale);
  await send("Page.navigate", { url });
  for (let i = 0; i < 100 && !events.includes("Page.loadEventFired"); i++) await sleep(100);
  let height = await evaluate("document.documentElement.scrollHeight");
  // ページ全体が画面に入る大きさにしてから、あとから読み込まれる画像を待つ。
  await metrics(height, scale);
  let pending = 0;
  for (let i = 0; i < 100; i++) {
    pending = await evaluate(
      "[...document.images].filter((image) => image.getClientRects().length > 0 && !image.complete).length",
    );
    if (pending === 0) break;
    await sleep(200);
  }
  await sleep(200);
  const [pageWidth, images, broken] = await evaluate(
    "[document.documentElement.scrollWidth, [...document.images].filter((image) => image.getClientRects().length > 0).length, [...document.images].filter((image) => image.getClientRects().length > 0 && image.complete && image.naturalWidth === 0).length]",
  );
  height = await evaluate("document.documentElement.scrollHeight");
  let anchorTop;
  if (values.anchor !== undefined) {
    anchorTop = await evaluate(
      `(() => { const element = document.getElementById(${JSON.stringify(values.anchor)}); return element === null ? null : Math.max(0, Math.round(element.getBoundingClientRect().top + window.scrollY - 60)); })()`,
    );
    if (anchorTop === null) throw new Error(`id が ${values.anchor} の要素がない`);
  }
  const top = Math.min(anchorTop ?? clipTop ?? 0, Math.max(0, height - 1));
  const shotHeight = Math.min(clipHeight ?? height, height - top);
  const used = Math.min(scale, Math.floor((MAX_PIXELS / shotHeight) * 100) / 100);
  await metrics(height, used);
  const shot = await send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: true,
    clip: { x: 0, y: top, width, height: shotHeight, scale: 1 },
  });
  writeFileSync(out, Buffer.from(shot.data, "base64"));
  const overflow = pageWidth > width ? `横に ${pageWidth - width}px はみ出している` : "横のはみ出しなし";
  console.log(
    `${out}: 幅 ${width}px、ページの高さ ${height}px(撮ったのは ${top}〜${top + shotHeight}px)、倍率 ${used}、${values.scheme === "dark" ? "暗い" : "明るい"}画面。${overflow}。見えている画像 ${images} 枚(読み込めなかったもの ${broken} 枚、待ち切れなかったもの ${pending} 枚)`,
  );
  socket.close();
} finally {
  chrome.kill();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
