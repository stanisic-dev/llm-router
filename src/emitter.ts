/** A tiny typed event emitter. Listeners run in registration order; one that throws does not stop the rest. */
export class Emitter<Events extends object> {
  private listeners = new Map<keyof Events, Set<(e: never) => void>>();
  private errorHandler: (err: unknown) => void;

  constructor(onError: (err: unknown) => void = (err) => console.error("[llm-router] listener failed", err)) {
    this.errorHandler = onError;
  }

  /** Subscribe. Returns a function that unsubscribes. */
  on<K extends keyof Events>(type: K, fn: (e: Events[K]) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn as (e: never) => void);
    return () => this.off(type, fn);
  }

  once<K extends keyof Events>(type: K, fn: (e: Events[K]) => void): () => void {
    const off = this.on(type, (e) => {
      off();
      fn(e);
    });
    return off;
  }

  off<K extends keyof Events>(type: K, fn: (e: Events[K]) => void): void {
    this.listeners.get(type)?.delete(fn as (e: never) => void);
  }

  emit<K extends keyof Events>(type: K, e: Events[K]): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        (fn as (e: Events[K]) => void)(e);
      } catch (err) {
        this.errorHandler(err);
      }
    }
  }

  listenerCount(type: keyof Events): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  clear(): void {
    this.listeners.clear();
  }
}
