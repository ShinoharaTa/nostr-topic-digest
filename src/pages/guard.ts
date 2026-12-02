/**
 * Cloudflare Pages の前段の処理: 許可した IP アドレスの端末にだけ返す(functions/_middleware.ts から呼ぶ)。
 *
 * 許可の一覧は、Pages の秘密の値 ALLOWED_IPS に、コンマ区切りで書く(git には入れない)。
 * 値がないとき、読めないときは、誰にも返さない(設定し忘れて公開してしまわないように)。
 * 端末の IP アドレスは、Cloudflare が付ける CF-Connecting-IP から取る(端末からは書き換えられない)。
 */
import { ipAllowed, parseIpRules } from "./ip.js";

export interface GuardEnv {
  readonly ALLOWED_IPS?: string;
}

const DENIED_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
};

/** 許可していない端末への応答。中身は出さない。 */
function denied(reason: string): Response {
  return new Response(`このページは、許可した IP アドレスの端末からだけ見られます。${reason}\n`, {
    status: 403,
    headers: DENIED_HEADERS,
  });
}

export async function guard(
  request: Request,
  env: GuardEnv,
  next: () => Promise<Response>,
): Promise<Response> {
  let rules: ReturnType<typeof parseIpRules>;
  try {
    rules = parseIpRules(env.ALLOWED_IPS ?? "");
  } catch {
    return denied("(許可の一覧の書き方が違う)");
  }
  if (rules.length === 0) return denied("(許可の一覧がない)");
  if (!ipAllowed(request.headers.get("CF-Connecting-IP"), rules)) return denied("");
  return next();
}
