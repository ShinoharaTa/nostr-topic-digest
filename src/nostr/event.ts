import { validateEvent, verifyEvent } from "nostr-tools/pure";

/** NIP-01 のイベント。 */
export interface NostrEvent {
  readonly id: string;
  readonly pubkey: string;
  readonly created_at: number;
  readonly kind: number;
  readonly tags: string[][];
  readonly content: string;
  readonly sig: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

/**
 * リレーから届いた値がイベントの形をしていて、ID と署名が正しければイベントとして返す。
 * そうでなければ null(リレーが送ってきたものを、確かめずに保存しない)。
 */
export function parseEvent(raw: unknown): NostrEvent | null {
  if (!validateEvent(raw)) return null;
  const { id, sig } = raw as unknown as Record<string, unknown>;
  if (typeof id !== "string" || !HEX64.test(id)) return null;
  if (typeof sig !== "string" || !HEX128.test(sig)) return null;
  if (!Number.isInteger(raw.created_at) || !Number.isInteger(raw.kind)) return null;
  if (raw.kind < 0 || raw.kind > 65535) return null;

  // 必要な項目だけを新しいオブジェクトに写してから検証する。
  // nostr-tools は検証済みの印をオブジェクトに付けるので、届いた値をそのまま渡すと、
  // 印を引き継いだ値が検証を素通りする。
  const event: NostrEvent = {
    id,
    pubkey: raw.pubkey,
    created_at: raw.created_at,
    kind: raw.kind,
    tags: raw.tags.map((tag) => [...tag]),
    content: raw.content,
    sig,
  };
  if (!verifyEvent(event)) return null;
  return event;
}
