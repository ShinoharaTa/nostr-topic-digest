import type { Db } from "../db/database.js";
import { parseEvent } from "../nostr/event.js";
import { RelayConnection } from "./relay-client.js";

/** 1 回の REQ で頼む人数の上限。 */
const AUTHORS_PER_REQUEST = 100;
/** 保存する名前と画像 URL の長さの上限(文字数)。出すときは別に整える(nostr-flow-page の src/flow/text.ts)。 */
const MAX_NAME_CHARS = 200;
const MAX_URL_CHARS = 500;

export interface ProfilesOptions {
  readonly db: Db;
  /** 取りに行くリレー。前から順に試し、全員ぶん取れたらそこでやめる。 */
  readonly relays: readonly string[];
  readonly pubkeys: readonly string[];
  /** いまの時刻(秒)。 */
  readonly now: number;
  readonly connectTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

export interface ProfilesReport {
  /** 頼んだ人数。 */
  readonly requested: number;
  /** プロフィールが届いた人数。 */
  readonly found: number;
  /** 新しく入れたか、新しい内容に書き換えた人数。 */
  readonly saved: number;
  /** 投げた REQ の回数。 */
  readonly requests: number;
  /** リレーごとの失敗の理由。 */
  readonly errors: readonly string[];
}

function cut(value: unknown, max: number): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return [...value.trim()].slice(0, max).join("");
}

/**
 * pubkeys のプロフィール(kind 0)をリレーから読み取り、profiles に保存する(design.md 4.1 節)。
 * 送るのは REQ と CLOSE だけ。同じ人のものが複数届いたら、created_at の新しいほうを使う(NIP-01)。
 * すでに持っているものより古いプロフィールでは書き換えない(同じものなら書き直す。項目を足したときに埋めるため)。
 */
export async function collectProfiles(options: ProfilesOptions): Promise<ProfilesReport> {
  const { db, now } = options;
  const wanted = [...new Set(options.pubkeys)];
  const latest = new Map<
    string,
    { at: number; id: string; name: string | null; picture: string | null; bot: boolean }
  >();
  const errors: string[] = [];
  let requests = 0;

  for (const url of options.relays) {
    const missing = wanted.filter((pubkey) => !latest.has(pubkey));
    if (missing.length === 0) break;
    let connection: RelayConnection | undefined;
    try {
      connection = await RelayConnection.open(url, options.connectTimeoutMs ?? 10_000);
      for (let i = 0; i < missing.length; i += AUTHORS_PER_REQUEST) {
        const authors = missing.slice(i, i + AUTHORS_PER_REQUEST);
        const result = await connection.request(
          { kinds: [0], authors, limit: authors.length },
          options.requestTimeoutMs ?? 15_000,
        );
        requests++;
        for (const raw of result.events) {
          const event = parseEvent(raw);
          if (event === null || event.kind !== 0 || !authors.includes(event.pubkey)) continue;
          let profile: unknown;
          try {
            profile = JSON.parse(event.content);
          } catch {
            continue;
          }
          // kind 0 の中身は項目の集まり。配列や文字列は使わない。
          if (typeof profile !== "object" || profile === null || Array.isArray(profile)) continue;
          const fields = profile as Record<string, unknown>;
          const old = latest.get(event.pubkey);
          // 同じ時刻なら、ID の小さいほうを残す。
          if (
            old !== undefined &&
            (old.at > event.created_at || (old.at === event.created_at && old.id <= event.id))
          ) {
            continue;
          }
          const picture = cut(fields.picture, MAX_URL_CHARS);
          latest.set(event.pubkey, {
            at: event.created_at,
            id: event.id,
            name: cut(fields.display_name, MAX_NAME_CHARS) ?? cut(fields.name, MAX_NAME_CHARS),
            picture: picture !== null && /^https?:\/\//.test(picture) ? picture : null,
            // NIP-24: 自動で投稿しているアカウントは bot: true を書いてよい。
            bot: fields.bot === true,
          });
        }
        if (result.outcome !== "eose") {
          errors.push(`${url}: ${result.outcome}: ${result.detail ?? ""}`);
          break;
        }
      }
    } catch (cause) {
      errors.push(`${url}: ${(cause as Error).message}`);
    } finally {
      connection?.close();
    }
  }

  const upsert = db.prepare(
    `INSERT INTO profiles (pubkey, name, picture, bot, event_created_at, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (pubkey) DO UPDATE SET
       name = excluded.name, picture = excluded.picture, bot = excluded.bot,
       event_created_at = excluded.event_created_at, fetched_at = excluded.fetched_at
     WHERE excluded.event_created_at >= profiles.event_created_at`,
  );
  let saved = 0;
  db.transaction(() => {
    for (const [pubkey, profile] of latest) {
      saved += upsert.run(
        pubkey,
        profile.name,
        profile.picture,
        profile.bot ? 1 : 0,
        profile.at,
        now,
      ).changes;
    }
  })();
  return { requested: wanted.length, found: latest.size, saved, requests, errors };
}
