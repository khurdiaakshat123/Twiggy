import { EventEmitter } from "node:events";

export type UserEvent =
  | { type: "cart"; cart: unknown }
  | { type: "order"; order: { order_id: string; status: string } & Record<string, unknown> };

class UserBus {
  private emitter = new EventEmitter();
  constructor() {
    this.emitter.setMaxListeners(0);
  }
  publish(userId: string, event: UserEvent) {
    this.emitter.emit(userId, event);
  }
  subscribe(userId: string, fn: (e: UserEvent) => void): () => void {
    this.emitter.on(userId, fn);
    return () => this.emitter.off(userId, fn);
  }
}

/** In-process pub/sub for live cart and order updates (SSE). */
export const bus = new UserBus();
