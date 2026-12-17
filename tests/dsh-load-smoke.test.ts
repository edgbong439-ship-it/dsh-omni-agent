import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import * as omniAgent from '../src/index.js'
import { cleanupDir, createMockContext, makeTempDir, waitFor } from './helpers.js'

function resolveDshInstallRoot(): string {
  if (process.env.DSH_INSTALL_ROOT?.trim()) {
    return path.resolve(process.env.DSH_INSTALL_ROOT.trim())
  }
  const candidates: string[] = []
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'deepseek-harness', 'resources', 'app', 'dsh'))
    }
    if (process.env.ProgramFiles) {
      candidates.push(path.join(process.env.ProgramFiles, 'deepseek-harness', 'resources', 'app', 'dsh'))
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh')
  } else {
    candidates.push('/usr/lib/deepseek-harness/resources/app/dsh', '/opt/deepseek-harness/resources/app/dsh')
  }
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'node_modules/@deepseek-ai/cordis/lib/index.js'))) ?? ''
}

const DSH_ROOT = resolveDshInstallRoot()
const cordisEntry = DSH_ROOT ? path.join(DSH_ROOT, 'node_modules/@deepseek-ai/cordis/lib/index.js') : ''
const dshToolsEntry = DSH_ROOT ? path.join(DSH_ROOT, 'node_modules/@deepseek-ai/dsh-tools/lib/index.js') : ''
const nativeRegistryEntry = DSH_ROOT ? path.join(DSH_ROOT, 'node_modules/@deepseek-ai/dsh-tool-registry-native/lib/index.js') : ''
const realDshAvailable = Boolean(DSH_ROOT) && [cordisEntry, dshToolsEntry, nativeRegistryEntry].every((file) => fs.existsSync(file))

const DEFAULT_TOOLS = [
  'agent_send_message', 'apply_edits', 'cancel_schedule', 'ego_run', 'ego_skill',
  'list_schedules', 'manage_task', 'memory_log', 'memory_query', 'pull_messages',
  'quick_outline', 'read_media_info', 'run_parallel_tasks', 'run_silent_command',
  'schedule_task', 'search_web', 'skill_list', 'skill_read', 'worktree_cleanup',
  'worktree_create',
].sort()

const tempDirs: string[] = []

function importFile(file: string): Promise<any> {
  return import(/* @vite-ignore */ `${pathToFileURL(file).href}?smoke=${Date.now()}-${Math.random()}`)
}

describe('meta plugin via mock context (sanity)', () => {
  it('exports no default so DSH unwrapExports keeps inject metadata', () => {
    expect((omniAgent as any).default).toBeUndefined()
    expect(omniAgent.name).toBe('omni-agent')
    expect(omniAgent.inject).toEqual(['tools'])
    expect(typeof omniAgent.apply).toBe('function')
  })

  it('applies against the project mock context without Cordis', async () => {
    const dir = await makeTempDir('omni-mock-ctx-')
    tempDirs.push(dir)
    const ctx = createMockContext()
    const cleanup = await omniAgent.apply(ctx as any, { workspaceRoot: dir })
    const runtime = ctx.get('omniAgent') as any
    expect(ctx.tools.registered.size).toBe(omniAgent.findEgoExecutable() ? 20 : 23)
    expect(typeof cleanup).toBe('function')
    expect(runtime.isDisposed).toBe(false)
    await cleanup()
    expect(runtime.isDisposed).toBe(true)
  })
})

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await cleanupDir(dir)
})

