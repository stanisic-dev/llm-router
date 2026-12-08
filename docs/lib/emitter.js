/** A tiny typed event emitter. Listeners run in registration order; one that throws does not stop the rest. */
export class Emitter {
    listeners = new Map();
    errorHandler;
    constructor(onError = (err) => console.error("[llm-router] listener failed", err)) {
        this.errorHandler = onError;
    }
    /** Subscribe. Returns a function that unsubscribes. */
    on(type, fn) {
        let set = this.listeners.get(type);
        if (!set) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(fn);
        return () => this.off(type, fn);
    }
    once(type, fn) {
        const off = this.on(type, (e) => {
            off();
            fn(e);
        });
        return off;
    }
    off(type, fn) {
        this.listeners.get(type)?.delete(fn);
    }
    emit(type, e) {
        const set = this.listeners.get(type);
        if (!set)
            return;
        for (const fn of [...set]) {
            try {
                fn(e);
            }
            catch (err) {
                this.errorHandler(err);
            }
        }
    }
    listenerCount(type) {
        return this.listeners.get(type)?.size ?? 0;
    }
    clear() {
        this.listeners.clear();
    }
}
