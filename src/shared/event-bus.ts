export interface OmniEvent {
  kind: string
  sessionId?: string
  senderId?: string
  recipient?: string
  [key: string]: unknown
}

type Listener = (event: OmniEvent) => void | Promise<void>

/**
 * In-process local event bus. It is always available; the DSH adapter uses it
 * for fallback delivery when native Session wake (`agent.followup`) is not
 * possible and also emits `omni/event` on Cordis plus an optional callback.
 */
export class EventBus {
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly history: OmniEvent[] = []
  private readonly onListenerError?: (error: unknown, event: OmniEvent) => void
  private readonly historyLimit: number

  constructor(options: { historyLimit?: number; onListenerError?: (error: unknown, event: OmniEvent) => void } = {}) {
    this.historyLimit = options.historyLimit ?? 100
    this.onListenerError = options.onListenerError
  }

  on(kind: string, listener: Listener): () => void {
    let set = this.listeners.get(kind)
    if (!set) { set = new Set(); this.listeners.set(kind, set) }
    set.add(listener)
    return () => this.off(kind, listener)
  }

  off(kind: string, listener: Listener): void {
    const set = this.listeners.get(kind)
    if (!set) return
    set.delete(listener)
    if (set.size === 0) this.listeners.delete(kind)
  }

  emit(event: OmniEvent): void {
    if (!event || typeof event.kind !== 'string' || event.kind === '') throw new TypeError('event.kind must be a non-empty string')
    this.history.push(event)
    if (this.history.length > this.historyLimit) this.history.splice(0, this.history.length - this.historyLimit)
    const targets = new Set<Listener>()
    for (const listener of this.listeners.get(event.kind) ?? []) targets.add(listener)
    for (const listener of this.listeners.get('*') ?? []) targets.add(listener)
    for (const listener of targets) {
      try {
        const result = listener(event)
        if (result && typeof (result as Promise<void>).catch === 'function') {
          ;(result as Promise<void>).catch((error) => this.report(error, event))
        }
      } catch (error) {
        this.report(error, event)
      }
    }
  }

  private report(error: unknown, event: OmniEvent): void {
    if (this.onListenerError) this.onListenerError(error, event)
  }

  /** Convenience for the Session-scoped notification fallback. */
  notifySession(sessionId: string | undefined, payload: Omit<OmniEvent, 'kind'> & { kind?: string }): OmniEvent {
    const event: OmniEvent = { ...payload, kind: payload.kind ?? 'session.notify', ...(sessionId ? { sessionId } : {}) }
    this.emit(event)
    return event
  }

  recent(kind?: string): OmniEvent[] {
    return kind ? this.history.filter((event) => event.kind === kind) : [...this.history]
  }

  clear(): void {
    this.listeners.clear()
    this.history.length = 0
  }
}
