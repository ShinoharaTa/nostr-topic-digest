import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createPreviewServer,
  isAllowed,
  normalizeAddress,
  PreviewError,
  type PreviewOptions,
  parseAllowList,
  resolveRequestPath,
} from "../preview/server.js";

describe("parseAllowList と isAllowed", () => {
  it("IP アドレスとアドレスの範囲を許可する", () => {
    const list = parseAllowList(["10.1.111.5", "100.64.0.0/10", "fd7a:115c:a1e0::/48"], false);
    expect(isAllowed(list, "10.1.111.5")).toBe(true);
    expect(isAllowed(list, "10.1.111.6")).toBe(false);
    expect(isAllowed(list, "100.118.181.72")).toBe(true);
    expect(isAllowed(list, "100.128.0.1")).toBe(false);
    expect(isAllowed(list, "fd7a:115c:a1e0::1")).toBe(true);
    expect(isAllowed(list, "fd7a:115c:a1e1::1")).toBe(false);
  });

  it("IPv4 を IPv6 の形で書いたものも、IPv4 として見る", () => {
    const list = parseAllowList(["10.1.111.5"], false);
    expect(normalizeAddress("::ffff:10.1.111.5")).toBe("10.1.111.5");
    expect(isAllowed(list, "::ffff:10.1.111.5")).toBe(true);
    expect(isAllowed(list, "::ffff:10.1.111.6")).toBe(false);
  });

  it("この Mac 自身は既定で許可する。外せば許可しない", () => {
    expect(isAllowed(parseAllowList([]), "127.0.0.1")).toBe(true);
    expect(isAllowed(parseAllowList([]), "::1")).toBe(true);
    expect(isAllowed(parseAllowList([], false), "127.0.0.1")).toBe(false);
  });

  it("アドレスの分からない端末は許可しない", () => {
    expect(isAllowed(parseAllowList(["0.0.0.0/0"]), undefined)).toBe(false);
    expect(isAllowed(parseAllowList(["0.0.0.0/0"]), "not-an-ip")).toBe(false);
  });

  it.each(["10.1.111", "10.1.111.5/33", "100.64.0.0/x", "::1/129", "10.0.0.0/8/1", "example.com"])(
    "書き方の違うもの(%s)は誤りにする",
    (rule) => {
      expect(() => parseAllowList([rule])).toThrow(PreviewError);
    },
  );
});

describe("resolveRequestPath", () => {
  const root = "/srv/site";

  it("root の中のファイルを指す", () => {
    expect(resolveRequestPath(root, "/nostrasia-2026/index.html")).toBe(
      "/srv/site/nostrasia-2026/index.html",
    );
    expect(resolveRequestPath(root, "/")).toBe("/srv/site");
    expect(resolveRequestPath(root, "/a%20b.html?x=1")).toBe("/srv/site/a b.html");
  });

  it("root の外を指すもの、読めない文字を含むものは null", () => {
    expect(resolveRequestPath(root, "/../etc/passwd")).toBeNull();
    expect(resolveRequestPath(root, "/..%2f..%2fetc%2fpasswd")).toBeNull();
    expect(resolveRequestPath(root, "/a%00.html")).toBeNull();
    expect(resolveRequestPath(root, "/%E0%A4%A")).toBeNull();
    expect(resolveRequestPath(root, "relative")).toBeNull();
    expect(resolveRequestPath(root, "/../site2/x")).toBeNull();
  });
});

describe("createPreviewServer", () => {
  let dir: string;
  let url: string;
  let close: () => Promise<void>;
  let logs: { address: string; status: number }[];

  async function start(extra: Partial<PreviewOptions> = {}) {
    logs = [];
    const server = createPreviewServer({
      root: join(dir, "site"),
      allow: [],
      log: (entry) => logs.push(entry),
      ...extra,
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((done) => server.close(() => done()));
  }

  /** 生のパスで要求する(fetch は「..」を先に畳んでしまうため)。 */
  const raw = (path: string, method = "GET") =>
    new Promise<{ status: number; body: string; headers: Record<string, unknown> }>(
      (done, fail) => {
        const request = httpRequest(`${url}${path}`, { method }, (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () =>
            done({ status: response.statusCode ?? 0, body, headers: response.headers }),
          );
        });
        request.on("error", fail);
        request.end();
      },
    );

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ntd-preview-"));
    mkdirSync(join(dir, "site", "nostrasia-2026"), { recursive: true });
    mkdirSync(join(dir, "site", "empty"), { recursive: true });
    writeFileSync(
      join(dir, "site", "nostrasia-2026", "index.html"),
      "<!doctype html><title>流れ</title>",
    );
    writeFileSync(join(dir, "site", "nostrasia-2026", "shot.png"), "png");
    writeFileSync(join(dir, "site", "secret.sqlite"), "db");
    writeFileSync(join(dir, "outside.txt"), "外");
  });

  afterEach(async () => {
    await close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("許可した端末には、ページと決まった種類のファイルを返す", async () => {
    await start();
    const page = await raw("/nostrasia-2026/");
    expect(page.status).toBe(200);
    expect(page.body).toContain("<title>流れ</title>");
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(page.headers["content-security-policy"]).toBe(
      "default-src 'none'; img-src https: http:; style-src 'unsafe-inline'",
    );
    expect(page.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(page.headers["cache-control"]).toBe("no-store");
    expect((await raw("/nostrasia-2026/shot.png")).headers["content-type"]).toBe("image/png");
    expect(logs.map((entry) => [entry.address, entry.status])).toEqual([
      ["127.0.0.1", 200],
      ["127.0.0.1", 200],
    ]);
  });

  it("index.html のないディレクトリは、ページのあるディレクトリの一覧を出す", async () => {
    await start();
    const listing = await raw("/");
    expect(listing.status).toBe(200);
    expect(listing.body).toContain('<a href="./nostrasia-2026/">nostrasia-2026</a>');
    expect(listing.body).not.toContain("empty");
    expect(listing.body).not.toContain("secret.sqlite");
  });

  it("許可していない端末には 403 を返し、中身を出さない", async () => {
    await start({ allowLoopback: false, allow: ["10.1.111.5"] });
    const denied = await raw("/nostrasia-2026/");
    expect(denied.status).toBe(403);
    expect(denied.body).not.toContain("流れ");
    expect(logs).toEqual([
      { address: "127.0.0.1", method: "GET", path: "/nostrasia-2026/", status: 403 },
    ]);
  });

  it("許可した IP アドレスを書けば、その端末に返す", async () => {
    await start({ allowLoopback: false, allow: ["127.0.0.1"] });
    expect((await raw("/nostrasia-2026/")).status).toBe(200);
  });

  it("root の外、決まっていない種類のファイル、ないファイルは 404", async () => {
    await start();
    expect((await raw("/..%2foutside.txt")).status).toBe(404);
    expect((await raw("/../outside.txt")).status).toBe(404);
    expect((await raw("/secret.sqlite")).status).toBe(404);
    expect((await raw("/none.html")).status).toBe(404);
  });

  it("読むだけ。GET と HEAD 以外は 405", async () => {
    await start();
    const post = await raw("/nostrasia-2026/", "POST");
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe("GET, HEAD");
    const head = await raw("/nostrasia-2026/", "HEAD");
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
  });
});
