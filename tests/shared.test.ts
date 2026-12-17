import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalPath, assertWithinRoots, assertSafeForWrite, PathEscapeError, isWithin } from '../src/shared/path-guard.js'
import { spillIfNeeded } from '../src/shared/output-spill.js'
import { killProcessTree } from '../src/shared/process-tree.js'
import { EventBus } from '../src/shared/event-bus.js'
import { DshAdapter } from '../src/shared/dsh-adapter.js'
import { cleanupDir, createMockContext, makeTempDir } from './helpers.js'

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length) await cleanupDir(cleanup.pop()!)
})

describe('path-guard', () => {
  it('allows existing and not-yet-existing paths inside roots', async () => {
    const root = await makeTempDir()
    cleanup.push(root)
    const nested = path.join(root, 'new', 'deep', 'file.txt')
    expect(isWithin(canonicalPath(nested), canonicalPath(root))).toBe(true)
    expect(assertWithinRoots(nested, [root])).toContain(path.basename(root))
    expect(assertWithinRoots(root, [root])).toBe(canonicalPath(root))
  })

  it('rejects traversal and outside absolute targets', async () => {
    const root = await makeTempDir()
    const outside = await makeTempDir()
    cleanup.push(root, outside)
    expect(() => assertWithinRoots(path.join(root, '..', path.basename(outside), 'x.txt'), [root])).toThrow(PathEscapeError)
    expect(() => assertWithinRoots(path.join(outside, 'x.txt'), [root])).toThrow(PathEscapeError)
    expect(() => assertWithinRoots('x', [])).toThrow(TypeError)
  })

  it('rejects a directory junction pointing outside the root', async () => {
    const root = await makeTempDir()
    const outside = await makeTempDir()
    cleanup.push(root, outside)
    const link = path.join(root, 'escape-link')
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => assertWithinRoots(path.join(link, 'evil.txt'), [root])).toThrow(PathEscapeError)
  })

  it('blocks sensitive credential paths and .git/config', async () => {
    const root = await makeTempDir()
    cleanup.push(root)
    for (const rel of ['.git/config', '.ssh/id_rsa', '.aws/credentials', '.npmrc']) {
      expect(() => assertSafeForWrite(path.join(root, rel), [root])).toThrow(PathEscapeError)
    }
    expect(assertSafeForWrite(path.join(root, 'src', 'ok.ts'), [root])).toBe(canonicalPath(path.join(root, 'src', 'ok.ts')))
  })
})

describe('output-spill', () => {
  it('returns small output verbatim without touching disk', async () => {
    const dir = await makeTempDir()
    cleanup.push(dir)
    const result = await spillIfNeeded('hello\nworld', { maxBytes: 100, maxLines: 20, tmpDir: dir })
    expect(result.spilled).toBe(false)
    expect(result.summary).toBe('hello\nworld')
    expect(result.fullOutputPath).toBeUndefined()
  })

  it('spills overlong output with 40-line head/tail and full path', async () => {
    const dir = await makeTempDir()
    cleanup.push(dir)
    const raw = Array.from({ length: 250 }, (_, i) => `line-${i + 1}`).join('\n')
    const result = await spillIfNeeded(raw, { tmpDir: dir })
    expect(result.spilled).toBe(true)
    expect(result.fullOutputPath && fs.existsSync(result.fullOutputPath)).toBe(true)
    expect(fs.readFileSync(result.fullOutputPath!, 'utf8')).toBe(raw)
    expect(result.summary).toContain('line-1\n')
    expect(result.summary).toContain('line-250')
    expect(result.summary).not.toContain('line-100\n')
    expect(result.summary).toContain('40 head + 40 tail of 250 lines')
    expect(result.summary).toContain(result.fullOutputPath!)
    expect(result.omittedLines).toBe(170)
  })

  it('spills by byte threshold even for few lines', async () => {
    const dir = await makeTempDir()
    cleanup.push(dir)
    const raw = 'x'.repeat(100) + '\n' + 'y'.repeat(100)
    const result = await spillIfNeeded(raw, { tmpDir: dir, maxBytes: 50, maxLines: 100 })
    expect(result.spilled).toBe(true)
    expect(result.summary).toContain('2 lines')
    expect(fs.readFileSync(result.fullOutputPath!, 'utf8')).toBe(raw)
  })
})

