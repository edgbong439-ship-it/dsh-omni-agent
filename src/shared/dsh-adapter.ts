import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ContextLike, ToolExecutionLike } from './tool.js'
import { EventBus, type OmniEvent } from './event-bus.js'

/** How an event reached (or tried to reach) the target DSH Session. */
export type DshWakeMode = 'native-agent-followup' | 'cordis-event+local' | 'local-fallback'

export interface DshCapabilities {
  tools: boolean
  approval: boolean
  sessions: boolean
  agents: boolean
  workingDirectory: boolean
  eventEmit: boolean
  /** True when a live `agents` service with `.get()` is available for native wakeups. */
  nativeWake: boolean
  wakeMode: DshWakeMode
}

/** Structural subset of DSH's `Agent` (no `@deepseek-ai/*` import). */
export interface DshAgentLike {
  id?: string
  status?: string
  session?: unknown
  disposed?: boolean
  followup?: (message: DshUserMessage) => void | Promise<void>
  [key: string]: unknown
}

export interface DshAgentsServiceLike {
  get: (sessionId: string) => DshAgentLike | undefined
  [key: string]: unknown
}

export interface DshSessionsServiceLike {
  flush?: (session: unknown) => boolean | void | Promise<boolean | void>
  [key: string]: unknown
}

export interface DshTextBlock {
  readonly type: 'text'
  readonly text: string
}

/** Immutable user message shaped like `createUserMessage()` from DSH. */
export interface DshUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly DshTextBlock[]
  readonly source: Readonly<Record<string, unknown>>
}

export type WakeFallbackReason =
  | 'no-session-id'
  | 'no-agents-service'
  | 'agent-not-loaded'
  | 'agent-ended'
  | 'followup-unsupported'
  | 'followup-failed'

export interface WakeResult {
  event: OmniEvent
  /** Wake path actually used for this event. */
  wakeMode: DshWakeMode
  /** True when `agent.followup(message)` was invoked. */
  native: boolean
  sessionId?: string
  messageId?: string
  message?: DshUserMessage
  /** True when `sessions.flush(agent.session)` was invoked (best-effort). */
  flushStarted: boolean
  /** Resolves to true when flush did not report `false`; never rejects. */
  flushPromise?: Promise<boolean>
  fallbackReason?: WakeFallbackReason
  cordisEvent: boolean
  callback: boolean
}

export interface NotifyResult extends WakeResult {
  localBus: true
}

export interface WakeStats {
  attempts: number
  nativeFollowups: number
  followupFailures: number
  fallbacks: number
  fallbackReasons: Record<string, number>
  flushesStarted: number
  flushesAcknowledged: number
  flushFailures: number
}

function safeGet(ctx: ContextLike | undefined, name: string): unknown {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') return ctx.get(name, true)
    return undefined
  } catch {
    return undefined
  }
}

/** Deep-freeze plain data, mirroring DSH's `deepFreeze(structuredClone(message))` convention. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as object)) deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}

/** Build an immutable DSH-compatible user message. */
export function createDshWakeMessage(text: string, source: Record<string, unknown>): DshUserMessage {
  const draft = {
    id: randomUUID(),
    role: 'user' as const,
    content: [{ type: 'text' as const, text }],
    source: { ...source },
  }
  return deepFreeze(structuredClone(draft))
}

function text(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return fallback
  try {
    return JSON.stringify(value) ?? fallback
  } catch {
    return fallback
  }
}

