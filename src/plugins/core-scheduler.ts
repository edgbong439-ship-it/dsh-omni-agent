import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { Cron } from 'croner'
import type { EventBus, OmniEvent } from '../shared/event-bus.js'
import type { RuntimeLike } from '../shared/runtime-types.js'
import { addCleanup, attachTools, makeTool, objectSchema, type ToolExecutionLike } from '../shared/tool.js'

export type ScheduleTimerCondition = 'never' | 'any' | (string & {})
export type ScheduleStatus = 'active' | 'completed' | 'cancelled' | 'triggered_early'
export type ScheduleTriggerReason = 'timer' | 'cron' | 'early'

export interface ScheduleInput {
  id?: string
  prompt: string
  durationSeconds?: number
  cronExpression?: string
  maxIterations?: number
  timerCondition?: ScheduleTimerCondition
}

export interface ScheduleRecord {
  id: string
  prompt: string
  kind: 'timer' | 'cron'
  durationSeconds?: number
  cronExpression?: string
  maxIterations?: number
  timerCondition: ScheduleTimerCondition
  status: ScheduleStatus
  triggerCount: number
  createdAt: string
  updatedAt: string
  nextRunAt: string | null
  lastTriggeredAt: string | null
  sessionId?: string
  endReason?: 'fired' | 'completed' | 'cancelled' | 'early' | 'expired-cron'
}

export interface ScheduleTriggerEvent extends OmniEvent {
  kind: 'schedule.trigger'
  scheduleId: string
  prompt: string
  reason: ScheduleTriggerReason
  triggerCount: number
  triggeredAt: string
}

export class SchedulerError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SchedulerError'
    this.code = code
  }
}

export interface ScheduleManagerOptions {
  dataDir: string
  bus?: EventBus
  now?: () => Date
  sessionId?: string
  /** Injectable for tests; absolute timers longer than this are chunked (default 2^31-1 ms). */
  maxTimeoutMs?: number
  /** Optional host wake bridge invoked after the event is emitted on the local EventBus (native DSH agent.followup when available). */
  onTrigger?: (event: ScheduleTriggerEvent) => void | Promise<void>
  /** Optional callback for non-fatal persistence/trigger errors. */
  onError?: (error: unknown) => void
}

interface ActiveRuntime {
  timeout?: ReturnType<typeof setTimeout>
  cron?: Cron
  timerTargetMs?: number
  unsub?: () => void
}

interface PersistedSchedules {
  version: 1
  schedules: ScheduleRecord[]
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const DEFAULT_MAX_TIMEOUT_MS = 2_147_483_647

function cloneRecord(record: ScheduleRecord): ScheduleRecord {
  return { ...record }
}

/**
 * Persistent one-shot/cron scheduler with bounded timers, early-cancel
 * conditions on the EventBus, and clean lifecycle disposal.
 */
export class ScheduleManager {
  readonly dataDir: string
  readonly filePath: string
  readonly ready: Promise<void>
  private readonly bus?: EventBus
  private readonly now: () => Date
  private readonly sessionId?: string
  private readonly maxTimeoutMs: number
  private readonly onTrigger?: (event: ScheduleTriggerEvent) => void | Promise<void>
  private readonly onError?: (error: unknown) => void
  private readonly records = new Map<string, ScheduleRecord>()
  private readonly runtime = new Map<string, ActiveRuntime>()
  private disposed = false
  private writeChain: Promise<void> = Promise.resolve()

  constructor(options: ScheduleManagerOptions) {
    this.dataDir = path.resolve(options.dataDir)
    this.filePath = path.join(this.dataDir, 'schedules.json')
    this.bus = options.bus
    this.now = options.now ?? (() => new Date())
    this.sessionId = options.sessionId
    this.maxTimeoutMs = Math.max(50, Math.floor(options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS))
    this.onTrigger = options.onTrigger
    this.onError = options.onError
    this.ready = this.load()
  }

  private nowIso(): string {
    return this.now().toISOString()
  }

