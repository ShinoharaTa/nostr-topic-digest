/**
 * IP アドレスが、許可した IP アドレスとアドレスの範囲に入るかを調べる(Node の機能を使わない。
 * Cloudflare Pages の前段の処理と、手元のプレビューの両方で使う)。
 *
 * 書き方は「10.1.111.5」「100.64.0.0/10」「2001:db8::1」「2001:db8::/32」。
 */

export class IpRuleError extends Error {}

interface Parsed {
  readonly family: 4 | 6;
  readonly value: bigint;
}

function parseIPv4(text: string): bigint | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const number = Number(part);
    if (number > 255 || (part.length > 1 && part.startsWith("0"))) return null;
    value = (value << 8n) | BigInt(number);
  }
  return value;
}

function parseIPv6(text: string): bigint | null {
  if (text.includes("%")) return null;
  let body = text;
  // 末尾が IPv4 の書き方(::ffff:10.0.0.1)なら、16 進 2 つに直す。
  const v4 = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(body);
  if (v4 !== null) {
    const tail = parseIPv4(v4[2] as string);
    if (tail === null) return null;
    body = `${v4[1]}${(tail >> 16n).toString(16)}:${(tail & 0xffffn).toString(16)}`;
  }
  const halves = body.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":"));
  const head = parse(halves[0] as string);
  const tail = halves.length === 2 ? parse(halves[1] as string) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [
    ...head,
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"),
    ...tail,
  ];
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return value;
}

/** IP アドレスを読む。IPv4 を IPv6 の形で書いたもの(::ffff:10.0.0.1)は IPv4 として読む。読めなければ null。 */
export function parseIp(text: string): Parsed | null {
  const trimmed = text.trim();
  const v4 = parseIPv4(trimmed);
  if (v4 !== null) return { family: 4, value: v4 };
  const v6 = parseIPv6(trimmed);
  if (v6 === null) return null;
  if (v6 >> 32n === 0xffffn) return { family: 4, value: v6 & 0xffffffffn };
  return { family: 6, value: v6 };
}

export interface IpRule {
  readonly family: 4 | 6;
  readonly network: bigint;
  readonly prefix: number;
}

/** 許可の書き方を読む。書き方が違えば IpRuleError。 */
export function parseIpRule(text: string): IpRule {
  const rule = text.trim();
  const [address = "", prefixText, extra] = rule.split("/");
  const parsed = parseIp(address);
  if (parsed === null || extra !== undefined || address.includes("::ffff:")) {
    throw new IpRuleError(
      `許可する IP アドレスの書き方が違う: ${rule}(例: 10.1.111.5、100.64.0.0/10)`,
    );
  }
  const bits = parsed.family === 4 ? 32 : 128;
  if (prefixText !== undefined && (!/^\d{1,3}$/.test(prefixText) || Number(prefixText) > bits)) {
    throw new IpRuleError(`アドレスの範囲の長さが違う: ${rule}(IPv4 は 0〜32、IPv6 は 0〜128)`);
  }
  const prefix = prefixText === undefined ? bits : Number(prefixText);
  const shift = BigInt(bits - prefix);
  return { family: parsed.family, network: (parsed.value >> shift) << shift, prefix };
}

/** コンマか空白で区切った許可の一覧を読む。空なら空の一覧。 */
export function parseIpRules(text: string): IpRule[] {
  return text
    .split(/[\s,]+/)
    .filter((rule) => rule !== "")
    .map(parseIpRule);
}

/** address が rules のどれかに入るか。読めないアドレスは入らない。 */
export function ipAllowed(address: string | null | undefined, rules: readonly IpRule[]): boolean {
  if (address === null || address === undefined) return false;
  const parsed = parseIp(address);
  if (parsed === null) return false;
  const bits = parsed.family === 4 ? 32 : 128;
  return rules.some((rule) => {
    if (rule.family !== parsed.family) return false;
    const shift = BigInt(bits - rule.prefix);
    return (parsed.value >> shift) << shift === rule.network;
  });
}

/** この Mac 自身(127.0.0.0/8 と ::1)。 */
export const LOOPBACK_RULES: readonly IpRule[] = [parseIpRule("127.0.0.0/8"), parseIpRule("::1")];