describe.runIf(realDshAvailable)('DSH real Cordis + real ToolsService load smoke', () => {
  it('loads the plugin into Cordis, registers validated native tools, executes them, and unregisters on unload', async () => {
    const dir = await makeTempDir('omni-real-dsh-')
    tempDirs.push(dir)
    const { Context } = await importFile(cordisEntry)
    const dshTools = await importFile(dshToolsEntry)
    const nativeRegistry = await importFile(nativeRegistryEntry)
    const ToolsService = dshTools.default
    expect(typeof Context).toBe('function')
    expect(typeof ToolsService).toBe('function')

    const root = new Context()
    // Minimal systemPrompt stub: ToolsService only needs `tools()` during construction
    // and `section()` when guidance metadata is registered (omni-agent has none).
    const promptStub = {
      tools: () => () => {},
      section: () => () => {},
    }
    root.provide('systemPrompt', promptStub)
    await root.plugin(ToolsService)
    await root.plugin(nativeRegistry)
    expect(root.tools).toBeTruthy()

    const fiber = root.plugin(omniAgent, {
      workspaceRoot: dir,
      dataDir: path.join(dir, 'omni-data'),
      features: { browser: false, egoBrowser: true },
      shell: { defaultWaitMs: 5000 },
    })
    await fiber

    const names = root.tools.getAll().map((tool: any) => tool.name).sort()
    expect(names).toEqual(DEFAULT_TOOLS)

    const runtime = root.get('omniAgent')
    expect(runtime).toBeTruthy()
    expect(runtime.isDisposed).toBe(false)
    expect(root.tools.getAll().every((tool: any) => typeof tool.execute === 'function' && tool.output?.schema)).toBe(true)

    // Execute a registered tool through the native definition returned by the real service.
    const logTool = root.tools.get('memory_log')
    expect(logTool).toBeTruthy()
    const logged = await logTool.execute({ type: 'note', summary: 'real Cordis load smoke' }, {})
    expect(logged.event.summary).toBe('real Cordis load smoke')
    expect(fs.existsSync(path.join(dir, '.agent-mem', 'summary.md'))).toBe(true)

    const shellTool = root.tools.get('run_silent_command')
    const shellResult = await shellTool.execute({ command: 'echo CORDIS_REAL_OK', cwd: dir }, {})
    expect(shellResult.status).toBe('exited')
    expect(shellResult.output).toContain('CORDIS_REAL_OK')

    // Unload only the omni-agent fiber: real ToolsService effect scoping removes its tools.
    await fiber.dispose()
    expect(runtime.isDisposed).toBe(true)
    expect(root.get('omniAgent')).toBeUndefined()
    const after = root.tools.getAll().map((tool: any) => tool.name)
    expect(after.some((name: string) => name.startsWith('browser_') || name === 'memory_log' || name === 'run_silent_command')).toBe(false)

    await root.fiber.dispose()
  })

  it('can reload the plugin after unloading without duplicate service or tool errors', async () => {
    const dir = await makeTempDir('omni-real-reload-')
    tempDirs.push(dir)
    const { Context } = await importFile(cordisEntry)
    const dshTools = await importFile(dshToolsEntry)
    const nativeRegistry = await importFile(nativeRegistryEntry)
    const root = new Context()
    root.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} })
    await root.plugin(dshTools.default)
    await root.plugin(nativeRegistry)
    const config = {
      workspaceRoot: dir,
      features: { browser: false, egoBrowser: false, scheduler: false, skills: false },
    }
    const first = root.plugin(omniAgent, config)
    await first
    expect(root.tools.getAll().some((tool: any) => tool.name === 'run_silent_command')).toBe(true)
    await first.dispose()
    expect(root.tools.getAll().some((tool: any) => tool.name === 'run_silent_command')).toBe(false)
    const second = root.plugin(omniAgent, config)
    await second
    expect(root.tools.getAll().filter((tool: any) => tool.name === 'run_silent_command')).toHaveLength(1)
    expect(root.get('omniAgent').isDisposed).toBe(false)
    await second.dispose()
    await root.fiber.dispose()
  })

  it('wakes a live Session through native agent.followup + sessions.flush when a scheduled task triggers', async () => {
    const dir = await makeTempDir('omni-real-wake-')
    tempDirs.push(dir)
    const { Context } = await importFile(cordisEntry)
    const dshTools = await importFile(dshToolsEntry)
    const nativeRegistry = await importFile(nativeRegistryEntry)
    const root = new Context()
    root.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} })

    const calls: string[] = []
    const followups: any[] = []
    const flushed: unknown[] = []
    const agentSession = { id: 'sess-native', meta: { title: 'native wake integration' } }
    const agent = {
      id: 'sess-native',
      session: agentSession,
      status: 'idle',
      inbox: { pending: [] },
      followup(message: any) {
        calls.push('followup')
        followups.push(message)
        if (agent.status === 'idle') agent.status = 'running'
      },
      steer() {},
      inject() {},
      async whenIdle() {},
    }
    // Services registered before the plugin, mirroring DSH runtime service availability.
    root.provide('agents', { get: (sessionId: string) => sessionId === 'sess-native' ? agent : undefined })
    root.provide('sessions', {
      flush: async (session: unknown) => {
        calls.push('flush')
        flushed.push(session)
        return true
      },
    })

    await root.plugin(dshTools.default)
    await root.plugin(nativeRegistry)
    const fiber = root.plugin(omniAgent, {
      workspaceRoot: dir,
      dataDir: path.join(dir, 'omni-data'),
      features: { browser: false, egoBrowser: false, fsPro: false },
      shell: { defaultWaitMs: 5000 },
    })
    await fiber

    const runtime = root.get('omniAgent')
    expect(runtime.adapter.detect().agents).toBe(true)
    expect(runtime.adapter.detect().nativeWake).toBe(true)
    expect(runtime.adapter.detect().wakeMode).toBe('native-agent-followup')

    const scheduleTool = root.tools.get('schedule_task')
    const record = await scheduleTool.execute(
      { prompt: 'native wake integration check', durationSeconds: 0.05 },
      { agent: { id: 'sess-native', session: agentSession } },
    )
    expect(record.id).toBeTruthy()
    expect(record.sessionId).toBe('sess-native')

    await waitFor(() => followups.length >= 1, 5000)
    await waitFor(() => flushed.length >= 1, 5000)
    expect(calls).toEqual(['followup', 'flush'])
    const message = followups[0]
    expect(message.role).toBe('user')
    expect(typeof message.id).toBe('string')
    expect(message.content).toHaveLength(1)
    expect(message.content[0].type).toBe('text')
    expect(message.content[0].text).toContain('schedule.trigger')
    expect(message.content[0].text).toContain(record.id)
    expect(message.content[0].text).toContain('native wake integration check')
    expect(message.source).toEqual({ kind: 'schedule' })
    expect(Object.isFrozen(message)).toBe(true)
    expect(Object.isFrozen(message.content)).toBe(true)
    expect(Object.isFrozen(message.content[0])).toBe(true)
    expect(Object.isFrozen(message.source)).toBe(true)
    expect(flushed[0]).toBe(agentSession)
    expect(runtime.adapter.getStats().nativeFollowups).toBe(1)
    expect(runtime.adapter.getStats().flushesStarted).toBe(1)

    // An agent.message emitted through the bus wakes the same live Session natively too.
    runtime.bus.emit({
      kind: 'agent.message',
      sessionId: 'sess-native',
      senderId: 'worker-1',
      messageId: 'msg-1',
      message: 'please continue',
    })
    await waitFor(() => followups.length >= 2, 5000)
    await waitFor(() => flushed.length >= 2, 5000)
    expect(followups[1].content[0].text).toContain('agent.message')
    expect(followups[1].content[0].text).toContain('worker-1')
    expect(followups[1].content[0].text).toContain('please continue')
    expect(followups[1].source).toEqual({ kind: 'omni-agent', eventKind: 'agent.message' })

    await fiber.dispose()
    await root.fiber.dispose()
  })
})

describe.runIf(!realDshAvailable)('DSH real Cordis smoke (unavailable)', () => {
  it('documents that the real DSH installation was not found at DSH_INSTALL_ROOT', () => {
    expect(realDshAvailable).toBe(false)
  })
})