function clip(value: string, max: number): string {
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

function oneLine(value: string, max = 160): string {
  return clip(value.replace(/\s+/g, ' ').trim(), max)
}

/** Format a wake turn text containing event type, ids and a summary. */
export function formatWakeEvent(event: OmniEvent): string {
  const lines: string[] = [`[omni-agent] ${event.kind}`]
  switch (event.kind) {
    case 'schedule.trigger': {
      const scheduleId = text(event.scheduleId, '(unknown)')
      const prompt = text(event.prompt)
      const reason = event.reason !== undefined ? text(event.reason) : 'timer'
      const count = event.triggerCount !== undefined ? ` #${text(event.triggerCount)}` : ''
      lines.push(`summary: schedule ${scheduleId} triggered (${reason}${count}): ${oneLine(prompt) || '(no prompt)'}`)
      lines.push(`scheduleId: ${scheduleId}`)
      lines.push(`reason: ${reason}`)
      if (event.triggerCount !== undefined) lines.push(`triggerCount: ${text(event.triggerCount)}`)
      if (event.triggeredAt !== undefined) lines.push(`triggeredAt: ${text(event.triggeredAt)}`)
      if (event.sessionId !== undefined) lines.push(`sessionId: ${text(event.sessionId)}`)
      lines.push('prompt:', clip(prompt, 4000))
      break
    }
    case 'task.complete': {
      const taskId = text(event.taskId, '(unknown)')
      const status = text(event.status, 'unknown')
      const exit = event.exitCode !== undefined && event.exitCode !== null ? ` exitCode=${text(event.exitCode)}` : ''
      const signal = event.signal ? ` signal=${text(event.signal)}` : ''
      const command = text(event.command)
      lines.push(`summary: task ${taskId} ${status}${exit}${signal}: ${oneLine(command) || '(no command)'}`)
      lines.push(`taskId: ${taskId}`)
      lines.push(`status: ${status}`)
      if (event.exitCode !== undefined) lines.push(`exitCode: ${text(event.exitCode)}`)
      if (event.signal !== undefined && event.signal !== null) lines.push(`signal: ${text(event.signal)}`)
      if (command) lines.push(`command: ${clip(command, 500)}`)
      if (event.cwd !== undefined) lines.push(`cwd: ${text(event.cwd)}`)
      if (event.sessionId !== undefined) lines.push(`sessionId: ${text(event.sessionId)}`)
      if (event.logPath !== undefined) lines.push(`logPath: ${text(event.logPath)}`)
      break
    }
    case 'agent.message': {
      const sender = text(event.senderId ?? event.from, '(unknown)')
      const message = text(event.message ?? event.text)
      lines.push(`summary: message from ${sender}: ${oneLine(message) || '(empty)'}`)
      lines.push(`senderId: ${sender}`)
      if (event.recipient !== undefined) lines.push(`recipient: ${text(event.recipient)}`)
      if (event.messageId !== undefined) lines.push(`messageId: ${text(event.messageId)}`)
      if (event.sessionId !== undefined) lines.push(`sessionId: ${text(event.sessionId)}`)
      if (event.createdAt !== undefined) lines.push(`createdAt: ${text(event.createdAt)}`)
      lines.push('message:', clip(message, 4000))
      break
    }
    default: {
      for (const [key, value] of Object.entries(event)) {
        if (key === 'kind' || value === undefined || value === null) continue
        lines.push(`${key}: ${clip(text(value), 500)}`)
      }
      break
    }
  }
  return lines.join('\n')
}

/** Attribution source for the synthetic wake message. */
export function wakeSourceForEvent(event: OmniEvent): Record<string, unknown> {
  if (event.kind === 'schedule.trigger') return { kind: 'schedule' }
  return { kind: 'omni-agent', eventKind: event.kind }
}

/**
 * Host adapter with graceful degradation.
 *
 * When the host exposes an `agents` service and the target Session's Agent is
 * loaded, the adapter wakes it through the same public protocol DSH's own
 * schedule plugin uses: build an immutable user message, call
 * `agent.followup(message)`, then best-effort `sessions.flush(agent.session)`.
 * Otherwise it falls back to emitting `omni/event` on Cordis plus the local
 * EventBus and optional `onNotify` callback.
 */
export class DshAdapter {
  private readonly ctx?: ContextLike
  private readonly bus: EventBus
  private readonly onNotify?: (sessionId: string | undefined, event: OmniEvent) => void
  private readonly metrics: WakeStats = {
    attempts: 0,
    nativeFollowups: 0,
    followupFailures: 0,
    fallbacks: 0,
    fallbackReasons: {},
    flushesStarted: 0,
    flushesAcknowledged: 0,
    flushFailures: 0,
  }

  constructor(ctx: ContextLike | undefined, bus: EventBus, options: { onNotify?: (sessionId: string | undefined, event: OmniEvent) => void } = {}) {
    this.ctx = ctx
    this.bus = bus
    this.onNotify = options.onNotify
  }

  private service(name: string): any {
    const fromGet = safeGet(this.ctx, name)
    if (fromGet !== undefined && fromGet !== null) return fromGet
    try {
      // Cordis throws when reading a property for a service that was not injected.
      return this.ctx?.[name]
    } catch {
      return undefined
    }
  }

  detect(): DshCapabilities {
    const tools = Boolean(this.service('tools'))
    const approval = Boolean(this.service('approval') ?? this.service('userApproval'))
    const sessionsSvc = this.service('sessions')
    const agentsSvc = this.service('agents')
    const workingDirectory = Boolean(this.service('workingDirectory'))
    const sessions = Boolean(sessionsSvc)
    const agents = Boolean(agentsSvc)
    const nativeWake = Boolean(agentsSvc && typeof agentsSvc.get === 'function')
    const eventEmit = typeof this.ctx?.emit === 'function'
    const wakeMode: DshWakeMode = nativeWake
      ? 'native-agent-followup'
      : eventEmit
        ? 'cordis-event+local'
        : 'local-fallback'
    return {
      tools,
      approval,
      sessions,
      agents,
      workingDirectory,
      eventEmit,
      nativeWake,
      wakeMode,
    }
  }

  /**
   * Resolve the active DSH Session's working directory (when running inside
   * DSH's `workingDirectory` service or carrying session/exec cwd metadata).
   * Returns an absolute normalized path, or undefined when unavailable.
   */
  resolveSessionCwd(exec?: ToolExecutionLike): string | undefined {
    const session = exec?.agent?.session as Record<string, any> | undefined
    const wdSvc = this.service('workingDirectory')
    const candidates: unknown[] = []
    if (wdSvc && typeof wdSvc.get === 'function' && session) {
      try {
        candidates.push(wdSvc.get(session))
      } catch {
        // Ignore host workingDirectory read errors and fall back to static hints.
      }
    }
    candidates.push(session?.header?.cwd, exec?.cwd)
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() !== '' && path.isAbsolute(candidate.trim())) {
        return path.resolve(candidate.trim())
      }
    }
    return undefined
  }

  /**
   * Merge an active Session working directory into the effective workspace root
   * and allowed roots for file/shell tools, preserving existing configured roots.
   */
  resolveToolRoots(
    exec?: ToolExecutionLike,
    baseWorkspaceRoot = process.cwd(),
    baseAllowedRoots: readonly string[] = [baseWorkspaceRoot],
  ): { workspaceRoot: string; allowedRoots: string[] } {
    const resolvedBase = path.resolve(baseWorkspaceRoot)
    const roots = new Set<string>(baseAllowedRoots.map((root) => path.resolve(root)))
    if (roots.size === 0) roots.add(resolvedBase)
    const sessionCwd = this.resolveSessionCwd(exec)
    if (sessionCwd) {
      roots.add(sessionCwd)
      return { workspaceRoot: sessionCwd, allowedRoots: [...roots] }
    }
    return { workspaceRoot: resolvedBase, allowedRoots: [...roots] }
  }

  /** Aggregate wake counters for observability. */
  getStats(): WakeStats {
    return { ...this.metrics, fallbackReasons: { ...this.metrics.fallbackReasons } }
  }

  private isEnded(agent: DshAgentLike): boolean {
    if (agent.disposed === true) return true
    const status = agent.status
    return typeof status === 'string' && status !== 'idle' && status !== 'running'
  }

  /**
   * Attempt a native DSH wake for `event`, returning whether it succeeded and
   * why it fell back. Never throws.
   */
  private tryNativeWake(event: OmniEvent): {
    native: boolean
    sessionId?: string
    messageId?: string
    message?: DshUserMessage
    flushStarted: boolean
    flushPromise?: Promise<boolean>
    fallbackReason?: WakeFallbackReason
  } {
    const sessionId = typeof event.sessionId === 'string' && event.sessionId.trim() !== '' ? event.sessionId : undefined
    if (!sessionId) return { native: false, flushStarted: false, fallbackReason: 'no-session-id' }

    const agents = this.service('agents') as DshAgentsServiceLike | undefined
    if (!agents || typeof agents.get !== 'function') {
      return { native: false, sessionId, flushStarted: false, fallbackReason: 'no-agents-service' }
    }

    let agent: DshAgentLike | undefined
    try {
      agent = agents.get(sessionId)
    } catch {
      agent = undefined
    }
    if (!agent) return { native: false, sessionId, flushStarted: false, fallbackReason: 'agent-not-loaded' }
    if (this.isEnded(agent)) return { native: false, sessionId, flushStarted: false, fallbackReason: 'agent-ended' }
    if (typeof agent.followup !== 'function') {
      return { native: false, sessionId, flushStarted: false, fallbackReason: 'followup-unsupported' }
    }

    let message: DshUserMessage
    try {
      message = createDshWakeMessage(formatWakeEvent(event), wakeSourceForEvent(event))
      const pending = agent.followup(message)
      if (pending && typeof (pending as Promise<void>).then === 'function') {
        Promise.resolve(pending).catch(() => { this.metrics.followupFailures++ })
      }
    } catch {
      this.metrics.followupFailures++
      return { native: false, sessionId, flushStarted: false, fallbackReason: 'followup-failed' }
    }

    // followup() wakes the Agent; flush() persists the queued message and is best-effort.
    let flushStarted = false
    let flushPromise: Promise<boolean> | undefined
    const sessions = this.service('sessions') as DshSessionsServiceLike | undefined
    if (sessions && typeof sessions.flush === 'function') {
      try {
        const result = sessions.flush(agent.session)
        flushStarted = true
        this.metrics.flushesStarted++
        flushPromise = Promise.resolve(result).then(
          (ok) => {
            if (ok === false) {
              this.metrics.flushFailures++
              return false
            }
            this.metrics.flushesAcknowledged++
            return true
          },
          () => {
            this.metrics.flushFailures++
            return false
          },
        )
      } catch {
        this.metrics.flushFailures++
        flushStarted = false
        flushPromise = undefined
      }
    }

    this.metrics.nativeFollowups++
    return { native: true, sessionId, messageId: message.id, message, flushStarted, flushPromise }
  }

  /**
   * Wake the Session targeted by `event`: native `agent.followup()` when
   * possible, with `omni/event` + `onNotify` still emitted best-effort.
   */
  wake(event: OmniEvent): WakeResult {
    this.metrics.attempts++
    let nativeResult: ReturnType<DshAdapter['tryNativeWake']>
    try {
      nativeResult = this.tryNativeWake(event)
    } catch {
      this.metrics.followupFailures++
      nativeResult = { native: false, flushStarted: false, fallbackReason: 'followup-failed' }
    }
    if (!nativeResult.native) {
      const reason = nativeResult.fallbackReason ?? 'followup-failed'
      this.metrics.fallbacks++
      this.metrics.fallbackReasons[reason] = (this.metrics.fallbackReasons[reason] ?? 0) + 1
    }
    const forwarded = this.forward(event)
    const wakeMode: DshWakeMode = nativeResult.native
      ? 'native-agent-followup'
      : forwarded.cordisEvent
        ? 'cordis-event+local'
        : 'local-fallback'
    return {
      event,
      wakeMode,
      ...nativeResult,
      ...forwarded,
    }
  }

  /** Forward an already-emitted event to optional Cordis/callback transports. */
  forward(event: OmniEvent): { cordisEvent: boolean; callback: boolean } {
    let cordisEvent = false
    if (typeof this.ctx?.emit === 'function') {
      try {
        this.ctx.emit('omni/event', event)
        cordisEvent = true
      } catch {
        cordisEvent = false
      }
    }
    let callback = false
    if (this.onNotify) {
      try {
        this.onNotify(event.sessionId, event)
        callback = true
      } catch {
        callback = false
      }
    }
    return { cordisEvent, callback }
  }

  /** Emit a Session-scoped notification on the local bus and wake/adapt it. */
  notifySession(sessionId: string | undefined, payload: Omit<OmniEvent, 'kind'> & { kind?: string }): NotifyResult {
    const event: OmniEvent = { ...payload, kind: payload.kind ?? 'session.notify', ...(sessionId ? { sessionId } : {}) }
    this.bus.emit(event)
    const woke = this.wake(event)
    return { ...woke, localBus: true }
  }
}
