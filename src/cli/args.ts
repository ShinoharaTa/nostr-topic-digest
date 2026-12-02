import type { Range } from "../collect/coverage.js";
import { parseLocalTime } from "../time.js";

/** オプションの書き方の誤り。文言だけを出して終了コード 2 で終わる。 */
export class UsageError extends Error {}

export function integerAtLeast(min: number, name: string, value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min) {
    throw new UsageError(`--${name} は ${min} 以上の整数にする(${value} は使えない)`);
  }
  return number;
}

function localTime(name: string, value: string): number {
  const ts = parseLocalTime(value);
  if (ts === null) {
    throw new UsageError(`--${name} は "2026-11-29 08:00" の形で書く(${value} は読めない)`);
  }
  return ts;
}

/**
 * --from と --until から範囲(from 以上 until 未満)を決める。--until を省くといままで。
 * どちらもなければ undefined。
 */
export function rangeFromArgs(
  from: string | undefined,
  until: string | undefined,
  now: number,
): Range | undefined {
  if (from === undefined) {
    if (until !== undefined) throw new UsageError("--until は --from と一緒に使う");
    return undefined;
  }
  const range = {
    from: localTime("from", from),
    until: until === undefined ? now : localTime("until", until),
  };
  if (range.until <= range.from) throw new UsageError("--until は --from より後の時刻にする");
  if (range.until > now) throw new UsageError("--until はいまより前の時刻にする(先の分はない)");
  return range;
}