describe('process-tree', () => {
  it('rejects invalid pids', async () => {
    await expect(killProcessTree(0)).rejects.toThrow(RangeError)
    await expect(killProcessTree(-3)).rejects.toThrow(RangeError)
  })

  it('kills a live child process', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' })
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve())
      child.once('error', reject)
    })
    await killProcessTree(child.pid!)
    await Promise.race([closed, new Promise<void>((_, reject) => setTimeout(() => reject(new Error('child not closed')), 4000))])
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  })
})

describe('event-bus + DSH adapter', () => {
  it('delivers exact and wildcard listeners, tolerates failures and unsubscribes', () => {
    const errors: unknown[] = []
    const bus = new EventBus({ onListenerError: (error) => errors.push(error) })
    const seen: string[] = []
    const off = bus.on('task.complete', (event) => { seen.push(`exact:${event.kind}`) })
    bus.on('*', (event) => { seen.push(`all:${event.kind}`) })
    bus.on('task.complete', () => { throw new Error('boom') })
    bus.emit({ kind: 'task.complete', taskId: 't1' })
    expect(seen).toEqual(['exact:task.complete', 'all:task.complete'])
    expect(errors).toHaveLength(1)
    off()
    bus.emit({ kind: 'task.complete' })
    expect(seen).toEqual(['exact:task.complete', 'all:task.complete', 'all:task.complete'])
    expect(bus.recent('task.complete')).toHaveLength(2)
  })

  it('uses local fallback and optional Cordis/callback transports', () => {
    const ctx = createMockContext()
    const bus = new EventBus()
    const callbacks: any[] = []
    const adapter = new DshAdapter(ctx, bus, { onNotify: (_sid, event) => callbacks.push(event) })
    expect(adapter.detect().tools).toBe(true)
    expect(adapter.detect().wakeMode).toBe('cordis-event+local')
    const result = adapter.notifySession('sess-1', { kind: 'schedule.trigger', prompt: 'wake' })
    expect(result.localBus).toBe(true)
    expect(result.cordisEvent).toBe(true)
    expect(result.callback).toBe(true)
    expect(ctx.emitted.some((entry) => entry.event === 'omni/event')).toBe(true)
    expect(bus.recent('schedule.trigger')[0].sessionId).toBe('sess-1')
    expect(callbacks).toHaveLength(1)

    const bare = new DshAdapter(undefined, new EventBus())
    expect(bare.detect().wakeMode).toBe('local-fallback')
    const fallback = bare.notifySession(undefined, { prompt: 'hi' })
    expect(fallback.cordisEvent).toBe(false)
    expect(fallback.localBus).toBe(true)
  })
})

interface AgentFixture {
  agent: {
    id: string
    session: { id: string; meta: Record<string, unknown> }
    status: string
    inbox: { pending: unknown[] }
    followup(message: any): void
    steer(): void
    inject(): void
    whenIdle(): Promise<void>
  }
  received: any[]
  calls: string[]
}

function createAgentFixture(sessionId = 'sess-native'): AgentFixture {
  const received: any[] = []
  const calls: string[] = []
  const session = { id: sessionId, meta: { title: `session ${sessionId}` } }
  const agent: AgentFixture['agent'] = {
    id: sessionId,
    session,
    status: 'idle',
    inbox: { pending: [] },
    followup(message: any) {
      calls.push('followup')
      received.push(message)
      agent.status = 'running'
    },
    steer() {},
    inject() {},
    async whenIdle() {},
  }
  return { agent, received, calls }
}

