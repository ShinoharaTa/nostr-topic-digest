/**
 * Cloudflare Pages の前段の処理。サイト全体(静的なファイルを含む)の前で動き、
 * 許可した IP アドレスの端末にだけ返す。中身は src/pages/guard.ts。
 */
import { type GuardEnv, guard } from "../src/pages/guard.js";

interface Context {
  readonly request: Request;
  readonly env: GuardEnv;
  readonly next: () => Promise<Response>;
}

export const onRequest = (context: Context): Promise<Response> =>
  guard(context.request, context.env, () => context.next());
