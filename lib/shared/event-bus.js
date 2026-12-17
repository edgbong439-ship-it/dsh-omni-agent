/**
 * In-process local event bus. It is always available; the DSH adapter uses it
 * for fallback delivery when native Session wake (`agent.followup`) is not
 * possible and also emits `omni/event` on Cordis plus an optional callback.
 */
export class EventBus {
    listeners = new Map();
    history = [];
    onListenerError;
    historyLimit;
    constructor(options = {}) {
        this.historyLimit = options.historyLimit ?? 100;
        this.onListenerError = options.onListenerError;
    }
    on(kind, listener) {
        let set = this.listeners.get(kind);
        if (!set) {
            set = new Set();
            this.listeners.set(kind, set);
        }
        set.add(listener);
        return () => this.off(kind, listener);
    }
    off(kind, listener) {
        const set = this.listeners.get(kind);
        if (!set)
            return;
        set.delete(listener);
        if (set.size === 0)
            this.listeners.delete(kind);
    }
    emit(event) {
        if (!event || typeof event.kind !== 'string' || event.kind === '')
            throw new TypeError('event.kind must be a non-empty string');
        this.history.push(event);
        if (this.history.length > this.historyLimit)
            this.history.splice(0, this.history.length - this.historyLimit);
        const targets = new Set();
        for (const listener of this.listeners.get(event.kind) ?? [])
            targets.add(listener);
        for (const listener of this.listeners.get('*') ?? [])
            targets.add(listener);
        for (const listener of targets) {
            try {
                const result = listener(event);
                if (result && typeof result.catch === 'function') {
                    ;
                    result.catch((error) => this.report(error, event));
                }
            }
            catch (error) {
                this.report(error, event);
            }
        }
    }
    report(error, event) {
        if (this.onListenerError)
            this.onListenerError(error, event);
    }
    /** Convenience for the Session-scoped notification fallback. */
    notifySession(sessionId, payload) {
        const event = { ...payload, kind: payload.kind ?? 'session.notify', ...(sessionId ? { sessionId } : {}) };
        this.emit(event);
        return event;
    }
    recent(kind) {
        return kind ? this.history.filter((event) => event.kind === kind) : [...this.history];
    }
    clear() {
        this.listeners.clear();
        this.history.length = 0;
    }
}
//# sourceMappingURL=event-bus.js.map