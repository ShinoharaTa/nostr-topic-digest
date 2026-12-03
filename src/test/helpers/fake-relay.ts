import type { AddressInfo } from "node:net";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { type WebSocket, WebSocketServer } from "ws";
import type { Filter } from "../../collect/relay-client.js";
import type { NostrEvent } from "../../nostr/event.js";

/** テスト用の署名鍵を作る。 */
export const newKey = () => generateSecretKey();

/** テスト用に署名したイベントを作る(どこにも送らない)。 */
export function signEvent(
  key: Uint8Array,
  fields: { created_at: number; kind?: number; content?: string; tags?: string[][] },
): NostrEvent {
  return finalizeEvent(
    {
      kind: fields.kind ?? 1,
      created_at: fields.created_at,
      content: fields.content ?? "",
      tags: fields.tags ?? [],
    },
    key,
  );
}

/**
 * ローカルで動く偽のリレー。持っているイベントを、REQ のフィルタ(ids / kinds / #e / authors / since / until / limit)に
 * 沿って新しい順に返し、EOSE を送る。受け取ったメッセージはすべて messages に残す。
 */
export class FakeRelay {
  /** リレーが持っているイベント。 */
  events: NostrEvent[] = [];
  /** リレー側の上限。REQ の limit がこれより大きくても、この件数までしか返さない。 */
  maxLimit = Number.POSITIVE_INFINITY;
  /** この回数目以降の REQ には EOSE を返さない(0 は常に返す)。 */
  silentFromRequest = 0;
  /** 設定すると、REQ に CLOSED とこの文言で答える。 */
  closedMessage: string | null = null;
  /** フィルタに関係なく、毎回の応答に混ぜて送る値。 */
  extras: unknown[] = [];
  /** クライアントから受け取ったメッセージ。 */
  readonly messages: unknown[][] = [];
  /** 止めたあとも読める。 */
  readonly url: string;

  private constructor(private readonly server: WebSocketServer) {
    this.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("connection", (socket) => {
      socket.on("message", (data) => this.handle(socket, data.toString()));
    });
  }

  static start(): Promise<FakeRelay> {
    return new Promise((resolve) => {
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      server.once("listening", () => resolve(new FakeRelay(server)));
    });
  }

  /** 受け取った REQ のフィルタ(届いた順)。 */
  get filters(): Filter[] {
    return this.messages.filter((m) => m[0] === "REQ").map((m) => m[2] as Filter);
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      for (const client of this.server.clients) client.terminate();
      this.server.close(() => resolve());
    });
  }

  private handle(socket: WebSocket, text: string): void {
    const message = JSON.parse(text) as unknown[];
    this.messages.push(message);
    if (message[0] !== "REQ") return;

    const subscription = message[1] as string;
    const filter = message[2] as Filter;
    if (this.closedMessage !== null) {
      socket.send(JSON.stringify(["CLOSED", subscription, this.closedMessage]));
      return;
    }
    const matched = this.events
      .filter(
        (e) =>
          (filter.ids === undefined || filter.ids.includes(e.id)) &&
          (filter.kinds === undefined || filter.kinds.includes(e.kind)) &&
          (filter["#e"] === undefined ||
            e.tags.some((tag) => tag[0] === "e" && filter["#e"]?.includes(tag[1] ?? ""))) &&
          (filter.authors === undefined || filter.authors.includes(e.pubkey)) &&
          (filter.since === undefined || e.created_at >= filter.since) &&
          (filter.until === undefined || e.created_at <= filter.until),
      )
      .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
      .slice(0, Math.min(filter.limit, this.maxLimit));
    for (const event of [...matched, ...this.extras]) {
      socket.send(JSON.stringify(["EVENT", subscription, event]));
    }
    const requestNumber = this.filters.length;
    if (this.silentFromRequest === 0 || requestNumber < this.silentFromRequest) {
      socket.send(JSON.stringify(["EOSE", subscription]));
    }
  }
}