describe('DSH adapter native wake (agent.followup + sessions.flush)', () => {
  it('wakes a live Agent with an immutable DSH-shaped user message and flushes its Session', async () => {
    const fixture = createAgentFixture('sess-native')
    const flushed: unknown[] = []
    const order: string[] = []
    fixture.agent.followup = (message: any) => {
      order.push('followup')
      fixture.calls.push('followup')
      fixture.received.push(message)
    }
    const agents = new Map<string, any>([['sess-native', fixture.agent]])
    const ctx = createMockContext()
    ctx.provide('agents', { get: (id: string) => agents.get(id) })
    ctx.provide('sessions', {
      flush: async (session: unknown) => {
        order.push('flush')
        flushed.push(session)
        return true
      },
    })
    const bus = new EventBus()
    const callbacks: any[] = []
    const adapter = new DshAdapter(ctx, bus, { onNotify: (_sid, event) => callbacks.push(event) })

    const caps = adapter.detect()
    expect(caps.agents).toBe(true)
    expect(caps.sessions).toBe(true)
    expect(caps.nativeWake).toBe(true)
    expect(caps.wakeMode).toBe('native-agent-followup')

    const result = adapter.notifySession('sess-native', {
      kind: 'schedule.trigger',
      scheduleId: 'schedule-42',
      prompt: 'check the build',
      reason: 'timer',
      triggerCount: 2,
      triggeredAt: '2026-01-01T00:00:00.000Z',
    })

    expect(result.native).toBe(true)
    expect(result.wakeMode).toBe('native-agent-followup')
    expect(result.sessionId).toBe('sess-native')
    expect(result.messageId).toBeTruthy()
    expect(result.flushStarted).toBe(true)
    expect(result.flushPromise).toBeDefined()
    await expect(result.flushPromise).resolves.toBe(true)
    expect(order).toEqual(['followup', 'flush'])
    expect(flushed).toEqual([fixture.agent.session])
    expect(fixture.received).toHaveLength(1)

    const message = fixture.received[0]
    expect(message.role).toBe('user')
    expect(typeof message.id).toBe('string')
    expect(message.id.length).toBeGreaterThan(10)
    expect(message.id).toBe(result.messageId)
    expect(Object.keys(message).sort()).toEqual(['content', 'id', 'role', 'source'])
    expect(Array.isArray(message.content)).toBe(true)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]).toMatchObject({ type: 'text' })
    expect(message.content[0].text).toContain('schedule.trigger')
    expect(message.content[0].text).toContain('schedule-42')
    expect(message.content[0].text).toContain('check the build')
    expect(message.content[0].text).toContain('sessionId: sess-native')
    expect(message.source).toEqual({ kind: 'schedule' })
    expect(Object.isFrozen(message)).toBe(true)
    expect(Object.isFrozen(message.content)).toBe(true)
    expect(Object.isFrozen(message.content[0])).toBe(true)
    expect(Object.isFrozen(message.source)).toBe(true)
    expect(() => { (message as any).role = 'assistant' }).toThrow()

    // Event is still forwarded to Cordis + callback, and kept on the local bus.
    expect(result.cordisEvent).toBe(true)
    expect(result.callback).toBe(true)
    expect(result.localBus).toBe(true)
    expect(ctx.emitted.some((entry) => entry.event === 'omni/event')).toBe(true)
    expect(callbacks).toHaveLength(1)
    expect(bus.recent('schedule.trigger')).toHaveLength(1)

    const stats = adapter.getStats()
    expect(stats.attempts).toBe(1)
    expect(stats.nativeFollowups).toBe(1)
    expect(stats.fallbacks).toBe(0)
    expect(stats.followupFailures).toBe(0)
    expect(stats.flushesStarted).toBe(1)
    await Promise.resolve()
    await Promise.resolve()
    expect(adapter.getStats().flushesAcknowledged).toBe(1)
    expect(adapter.getStats().flushFailures).toBe(0)
  })

  it('formats task.complete and agent.message wakes with ids and summaries', () => {
    const fixture = createAgentFixture('sess-native')
    const ctx = createMockContext()
    ctx.provide('agents', { get: () => fixture.agent })
    const adapter = new DshAdapter(ctx, new EventBus())

    const task = adapter.wake({
      kind: 'task.complete',
      sessionId: 'sess-native',
      taskId: 'task-77',
      status: 'exited',
      exitCode: 0,
      command: 'node build.js',
      cwd: 'D:\\workspace\\demo-app',
    })
    expect(task.native).toBe(true)
    expect(task.wakeMode).toBe('native-agent-followup')
    expect(fixture.received).toHaveLength(1)
    expect(fixture.received[0].content[0].text).toContain('task.complete')
    expect(fixture.received[0].content[0].text).toContain('task-77')
    expect(fixture.received[0].content[0].text).toContain('node build.js')
    expect(fixture.received[0].content[0].text).toContain('exitCode: 0')
    expect(fixture.received[0].source).toEqual({ kind: 'omni-agent', eventKind: 'task.complete' })

    const message = adapter.wake({
      kind: 'agent.message',
      sessionId: 'sess-native',
      senderId: 'worker-a',
      recipient: 'sess-native',
      messageId: 'msg-9',
      message: 'please review the patch',
    })
    expect(message.native).toBe(true)
    expect(fixture.received).toHaveLength(2)
    const text = fixture.received[1].content[0].text
    expect(text).toContain('agent.message')
    expect(text).toContain('senderId: worker-a')
    expect(text).toContain('messageId: msg-9')
    expect(text).toContain('please review the patch')
    expect(fixture.received[0].id).not.toBe(fixture.received[1].id)
    expect(fixture.received[1].source).toEqual({ kind: 'omni-agent', eventKind: 'agent.message' })
    expect(adapter.getStats().nativeFollowups).toBe(2)
  })

  it('degrades gracefully for missing services, unloaded or ended Agents, missing ids and throwing followups', () => {
    // No agents service at all: event transport + local bus remain available.
    const noAgentsCtx = createMockContext()
    const noAgents = new DshAdapter(noAgentsCtx, new EventBus())
    expect(noAgents.detect().nativeWake).toBe(false)
    const missing = noAgents.wake({ kind: 'schedule.trigger', sessionId: 'sess-x', scheduleId: 's', prompt: 'p' })
    expect(missing.native).toBe(false)
    expect(missing.wakeMode).toBe('cordis-event+local')
    expect(missing.fallbackReason).toBe('no-agents-service')
    expect(missing.cordisEvent).toBe(true)

    // agents service exists, but the session is not loaded / has no id / is ended.
    const ctx = createMockContext()
    const fixture = createAgentFixture('sess-native')
    let current: any
    ctx.provide('agents', { get: () => current })
    const adapter = new DshAdapter(ctx, new EventBus())
    expect(adapter.detect().wakeMode).toBe('native-agent-followup')

    const noSid = adapter.wake({ kind: 'task.complete', taskId: 't-no-sid' })
    expect(noSid.native).toBe(false)
    expect(noSid.fallbackReason).toBe('no-session-id')
    expect(noSid.sessionId).toBeUndefined()

    const notLoaded = adapter.wake({ kind: 'schedule.trigger', sessionId: 'not-loaded', scheduleId: 's1', prompt: 'p' })
    expect(notLoaded.native).toBe(false)
    expect(notLoaded.fallbackReason).toBe('agent-not-loaded')
    expect(notLoaded.wakeMode).toBe('cordis-event+local')

    const disposed = { ...fixture.agent, status: 'disposed', disposed: true, followup: () => { throw new Error('must not be called') } }
    current = disposed
    const ended = adapter.wake({ kind: 'agent.message', sessionId: 'sess-native', senderId: 'a', message: 'hi' })
    expect(ended.native).toBe(false)
    expect(ended.fallbackReason).toBe('agent-ended')

    const completed = { ...fixture.agent, status: 'completed' }
    current = completed
    expect(adapter.wake({ kind: 'agent.message', sessionId: 'sess-native', senderId: 'a', message: 'hi' }).fallbackReason).toBe('agent-ended')

    const noFollowup = { id: 'sess-native', session: {}, status: 'idle' }
    current = noFollowup
    const unsupported = adapter.wake({ kind: 'agent.message', sessionId: 'sess-native', senderId: 'a', message: 'hi' })
    expect(unsupported.native).toBe(false)
    expect(unsupported.fallbackReason).toBe('followup-unsupported')

    const throwing = {
      ...fixture.agent,
      followup() { throw new Error('followup exploded') },
    }
    current = throwing
    const failed = adapter.wake({ kind: 'schedule.trigger', sessionId: 'sess-native', scheduleId: 's2', prompt: 'p' })
    expect(failed.native).toBe(false)
    expect(failed.fallbackReason).toBe('followup-failed')
    expect(failed.wakeMode).toBe('cordis-event+local')
    expect(failed.cordisEvent).toBe(true)

    // get() throwing must not escape.
    ctx.provide('agents', { get: () => { throw new Error('bad lookup') } })
    const lookupFailed = adapter.wake({ kind: 'schedule.trigger', sessionId: 'sess-native', scheduleId: 's3', prompt: 'p' })
    expect(lookupFailed.native).toBe(false)
    expect(lookupFailed.fallbackReason).toBe('agent-not-loaded')

    expect(noAgents.getStats().fallbackReasons['no-agents-service']).toBe(1)
    const stats = adapter.getStats()
    expect(stats.fallbackReasons['no-session-id']).toBe(1)
    expect(stats.fallbackReasons['agent-not-loaded']).toBe(2)
    expect(stats.fallbackReasons['agent-ended']).toBe(2)
    expect(stats.fallbackReasons['followup-unsupported']).toBe(1)
    expect(stats.fallbackReasons['followup-failed']).toBe(1)
    expect(stats.followupFailures).toBe(1)
    expect(stats.nativeFollowups).toBe(0)
    expect(stats.fallbacks).toBe(stats.attempts)
  })

  it('treats sessions.flush as best-effort and tolerates missing or rejecting flush', async () => {
    const fixture = createAgentFixture('sess-native')
    const ctx = createMockContext()
    ctx.provide('agents', { get: () => fixture.agent })
    const adapter = new DshAdapter(ctx, new EventBus())

    // No sessions service: followup still succeeds, flush simply not started.
    const noSessions = adapter.wake({ kind: 'schedule.trigger', sessionId: 'sess-native', scheduleId: 's', prompt: 'p' })
    expect(noSessions.native).toBe(true)
    expect(noSessions.flushStarted).toBe(false)
    expect(noSessions.flushPromise).toBeUndefined()

    // Rejecting flush: event was still delivered natively; promise resolves false.
    ctx.provide('sessions', { flush: async () => { throw new Error('disk full') } })
    const rejected = adapter.wake({ kind: 'schedule.trigger', sessionId: 'sess-native', scheduleId: 's', prompt: 'p' })
    expect(rejected.native).toBe(true)
    expect(rejected.flushStarted).toBe(true)
    await expect(rejected.flushPromise).resolves.toBe(false)
    expect(adapter.getStats().flushFailures).toBe(1)

    // Throwing flush: also best-effort, never propagates.
    ctx.provide('sessions', { flush: () => { throw new Error('sync flush failure') } })
    const syncThrow = adapter.wake({ kind: 'schedule.trigger', sessionId: 'sess-native', scheduleId: 's', prompt: 'p' })
    expect(syncThrow.native).toBe(true)
    expect(syncThrow.flushStarted).toBe(false)
    expect(adapter.getStats().flushFailures).toBe(2)

    // Explicit false from flush counts as a failure without rejecting.
    ctx.provide('sessions', { flush: async () => false })
    const refused = adapter.wake({ kind: 'schedule.trigger', sessionId: 'sess-native', scheduleId: 's', prompt: 'p' })
    expect(refused.native).toBe(true)
    await expect(refused.flushPromise).resolves.toBe(false)
    expect(adapter.getStats().flushFailures).toBe(3)
    expect(adapter.getStats().nativeFollowups).toBe(4)
  })

  it('resolves session working directory from DSH workingDirectory service and merges allowed roots', () => {
    const ctx = createMockContext()
    const baseRoot = path.resolve('/tmp/base-app')
    const sessionDir = path.resolve('/tmp/session-project')
    const sessionObj = { id: 'sess-wd', header: { cwd: path.resolve('/tmp/header-cwd') } }
    ctx.provide('workingDirectory', {
      get: (session: any) => session === sessionObj ? sessionDir : undefined,
    })
    const adapter = new DshAdapter(ctx, new EventBus())
    expect(adapter.detect().workingDirectory).toBe(true)
    expect(adapter.resolveSessionCwd({ agent: { session: sessionObj } })).toBe(sessionDir)
    expect(adapter.resolveToolRoots({ agent: { session: sessionObj } }, baseRoot, [baseRoot])).toEqual({
      workspaceRoot: sessionDir,
      allowedRoots: [baseRoot, sessionDir],
    })
    // Falls back cleanly when no session dir is present.
    expect(adapter.resolveSessionCwd({})).toBeUndefined()
    expect(adapter.resolveToolRoots({}, baseRoot, [baseRoot])).toEqual({
      workspaceRoot: baseRoot,
      allowedRoots: [baseRoot],
    })
  })
})
