/**
 * ID で指した 1 件の投稿と、その作者の削除依頼(kind 5)を、リレーに読み取りに行く(design.md 10 章、削除・追加の依頼)。
 * 送るのは REQ と CLOSE だけ。フィルタは {"ids": [ID]} と {"kinds": [5], "#e": [ID]} で、limit は小さくする。
 * 届いたイベントは ID と署名を確かめ(NIP-01)、削除依頼は作者が同じものだけを使う(NIP-09)。
 */
import { type NostrEvent, parseEvent } from "../nostr/event.js";
import { RelayConnection } from "./relay-client.js";

/** 削除依頼を探すときの limit。作者で絞るので、ふつうは 1 件か 0 件。 */
const DELETION_LIMIT = 10;

export interface LookupOptions {
  /** 読みに行くリレー。前から順に試す。 */
  readonly relays: readonly string[];
  /** 探す投稿の ID(小文字 16 進 64 桁)。 */
  readonly id: string;
  /**
   * 分かっていれば、投稿の作者(手元の投稿か、nevent の author)。削除依頼を作者で絞るのに使う。
   * 投稿が届けば、届いた投稿の作者を使う(ID と署名で確かめられるので、こちらが正しい)。
   */
  readonly author?: string;
  /** 分かっていれば、投稿の kind(nevent の kind)。届いた投稿と違えば、そのことを notes に残す。 */
  readonly kind?: number;
  /** 投稿そのものを取りに行くか(手元にあれば取りに行かなくてよい)。 */
  readonly fetchEvent: boolean;
  readonly connectTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

export interface LookupResult {
  /** 届いた投稿(ID と署名を確かめたもの)。見つからないか、取りに行かなければ null。 */
  readonly event: NostrEvent | null;
  /** 投稿が届いたリレー。 */
  readonly eventRelay: string | null;
  /** 削除依頼と比べた作者。分からなければ null(削除依頼は確かめられない)。 */
  readonly author: string | null;
  /** 作者が同じ削除依頼と、それが届いたリレー。見つかったら、残りのリレーには行かない。 */
  readonly deletions: readonly { readonly event: NostrEvent; readonly relay: string }[];
  /** nevent の手がかりと、届いた投稿の食い違い。 */
  readonly notes: readonly string[];
  /** 投げた REQ の回数。 */
  readonly requests: number;
  /** リレーごとの失敗の理由。 */
  readonly errors: readonly string[];
}

/** 投稿と削除依頼を探す。リレーに書き込むことはない。 */
export async function lookupEvent(options: LookupOptions): Promise<LookupResult> {
  const { id } = options;
  let event: NostrEvent | null = null;
  let eventRelay: string | null = null;
  let author = options.author ?? null;
  /** 届いた、この ID を指す削除依頼(作者はあとで比べる)。 */
  const candidates = new Map<string, { event: NostrEvent; relay: string }>();
  const notes: string[] = [];
  const errors: string[] = [];
  let requests = 0;

  const byAuthor = () =>
    author === null ? [] : [...candidates.values()].filter((d) => d.event.pubkey === author);

  for (const url of options.relays) {
    if (byAuthor().length > 0) break;
    let connection: RelayConnection | undefined;
    try {
      connection = await RelayConnection.open(url, options.connectTimeoutMs ?? 10_000);
      const timeout = options.requestTimeoutMs ?? 15_000;

      if (options.fetchEvent && event === null) {
        const result = await connection.request({ ids: [id], limit: 1 }, timeout);
        requests++;
        for (const raw of result.events) {
          const candidate = parseEvent(raw);
          if (candidate === null || candidate.id !== id) continue;
          if (options.author !== undefined && candidate.pubkey !== options.author) {
            notes.push("nevent の author と、届いた投稿の作者が違う(届いた投稿の作者を使う)");
          }
          if (options.kind !== undefined && candidate.kind !== options.kind) {
            notes.push(
              `nevent の kind ${options.kind} と、届いた投稿の kind ${candidate.kind} が違う`,
            );
          }
          event = candidate;
          eventRelay = url;
          author = candidate.pubkey;
          break;
        }
        if (result.outcome !== "eose") {
          errors.push(`${url}: ${result.outcome}: ${result.detail ?? ""}`);
        }
      }

      // 作者が分かっていれば作者で絞る(他人の kind 5 で limit が埋まらないように)。
      const result = await connection.request(
        author === null
          ? { kinds: [5], "#e": [id], limit: DELETION_LIMIT }
          : { kinds: [5], "#e": [id], authors: [author], limit: DELETION_LIMIT },
        timeout,
      );
      requests++;
      for (const raw of result.events) {
        const candidate = parseEvent(raw);
        if (candidate === null || candidate.kind !== 5) continue;
        if (!candidate.tags.some((tag) => tag[0] === "e" && tag[1] === id)) continue;
        if (!candidates.has(candidate.id))
          candidates.set(candidate.id, { event: candidate, relay: url });
      }
      if (result.outcome !== "eose") {
        errors.push(`${url}: ${result.outcome}: ${result.detail ?? ""}`);
      }
    } catch (cause) {
      errors.push(`${url}: ${(cause as Error).message}`);
    } finally {
      connection?.close();
    }
  }

  return {
    event,
    eventRelay,
    author,
    // NIP-09: 削除依頼と投稿の作者が同じものだけを使う。
    deletions: byAuthor(),
    notes,
    requests,
    errors,
  };
}
