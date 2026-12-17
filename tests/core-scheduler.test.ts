import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EventBus } from '../src/shared/event-bus.js'
import {
  ScheduleManager,
  SchedulerError,
  createSchedulerTools,
  type ScheduleTriggerEvent,
} from '../src/plugins/core-scheduler.js'

const tempDirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-sched-'))
  tempDirs.push(dir)
  return dir
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop() as string
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('ScheduleManager', () => {
  it('validates schedule arguments and persists a one-shot timer that fires once', async () => {
    const dir = await tempDir()
    const bus = new EventBus()
    const triggered: ScheduleTriggerEvent[] = []
    const manager = new ScheduleManager({ dataDir: dir, bus, onTrigger: (event) => { triggered.push(event) } })
    await manager.ready

    await expect(manager.schedule({ prompt: '' } as any)).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(manager.schedule({ prompt: 'no timing' })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(manager.schedule({ prompt: 'both', durationSeconds: 1, cronExpression: '*/5 * * * * *' })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(manager.schedule({ prompt: 'bad duration', durationSeconds: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(manager.schedule({ prompt: 'bad', durationSeconds: 1, id: '../escape' })).rejects.toMatchObject({ code: 'INVALID_ID' })
    await expect(manager.schedule({ prompt: 'bad max', durationSeconds: 1, maxIterations: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(manager.schedule({ prompt: 'bad cond', durationSeconds: 1, timerCondition: '' })).rejects.toMatchObject({ code: 'INVALID_ARGS' })

    const created = await manager.schedule({ id: 'quick', prompt: 'wake me', durationSeconds: 0.08 })
    expect(created).toMatchObject({ id: 'quick', kind: 'timer', status: 'active', triggerCount: 0, timerCondition: 'never', maxIterations: 1 })
    expect(Date.parse(created.nextRunAt as string)).toBeGreaterThan(Date.now() - 1000)
    await expect(manager.schedule({ id: 'quick', prompt: 'dup', durationSeconds: 1 })).rejects.toMatchObject({ code: 'DUPLICATE_ID' })

    const listed = manager.list()
    expect(listed).toHaveLength(1)
    expect(listed[0].status).toBe('active')

    await waitFor(() => triggered.length === 1)
    expect(triggered[0]).toMatchObject({ kind: 'schedule.trigger', scheduleId: 'quick', prompt: 'wake me', reason: 'timer', triggerCount: 1 })
    const done = manager.get('quick')!
    expect(done.status).toBe('completed')
    expect(done.triggerCount).toBe(1)
    expect(done.nextRunAt).toBeNull()
    expect(done.endReason).toBe('fired')
    expect(bus.recent('schedule.trigger')).toHaveLength(1)

    const disk = JSON.parse(await fs.readFile(path.join(dir, 'schedules.json'), 'utf8'))
    expect(disk.version).toBe(1)
    expect(disk.schedules[0]).toMatchObject({ id: 'quick', status: 'completed', triggerCount: 1 })

    await wait(80)
    expect(triggered).toHaveLength(1)
    await manager.dispose()
  })

  it('chunks long timers and still fires on time', async () => {
    const dir = await tempDir()
    const bus = new EventBus()
    const manager = new ScheduleManager({ dataDir: dir, bus, maxTimeoutMs: 60 })
    await manager.ready
    const started = Date.now()
    await manager.schedule({ id: 'chunked', prompt: 'chunk wake', durationSeconds: 0.22 })
    expect(manager.get('chunked')?.status).toBe('active')
    await waitFor(
      () => manager.get('chunked')?.status === 'completed' && bus.recent('schedule.trigger').length === 1,
      3000,
    )
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(150)
    const event = bus.recent('schedule.trigger')[0]
    expect(event).toMatchObject({ scheduleId: 'chunked', prompt: 'chunk wake' })
    await manager.dispose()
  })

  it('cancels an active schedule, stops its timer, and rejects unknown/inactive cancellations', async () => {
    const dir = await tempDir()
    const bus = new EventBus()
    const manager = new ScheduleManager({ dataDir: dir, bus })
    await manager.ready
    await manager.schedule({ id: 'later', prompt: 'not now', durationSeconds: 0.35 })
    const cancelled = await manager.cancel('later')
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.nextRunAt).toBeNull()
    expect(cancelled.endReason).toBe('cancelled')
    await expect(manager.cancel('later')).rejects.toMatchObject({ code: 'NOT_ACTIVE' })
    await expect(manager.cancel('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await wait(420)
    expect(bus.recent('schedule.trigger')).toHaveLength(0)
    const disk = JSON.parse(await fs.readFile(path.join(dir, 'schedules.json'), 'utf8'))
    expect(disk.schedules[0].status).toBe('cancelled')
    await manager.dispose()
  })

  it('fires early when timerCondition is any and marks the schedule triggered_early', async () => {
    const dir = await tempDir()
    const bus = new EventBus()
    const manager = new ScheduleManager({ dataDir: dir, bus })
    await manager.ready
    await manager.schedule({ id: 'any-wake', prompt: 'any message', durationSeconds: 5, timerCondition: 'any' })
    bus.emit({ kind: 'other.event', senderId: 'agent-x' })
    await wait(40)
    expect(manager.get('any-wake')?.status).toBe('active')
    bus.emit({ kind: 'agent.message', senderId: 'agent-x', recipient: 'lead' })
    await waitFor(() => bus.recent('schedule.trigger').length === 1)
    const event = bus.recent('schedule.trigger')[0]
    expect(event).toMatchObject({ scheduleId: 'any-wake', prompt: 'any message', reason: 'early', triggerCount: 1 })
    expect(manager.get('any-wake')?.status).toBe('triggered_early')
    expect(manager.get('any-wake')).toMatchObject({ status: 'triggered_early', nextRunAt: null, triggerCount: 1, endReason: 'early' })
    expect(manager.get('any-wake')?.status).not.toBe('active')
    await wait(80)
    expect(bus.recent('schedule.trigger')).toHaveLength(1)
    await manager.dispose()
  })

  it('matches timerCondition by sender or recipient id and ignores unrelated messages', async () => {
    const dir = await tempDir()
    const bus = new EventBus()
    const manager = new ScheduleManager({ dataDir: dir, bus })
    await manager.ready
    await manager.schedule({ id: 'from-a', prompt: 'from a', durationSeconds: 5, timerCondition: 'agent-a' })
    await manager.schedule({ id: 'to-b', prompt: 'to b', durationSeconds: 5, timerCondition: 'agent-b' })
    bus.emit({ kind: 'agent.message', senderId: 'agent-c', recipient: 'agent-d' })
    bus.emit({ kind: 'agent.message', senderId: 'agent-a', recipient: 'agent-c' })
    await waitFor(() => bus.recent('schedule.trigger').some((event) => event.scheduleId === 'from-a'))
    expect(manager.get('to-b')?.status).toBe('active')
    bus.emit({ kind: 'agent.message', senderId: 'agent-c', recipient: 'agent-b' })
    await waitFor(() => bus.recent('schedule.trigger').some((event) => event.scheduleId === 'to-b'))
    expect(manager.get('from-a')?.status).toBe('triggered_early')
    expect(manager.get('to-b')?.status).toBe('triggered_early')
    const ids = bus.recent('schedule.trigger').map((event) => event.scheduleId).sort()
    expect(ids).toEqual(['from-a', 'to-b'])
    await manager.dispose()
  })

  it('rejects invalid cron expressions and validates cron schedules', async () => {
    const dir = await tempDir()
    const manager = new ScheduleManager({ dataDir: dir })
    await manager.ready
    await expect(manager.schedule({ prompt: 'bad cron', cronExpression: 'not a cron' })).rejects.toBeInstanceOf(SchedulerError)
    await expect(manager.schedule({ prompt: 'bad cron', cronExpression: 'not a cron' })).rejects.toMatchObject({ code: 'INVALID_CRON' })
    const created = await manager.schedule({ id: 'cron-ok', prompt: 'every minute', cronExpression: '*/5 * * * *' })
    expect(created.kind).toBe('cron')
    expect(created.nextRunAt).toBeTruthy()
    expect(created.maxIterations).toBeUndefined()
    await manager.cancel('cron-ok')
    await manager.dispose()
  })

  it('runs cron schedules, stops at maxIterations, and emits each trigger once', async () => {
    const dir = await tempDir()
    const bus = new EventBus()
    const manager = new ScheduleManager({ dataDir: dir, bus })
    await manager.ready
    await manager.schedule({ id: 'cron-two', prompt: 'tick', cronExpression: '* * * * * *', maxIterations: 2 })
    await waitFor(() => bus.recent('schedule.trigger').length >= 1, 3000)
    expect(manager.get('cron-two')?.status).toBe('active')
    expect(manager.get('cron-two')?.triggerCount).toBe(1)
    await waitFor(
      () => manager.get('cron-two')?.status === 'completed' && bus.recent('schedule.trigger').length === 2,
      3000,
    )
    const record = manager.get('cron-two')!
    expect(record.triggerCount).toBe(2)
    expect(record.nextRunAt).toBeNull()
    expect(record.endReason).toBe('completed')
    const events = bus.recent('schedule.trigger')
    expect(events).toHaveLength(2)
    expect(events.every((event) => event.reason === 'cron')).toBe(true)
    await wait(1100)
    expect(bus.recent('schedule.trigger')).toHaveLength(2)
    await manager.dispose()
  }, 8000)

  it('restores active timers after restart without cancelling them during dispose', async () => {
    const dir = await tempDir()
    const bus1 = new EventBus()
    const manager1 = new ScheduleManager({ dataDir: dir, bus: bus1 })
    await manager1.ready
    await manager1.schedule({ id: 'restore-me', prompt: 'after restart', durationSeconds: 0.28 })
    await manager1.dispose()
    const persisted = JSON.parse(await fs.readFile(path.join(dir, 'schedules.json'), 'utf8'))
    expect(persisted.schedules[0].status).toBe('active')

    const bus2 = new EventBus()
    const manager2 = new ScheduleManager({ dataDir: dir, bus: bus2 })
    await manager2.ready
    expect(manager2.get('restore-me')?.status).toBe('active')
    expect(manager2.get('restore-me')?.triggerCount).toBe(0)
    await waitFor(() => bus2.recent('schedule.trigger').length === 1, 3000)
    expect(bus2.recent('schedule.trigger')[0]).toMatchObject({ scheduleId: 'restore-me', prompt: 'after restart', reason: 'timer' })
    expect(manager2.get('restore-me')?.status).toBe('completed')
    await manager2.dispose()
  })

  it('delivers an overdue persisted one-shot exactly once and then persists completion', async () => {
    const dir = await tempDir()
    await fs.mkdir(dir, { recursive: true })
    const record = {
      id: 'overdue',
      prompt: 'missed while offline',
      kind: 'timer',
      durationSeconds: 1,
      maxIterations: 1,
      timerCondition: 'never',
      status: 'active',
      triggerCount: 0,
      createdAt: new Date(Date.now() - 10_000).toISOString(),
      updatedAt: new Date(Date.now() - 10_000).toISOString(),
      nextRunAt: new Date(Date.now() - 5000).toISOString(),
      lastTriggeredAt: null,
    }
    await fs.writeFile(path.join(dir, 'schedules.json'), JSON.stringify({ version: 1, schedules: [record] }))
    const bus = new EventBus()
    const manager = new ScheduleManager({ dataDir: dir, bus })
    await manager.ready
    expect(bus.recent('schedule.trigger')).toHaveLength(1)
    expect(manager.get('overdue')?.status).toBe('completed')
    await manager.dispose()
    const bus2 = new EventBus()
    const manager2 = new ScheduleManager({ dataDir: dir, bus: bus2 })
    await manager2.ready
    await wait(50)
    expect(bus2.recent('schedule.trigger')).toHaveLength(0)
    await manager2.dispose()
  })

  it('quarantines corrupt persistence and reports the error without crashing', async () => {
    const dir = await tempDir()
    const errors: unknown[] = []
    await fs.writeFile(path.join(dir, 'schedules.json'), '{not json')
    const manager = new ScheduleManager({ dataDir: dir, onError: (error) => errors.push(error) })
    await manager.ready
    expect(manager.list()).toEqual([])
    const files = await fs.readdir(dir)
    expect(files.some((file) => file.startsWith('schedules.json.corrupt-'))).toBe(true)
    expect(errors.length).toBeGreaterThan(0)
    await manager.dispose()
  })
})

describe('scheduler tools', () => {
  it('registers the three tools and round-trips schedule/list/cancel with schema validation', async () => {
    const dir = await tempDir()
    const bus = new EventBus()
    const manager = new ScheduleManager({ dataDir: dir, bus })
    await manager.ready
    const tools = createSchedulerTools(manager)
    expect(tools.map((tool) => tool.name)).toEqual(['schedule_task', 'list_schedules', 'cancel_schedule'])
    const [scheduleTool, listTool, cancelTool] = tools as any[]

    await expect(scheduleTool.execute({ prompt: 'x', extra: true })).rejects.toThrow(/invalid arguments/)
    await expect(scheduleTool.execute({ prompt: 'missing timing' })).rejects.toThrow(/provide exactly one/)
    const created = await scheduleTool.execute({ id: 'tool-timer', prompt: 'tool wake', durationSeconds: 0.12 })
    expect(created).toMatchObject({ id: 'tool-timer', status: 'active' })
    const list1 = await listTool.execute({})
    expect(list1.count).toBe(1)
    expect(list1.activeCount).toBe(1)
    expect(list1.schedules[0].id).toBe('tool-timer')
    await waitFor(() => bus.recent('schedule.trigger').length === 1)
    const list2 = await listTool.execute({})
    expect(list2.activeCount).toBe(0)
    expect(list2.schedules[0]).toMatchObject({ status: 'completed', triggerCount: 1 })
    await expect(cancelTool.execute({ taskId: 'tool-timer' })).rejects.toMatchObject({ code: 'NOT_ACTIVE' })

    await scheduleTool.execute({ id: 'tool-cancel', prompt: 'cancel', durationSeconds: 3 })
    const cancelled = await cancelTool.execute({ taskId: 'tool-cancel' })
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.schedule.status).toBe('cancelled')
    expect(scheduleTool.output.schema).toMatchObject({ type: 'object' })
    expect(scheduleTool.output.render({}, created)[0].type).toBe('text')
    await manager.dispose()
  })

  it('rejects a disposed manager and exposes a structured error code', async () => {
    const dir = await tempDir()
    const manager = new ScheduleManager({ dataDir: dir })
    await manager.ready
    await manager.dispose()
    await expect(manager.schedule({ prompt: 'after dispose', durationSeconds: 1 })).rejects.toMatchObject({ code: 'DISPOSED' })
  })
})