  private async load(): Promise<void> {
    let parsed: unknown
    try {
      const raw = await fs.readFile(this.filePath, 'utf8')
      parsed = JSON.parse(raw)
    } catch (error: any) {
      if (error?.code === 'ENOENT') return
      // Preserve a corrupt file for inspection and continue with an empty schedule set.
      try {
        const backup = `${this.filePath}.corrupt-${Date.now()}`
        await fs.rename(this.filePath, backup)
        this.onError?.(new SchedulerError('CORRUPT_STORE', `Moved corrupt schedules.json to ${backup}`))
      } catch (backupError) {
        this.onError?.(backupError)
      }
      return
    }
    const schedules = Array.isArray((parsed as any)?.schedules) ? (parsed as PersistedSchedules).schedules : []
    for (const item of schedules) {
      if (!item || typeof item.id !== 'string' || typeof item.prompt !== 'string') continue
      if (item.kind !== 'timer' && item.kind !== 'cron') continue
      if (this.records.has(item.id)) continue
      const record: ScheduleRecord = {
        id: item.id,
        prompt: item.prompt,
        kind: item.kind,
        durationSeconds: item.durationSeconds,
        cronExpression: item.cronExpression,
        maxIterations: item.maxIterations,
        timerCondition: item.timerCondition ?? 'never',
        status: item.status ?? 'active',
        triggerCount: typeof item.triggerCount === 'number' ? item.triggerCount : 0,
        createdAt: item.createdAt ?? this.nowIso(),
        updatedAt: item.updatedAt ?? item.createdAt ?? this.nowIso(),
        nextRunAt: item.nextRunAt ?? null,
        lastTriggeredAt: item.lastTriggeredAt ?? null,
        sessionId: item.sessionId,
        endReason: item.endReason,
      }
      this.records.set(record.id, record)
    }

    for (const record of this.records.values()) {
      if (this.disposed) return
      if (record.status !== 'active') continue
      try {
        if (record.kind === 'timer') {
          const targetMs = record.nextRunAt ? Date.parse(record.nextRunAt) : NaN
          if (!Number.isFinite(targetMs) || targetMs <= this.now().getTime()) {
            // A persisted one-shot that became due while offline is delivered once.
            await this.triggerRecord(record.id, 'timer')
          } else {
            this.registerCondition(record)
            this.armTimer(record.id, targetMs)
          }
        } else {
          if (!record.cronExpression) {
            record.status = 'completed'
            record.nextRunAt = null
            record.endReason = 'expired-cron'
            record.updatedAt = this.nowIso()
            continue
          }
          this.registerCondition(record)
          this.armCron(record.id, record.cronExpression)
        }
      } catch (error) {
        this.onError?.(error)
      }
    }
    if (!this.disposed) await this.enqueuePersist()
  }

