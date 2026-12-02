/**
 * 書き出したページを、この Mac から配信するプレビュー用のサーバー(Cloudflare に置く前の確認用)。
 *
 * - 許可した IP アドレス(とアドレスの範囲)の端末にだけ返し、それ以外には 403 を返す。
 *   この Mac 自身(127.0.0.1 と ::1)は、既定で許可する。
 * - 読むだけ(GET と HEAD)。配信するのは、指定したディレクトリの中のファイルだけ。
 * - ページと同じく、スクリプトを動かさない指定を付ける。検索エンジンに載せない指定も付ける。
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BlockList, isIPv4, isIPv6 } from "node:net";
import { extname, join, resolve, sep } from "node:path";

export class PreviewError extends Error {}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
};

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": "default-src 'none'; img-src https: http:; style-src 'unsafe-inline'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "no-store",
};

/** IPv4 を IPv6 の形で書いたもの(::ffff:10.0.0.1)は、IPv4 に直す。 */
export function normalizeAddress(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return mapped?.[1] ?? address;
}

/**
 * 許可する IP アドレスの一覧を作る。書き方は「10.1.111.5」「100.64.0.0/10」「fd7a::/48」。
 * allowLoopback が true なら、この Mac 自身(127.0.0.0/8 と ::1)も許可する。
 */
export function parseAllowList(rules: readonly string[], allowLoopback = true): BlockList {
  const list = new BlockList();
  if (allowLoopback) {
    list.addSubnet("127.0.0.0", 8, "ipv4");
    list.addAddress("::1", "ipv6");
  }
  for (const raw of rules) {
    const rule = raw.trim();
    if (rule === "") continue;
    const [address = "", prefixText, extra] = rule.split("/");
    const type = isIPv4(address) ? "ipv4" : isIPv6(address) ? "ipv6" : null;
    if (type === null || extra !== undefined) {
      throw new PreviewError(
        `許可する IP アドレスの書き方が違う: ${rule}(例: 10.1.111.5、100.64.0.0/10)`,
      );
    }
    if (prefixText === undefined) {
      list.addAddress(address, type);
      continue;
    }
    const prefix = Number(prefixText);
    const max = type === "ipv4" ? 32 : 128;
    if (!/^\d+$/.test(prefixText) || prefix < 0 || prefix > max) {
      throw new PreviewError(`アドレスの範囲の長さが違う: ${rule}(IPv4 は 0〜32、IPv6 は 0〜128)`);
    }
    list.addSubnet(address, prefix, type);
  }
  return list;
}

/** 端末の IP アドレスが、許可した一覧に入っているか。 */
export function isAllowed(list: BlockList, address: string | undefined): boolean {
  if (address === undefined) return false;
  const normalized = normalizeAddress(address);
  if (isIPv4(normalized)) return list.check(normalized, "ipv4");
  if (isIPv6(normalized)) return list.check(normalized, "ipv6");
  return false;
}

/**
 * URL のパスを、root の中のファイルのパスにする。root の外を指すもの、読めない文字を含むものは null。
 * 「/」で終わるパスは、そのディレクトリを指す。
 */
export function resolveRequestPath(root: string, urlPath: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(urlPath.split("?")[0] ?? "");
  } catch {
    return null;
  }
  if (path.includes("\0") || !path.startsWith("/")) return null;
  const base = resolve(root);
  const target = resolve(base, `.${path}`);
  if (target !== base && !target.startsWith(base + sep)) return null;
  return target;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.codePointAt(0)};`);
}

export interface PreviewOptions {
  /** 配信するディレクトリ。 */
  readonly root: string;
  /** 許可する IP アドレスとアドレスの範囲。 */
  readonly allow: readonly string[];
  /** この Mac 自身を許可するか。既定は true。 */
  readonly allowLoopback?: boolean;
  /** 1 回の要求ごとに呼ぶ(記録用)。 */
  readonly log?: (entry: { address: string; method: string; path: string; status: number }) => void;
}

/** プレビュー用のサーバーを作る(listen はしない)。 */
export function createPreviewServer(options: PreviewOptions): Server {
  const allowList = parseAllowList(options.allow, options.allowLoopback ?? true);
  const root = resolve(options.root);

  const send = (
    request: IncomingMessage,
    response: ServerResponse,
    status: number,
    body: string,
    type = "text/plain; charset=utf-8",
  ) => {
    response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type });
    response.end(request.method === "HEAD" ? undefined : body);
    options.log?.({
      address: normalizeAddress(request.socket.remoteAddress ?? "?"),
      method: request.method ?? "?",
      path: request.url ?? "",
      status,
    });
  };

  return createServer(async (request, response) => {
    if (!isAllowed(allowList, request.socket.remoteAddress)) {
      send(
        request,
        response,
        403,
        "このプレビューは、許可した IP アドレスの端末からだけ見られます。\n",
      );
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("Allow", "GET, HEAD");
      send(request, response, 405, "読むだけのサーバーです。\n");
      return;
    }
    const target = resolveRequestPath(root, request.url ?? "/");
    if (target === null) {
      send(request, response, 404, "見つかりません。\n");
      return;
    }
    try {
      let file = target;
      let info = await stat(file);
      if (info.isDirectory()) {
        const index = join(file, "index.html");
        try {
          info = await stat(index);
          file = index;
        } catch {
          // index.html のないディレクトリは、ページのあるディレクトリの一覧を出す。
          const entries = await readdir(file, { withFileTypes: true });
          const pages: string[] = [];
          for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            try {
              await stat(join(file, entry.name, "index.html"));
              pages.push(entry.name);
            } catch {}
          }
          const items = pages
            .sort()
            .map(
              (name) => `<li><a href="./${encodeURIComponent(name)}/">${escapeHtml(name)}</a></li>`,
            )
            .join("");
          send(
            request,
            response,
            200,
            `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>プレビュー</title><body style="font-family: system-ui, sans-serif; margin: 24px;"><h1 style="font-size: 18px;">プレビュー</h1><ul>${items || "<li>ページがまだない</li>"}</ul></body>`,
            "text/html; charset=utf-8",
          );
          return;
        }
      }
      if (!info.isFile()) {
        send(request, response, 404, "見つかりません。\n");
        return;
      }
      const type = CONTENT_TYPES[extname(file).toLowerCase()];
      if (type === undefined) {
        send(request, response, 404, "見つかりません。\n");
        return;
      }
      response.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": type,
        "Content-Length": info.size,
      });
      options.log?.({
        address: normalizeAddress(request.socket.remoteAddress ?? "?"),
        method: request.method,
        path: request.url ?? "",
        status: 200,
      });
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      createReadStream(file).pipe(response);
    } catch {
      send(request, response, 404, "見つかりません。\n");
    }
  });
}
