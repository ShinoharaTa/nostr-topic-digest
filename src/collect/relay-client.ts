import WebSocket from "ws";

/** REQ に渡すフィルタ(NIP-01)。since と until はどちらも「その時刻を含む」。 */
export interface Filter {
  /** イベント ID(小文字 16 進 64 桁)。指定すると、この ID のイベントだけが当たる。 */
  readonly ids?: readonly string[];
  readonly kinds?: readonly number[];
  /** e タグの値(イベント ID)。指定すると、この ID を e タグで指すイベントだけが当たる。 */
  readonly "#e"?: readonly string[];
  /** 投稿者の公開鍵。指定すると、この人たちのイベントだけが当たる。 */
  readonly authors?: readonly string[];
  readonly since?: number;
  readonly until?: number;
  readonly limit: number;
}

/**
 * 1 回の REQ の結果。
 * eose = 保存済みの分を最後まで受け取った、closed = リレーが購読を断った、
 * timeout = 時間内に EOSE が来なかった、error = 接続が切れた。
 */
export interface RequestResult {
  readonly outcome: "eose" | "closed" | "timeout" | "error";
  /** 届いたイベント(未検証)。eose 以外でも、届いていた分は入る。 */
  readonly events: unknown[];
  readonly detail?: string;
}

/**
 * リレーへの読み取り専用の接続。送るのは REQ と CLOSE だけで、EVENT(投稿)は送らない。
 */
export class RelayConnection {
  private nextSubscription = 0;

  private constructor(private readonly socket: WebSocket) {}

  static open(url: string, timeoutMs: number): Promise<RelayConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { handshakeTimeout: timeoutMs });
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new Error(`接続が ${timeoutMs} ms 以内に確立しなかった`));
      }, timeoutMs);
      socket.once("open", () => {
        clearTimeout(timer);
        socket.removeAllListeners("error");
        // 以降のエラーは request の中で拾う。待っていないときのエラーでプロセスを落とさない。
        socket.on("error", () => {});
        resolve(new RelayConnection(socket));
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(new Error(`接続できなかった: ${error.message}`));
      });
    });
  }

  /** REQ を 1 回投げ、EOSE(か失敗)まで待つ。終わったら CLOSE を送る。 */
  request(filter: Filter, timeoutMs: number): Promise<RequestResult> {
    const subscription = `ntd${++this.nextSubscription}`;
    const events: unknown[] = [];
    const socket = this.socket;

    return new Promise((resolve) => {
      const finish = (outcome: RequestResult["outcome"], detail?: string) => {
        clearTimeout(timer);
        socket.off("message", onMessage);
        socket.off("close", onClose);
        socket.off("error", onError);
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify(["CLOSE", subscription]));
        }
        resolve(detail === undefined ? { outcome, events } : { outcome, events, detail });
      };
      const onMessage = (data: WebSocket.RawData) => {
        let message: unknown;
        try {
          message = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (!Array.isArray(message) || message[1] !== subscription) return;
        if (message[0] === "EVENT") {
          events.push(message[2]);
        } else if (message[0] === "EOSE") {
          finish("eose");
        } else if (message[0] === "CLOSED") {
          finish("closed", typeof message[2] === "string" ? message[2] : "");
        }
      };
      const onClose = () => finish("error", "接続が切れた");
      const onError = (error: Error) => finish("error", error.message);
      const timer = setTimeout(
        () => finish("timeout", `${timeoutMs} ms 以内に EOSE が来なかった`),
        timeoutMs,
      );

      if (socket.readyState !== WebSocket.OPEN) {
        finish("error", "接続が切れている");
        return;
      }
      socket.on("message", onMessage);
      socket.once("close", onClose);
      socket.once("error", onError);
      socket.send(JSON.stringify(["REQ", subscription, filter]));
    });
  }

  close(): void {
    this.socket.close();
  }
}