  private enqueuePersist(): Promise<void> {
    const snapshot: PersistedSchedules = {
      version: 1,
      schedules: [...this.records.values()].map(cloneRecord),
    }
    this.writeChain = this.writeChain.catch(() => {}).then(async () => {
      await fs.mkdir(this.dataDir, { recursive: true })
      const temp = `${this.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      await fs.writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
      try {
        await fs.rename(temp, this.filePath)
      } catch (error) {
        try { await fs.unlink(temp) } catch { /* ignore */ }
        throw error
      }
    })
    return this.writeChain
  }

  private clearRuntime(id: string): void {
    const current = this.runtime.get(id)
    if (!current) return
    if (current.timeout) clearTimeout(current.timeout)
    if (current.cron) {
      try { current.cron.stop() } catch { /* ignore */ }
    }
    if (current.unsub) current.unsub()
    this.runtime.delete(id)
  }

  private getRuntime(id: string): ActiveRuntime {
    let current = this.runtime.get(id)
    if (!current) { current = {}; this.runtime.set(id, current) }
    return current
  }

  private registerCondition(record: ScheduleRecord): void {
    if (!this.bus || record.timerCondition === 'never') return
    const current = this.getRuntime(record.id)
    if (current.unsub) return
    const condition = record.timerCondition
    current.unsub = this.bus.on('agent.message', (event) => {
      if (this.disposed) return
      const latest = this.records.get(record.id)
      if (!latest || latest.status !== 'active') return
      const matches = condition === 'any'
        || event.senderId === condition
        || event.recipient === condition
        || (typeof event.agentId === 'string' && event.agentId === condition)
        || (typeof event.from === 'string' && event.from === condition)
      if (matches) {
        void this.triggerRecord(record.id, 'early').catch((error) => this.onError?.(error))
      }
    })
  }

  private armTimer(id: string, targetMs: number): void {
    if (this.disposed) return
    const current = this.getRuntime(id)
    if (current.timeout) clearTimeout(current.timeout)
    current.timerTargetMs = targetMs
    const remaining = targetMs - this.now().getTime()
    if (remaining <= 0) {
      void this.triggerRecord(id, 'timer').catch((error) => this.onError?.(error))
      return
    }
    const delay = Math.min(remaining, this.maxTimeoutMs)
    current.timeout = setTimeout(() => {
      if (this.disposed) return
      const live = this.runtime.get(id)
      if (!live || live.timerTargetMs !== targetMs) return
      const left = targetMs - this.now().getTime()
      if (left > 0) {
        this.armTimer(id, targetMs)
      } else {
        void this.triggerRecord(id, 'timer').catch((error) => this.onError?.(error))
      }
    }, delay)
    current.timeout.unref?.()
  }

  private armCron(id: string, expression: string): void {
    if (this.disposed) return
    const previous = this.runtime.get(id)
    if (previous?.cron) {
      try { previous.cron.stop() } catch { /* ignore */ }
    }
    const current = this.getRuntime(id)
    const cron = new Cron(expression, {
      protect: true,
      catch: (error) => this.onError?.(error),
    }, () => {
      if (this.disposed) return
      void this.triggerRecord(id, 'cron').catch((error) => this.onError?.(error))
    })
    current.cron = cron
    const next = cron.nextRun()
    const record = this.records.get(id)
    if (record) record.nextRunAt = next ? next.toISOString() : null
  }

  private async triggerRecord(id: string, reason: ScheduleTriggerReason): Promise<void> {
    if (this.disposed) return
    const record = this.records.get(id)
    if (!record || record.status !== 'active') return
    const at = this.nowIso()
    record.triggerCount += 1
    record.lastTriggeredAt = at
    record.updatedAt = at

    if (reason === 'early') {
      record.status = 'triggered_early'
      record.nextRunAt = null
      record.endReason = 'early'
      this.clearRuntime(id)
    } else if (record.kind === 'timer') {
      record.status = 'completed'
      record.nextRunAt = null
      record.endReason = 'fired'
      this.clearRuntime(id)
    } else {
      const limitReached = typeof record.maxIterations === 'number' && record.triggerCount >= record.maxIterations
      if (limitReached) {
        record.status = 'completed'
        record.nextRunAt = null
        record.endReason = 'completed'
        this.clearRuntime(id)
      } else {
        const cron = this.runtime.get(id)?.cron
        const next = cron?.nextRun() ?? null
        if (!next) {
          record.status = 'completed'
          record.nextRunAt = null
          record.endReason = 'expired-cron'
          this.clearRuntime(id)
        } else {
          record.nextRunAt = next.toISOString()
        }
      }
    }

    await this.enqueuePersist()
    const event: ScheduleTriggerEvent = {
      kind: 'schedule.trigger',
      scheduleId: record.id,
      prompt: record.prompt,
      reason,
      triggerCount: record.triggerCount,
      triggeredAt: at,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    }
    this.bus?.emit(event)
    if (this.onTrigger) {
      try { await this.onTrigger(event) } catch (error) { this.onError?.(error) }
    }
  }

  async schedule(input: ScheduleInput, context: { sessionId?: string } = {}): Promise<ScheduleRecord> {
    await this.ready
    if (this.disposed) throw new SchedulerError('DISPOSED', 'Scheduler has been disposed')
    if (!input || typeof input !== 'object') throw new SchedulerError('INVALID_ARGS', 'schedule input must be an object')
    const targetSessionId = typeof context.sessionId === 'string' && context.sessionId.trim() !== ''
      ? context.sessionId
      : this.sessionId
    const prompt = typeof input.prompt === 'string' ? input.prompt : ''
    if (!prompt.trim()) throw new SchedulerError('INVALID_ARGS', 'prompt must be a non-empty string')
    const hasDuration = input.durationSeconds !== undefined
    const hasCron = input.cronExpression !== undefined
    if (hasDuration === hasCron) {
      throw new SchedulerError('INVALID_ARGS', 'provide exactly one of durationSeconds or cronExpression')
    }
    if (input.id !== undefined) {
      if (typeof input.id !== 'string' || !ID_PATTERN.test(input.id)) {
        throw new SchedulerError('INVALID_ID', 'id must match [A-Za-z0-9][A-Za-z0-9._-]{0,79}')
      }
      if (this.records.has(input.id)) throw new SchedulerError('DUPLICATE_ID', `schedule id already exists: ${input.id}`)
    }
    if (input.maxIterations !== undefined) {
      if (!Number.isInteger(input.maxIterations) || input.maxIterations < 1) {
        throw new SchedulerError('INVALID_ARGS', 'maxIterations must be a positive integer')
      }
    }
    let condition: ScheduleTimerCondition = 'never'
    if (input.timerCondition !== undefined) {
      if (typeof input.timerCondition !== 'string' || input.timerCondition.trim() === '') {
        throw new SchedulerError('INVALID_ARGS', 'timerCondition must be "never", "any", or a non-empty sender/message id')
      }
      condition = input.timerCondition
    }

    const at = this.now()
    const atIso = at.toISOString()
    const id = input.id ?? `task-${at.getTime().toString(36)}-${randomBytes(3).toString('hex')}`
    let record: ScheduleRecord
    let nextRunMs: number

    if (hasDuration) {
      const seconds = input.durationSeconds as number
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
        throw new SchedulerError('INVALID_ARGS', 'durationSeconds must be a positive finite number')
      }
      const target = at.getTime() + Math.round(seconds * 1000)
      record = {
        id,
        prompt,
        kind: 'timer',
        durationSeconds: seconds,
        maxIterations: 1,
        timerCondition: condition,
        status: 'active',
        triggerCount: 0,
        createdAt: atIso,
        updatedAt: atIso,
        nextRunAt: new Date(target).toISOString(),
        lastTriggeredAt: null,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      }
      nextRunMs = target
    } else {
      const expression = input.cronExpression as string
      if (typeof expression !== 'string' || !expression.trim()) {
        throw new SchedulerError('INVALID_ARGS', 'cronExpression must be a non-empty string')
      }
      let probe: Cron
      try {
        probe = new Cron(expression, { paused: true })
      } catch (error) {
        throw new SchedulerError('INVALID_CRON', `invalid cronExpression: ${error instanceof Error ? error.message : String(error)}`)
      }
      const next = probe.nextRun()
      try { probe.stop() } catch { /* ignore */ }
      if (!next) throw new SchedulerError('INVALID_CRON', 'cronExpression has no future run')
      record = {
        id,
        prompt,
        kind: 'cron',
        cronExpression: expression,
        ...(input.maxIterations !== undefined ? { maxIterations: input.maxIterations } : {}),
        timerCondition: condition,
        status: 'active',
        triggerCount: 0,
        createdAt: atIso,
        updatedAt: atIso,
        nextRunAt: next.toISOString(),
        lastTriggeredAt: null,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      }
      nextRunMs = next.getTime()
    }

    this.records.set(id, record)
    try {
      await this.enqueuePersist()
    } catch (error) {
      this.records.delete(id)
      throw error
    }
    if (record.kind === 'timer') {
      this.registerCondition(record)
      this.armTimer(id, nextRunMs)
    } else {
      this.registerCondition(record)
      this.armCron(id, record.cronExpression as string)
      // armCron recomputes a value that may differ by milliseconds from the validation probe.
      const next = this.runtime.get(id)?.cron?.nextRun()
      if (next) {
        record.nextRunAt = next.toISOString()
        await this.enqueuePersist()
      }
    }
    return cloneRecord(record)
  }

  list(): ScheduleRecord[] {
    return [...this.records.values()].map(cloneRecord)
  }

  get(id: string): ScheduleRecord | undefined {
    const record = this.records.get(id)
    return record ? cloneRecord(record) : undefined
  }

  /** Trigger a specific active schedule early through the normal wake path. */
  async trigger(id: string, reason: ScheduleTriggerReason = 'early'): Promise<boolean> {
    await this.ready
    const record = this.records.get(id)
    if (!record || record.status !== 'active') return false
    await this.triggerRecord(id, reason)
    return true
  }

  async cancel(taskId: string): Promise<ScheduleRecord> {
    await this.ready
    if (this.disposed) throw new SchedulerError('DISPOSED', 'Scheduler has been disposed')
    const record = this.records.get(taskId)
    if (!record) throw new SchedulerError('NOT_FOUND', `schedule not found: ${taskId}`)
    if (record.status !== 'active') {
      throw new SchedulerError('NOT_ACTIVE', `schedule is not active (status=${record.status}): ${taskId}`)
    }
    record.status = 'cancelled'
    record.endReason = 'cancelled'
    record.nextRunAt = null
    record.updatedAt = this.nowIso()
    this.clearRuntime(taskId)
    await this.enqueuePersist()
    return cloneRecord(record)
  }

  async waitForIdle(): Promise<void> {
    await this.ready
    await this.writeChain
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const id of [...this.runtime.keys()]) this.clearRuntime(id)
    await this.writeChain.catch(() => {})
  }
}

export function createSchedulerTools(manager: ScheduleManager) {
  return [
    makeTool({
      name: 'schedule_task',
      description: 'Schedule a one-shot timer (durationSeconds) or recurring cron job (cronExpression). Exactly one of durationSeconds/cronExpression is required. timerCondition "any" or a sender/recipient id triggers early on a matching agent message. Returns the persisted schedule record.',
      parameters: objectSchema({
        id: { type: 'string', minLength: 1, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' },
        prompt: { type: 'string', minLength: 1 },
        durationSeconds: { type: 'number', exclusiveMinimum: 0 },
        cronExpression: { type: 'string', minLength: 1 },
        maxIterations: { type: 'integer', minimum: 1 },
        timerCondition: { type: 'string', minLength: 1 },
      }, ['prompt']),
      execute: async (args: ScheduleInput, exec?: ToolExecutionLike) => manager.schedule(args, { sessionId: sessionIdOf(exec) }),
      isConcurrencySafe: () => false,
    }),
    makeTool({
      name: 'list_schedules',
      description: 'List all active and historical schedules with configuration, next run time, and trigger count.',
      parameters: objectSchema({}, []),
      execute: async () => {
        await manager.ready
        const schedules = manager.list()
        return {
          schedules,
          count: schedules.length,
          activeCount: schedules.filter((item) => item.status === 'active').length,
        }
      },
      isConcurrencySafe: () => true,
    }),
    makeTool({
      name: 'cancel_schedule',
      description: 'Cancel an active scheduled task and update its persisted state.',
      parameters: objectSchema({ taskId: { type: 'string', minLength: 1 } }, ['taskId']),
      execute: async (args: { taskId: string }) => {
        const schedule = await manager.cancel(args.taskId)
        return { cancelled: true, schedule }
      },
      isConcurrencySafe: () => false,
    }),
  ]
}

/** Registers scheduler tools and restores persisted schedules from runtime.dataDir. */
export async function applyScheduler(ctx: any, runtime: RuntimeLike & { sessionId?: string }): Promise<ScheduleManager> {
  let manager: ScheduleManager | undefined = runtime.schedulerManager
  if (!manager) {
    const sessionId = runtime.sessionId
    manager = new ScheduleManager({
      dataDir: path.join(runtime.config.dataDir, 'scheduler'),
      bus: runtime.bus,
      ...(sessionId ? { sessionId } : {}),
      onTrigger: (event) => { runtime.adapter.wake(event) },
      onError: () => {},
    })
    runtime.schedulerManager = manager
  }
  await manager.ready
  attachTools(ctx, () => createSchedulerTools(manager as ScheduleManager), runtime.toolDefinitions)
  addCleanup(ctx, () => manager?.dispose(), 'omni-agent scheduler cleanup')
  return manager
}

/** Extract the calling DSH Session id from a tool execution context. */
function sessionIdOf(exec?: ToolExecutionLike): string | undefined {
  const fromSession = exec?.agent?.session?.id
  if (typeof fromSession === 'string' && fromSession !== '') return fromSession
  if (typeof exec?.sessionId === 'string' && exec.sessionId !== '') return exec.sessionId
  const fromAgent = exec?.agent?.id
  return typeof fromAgent === 'string' && fromAgent !== '' ? fromAgent : undefined
}
