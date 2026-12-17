export interface OmniEvent {
    kind: string;
    sessionId?: string;
    senderId?: string;
    recipient?: string;
    [key: string]: unknown;
}
type Listener = (event: OmniEvent) => void | Promise<void>;
/**
 * In-process local event bus. It is always available; the DSH adapter uses it
 * for fallback delivery when native Session wake (`agent.followup`) is not
 * possible and also emits `omni/event` on Cordis plus an optional callback.
 */
export declare class EventBus {
    private readonly listeners;
    private readonly history;
    private readonly onListenerError?;
    private readonly historyLimit;
    constructor(options?: {
        historyLimit?: number;
        onListenerError?: (error: unknown, event: OmniEvent) => void;
    });
    on(kind: string, listener: Listener): () => void;
    off(kind: string, listener: Listener): void;
    emit(event: OmniEvent): void;
    private report;
    /** Convenience for the Session-scoped notification fallback. */
    notifySession(sessionId: string | undefined, payload: Omit<OmniEvent, 'kind'> & {
        kind?: string;
    }): OmniEvent;
    recent(kind?: string): OmniEvent[];
    clear(): void;
}
export {};
//# sourceMappingURL=event-bus.d.ts.map