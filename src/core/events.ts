import { EventEmitter } from "node:events";

export type BusEvent =
  | { type: "conversation.updated"; conversationId: string; status: string; mode: string }
  | { type: "message.created"; conversationId: string; messageId: number; author: string }
  | { type: "timeline.created"; conversationId: string | null; awb: string; eventType: string }
  | { type: "ndr.ingested"; count: number };

/** In-process pub/sub that feeds the console and customer chat over SSE. */
export class EventBus {
  private ee = new EventEmitter();
  constructor() {
    this.ee.setMaxListeners(1000);
  }
  publish(e: BusEvent) {
    this.ee.emit("event", e);
  }
  subscribe(fn: (e: BusEvent) => void): () => void {
    this.ee.on("event", fn);
    return () => this.ee.off("event", fn);
  }
}

/** Serialises work per key (one conversation handled at a time; the app runs as a single instance). */
export class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    try {
      return await next;
    } finally {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
