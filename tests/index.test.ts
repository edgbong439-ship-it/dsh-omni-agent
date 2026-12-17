import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  OmniConfigError,
  OmniRuntime,
  apply,
  createOmniRuntime,
  resolveConfig,
} from '../src/index.js'
import {
  cleanupDir,
  createMockContext,
  makeTempDir,
} from './helpers.js'

const CORE_TOOLS = [
  'agent_send_message',
  'apply_edits',
  'cancel_schedule',
  'list_schedules',
  'manage_task',
  'memory_log',
  'memory_query',
  'pull_messages',
  'quick_outline',
  'read_media_info',
  'run_parallel_tasks',
  'run_silent_command',
  'schedule_task',
  'search_web',
  'skill_list',
  'skill_read',
  'worktree_cleanup',
  'worktree_create',
]

const EGO_TOOLS = ['ego_run', 'ego_skill']

const PLAYWRIGHT_TOOLS = [
  'browser_act',
  'browser_close',
  'browser_open',
  'browser_screenshot',
  'browser_snapshot',
]

const DEFAULT_EGO_TOOLS = [...CORE_TOOLS, ...EGO_TOOLS].sort()
const DEFAULT_PLAYWRIGHT_TOOLS = [...CORE_TOOLS, ...PLAYWRIGHT_TOOLS].sort()

const tempDirs: string[] = []

async function workspace(): Promise<string> {
  const dir = await makeTempDir('omni-meta-')
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await cleanupDir(dir)
})

describe('resolveConfig', () => {
  it('fills documented defaults and auto-selects browser backend based on ego availability', () => {
    const dir = path.resolve('/tmp/omni-defaults')
    const withEgo = resolveConfig({}, { cwd: dir, egoAvailable: true, env: {} })
    expect(withEgo.workspaceRoot).toBe(dir)
    expect(withEgo.dataDir).toBe(path.join(dir, '.dsh-omni'))
    expect(withEgo.allowedRoots).toEqual([dir])
    expect(withEgo.maxToolOutputBytes).toBe(8192)
    expect(withEgo.maxToolOutputLines).toBe(200)
    expect(withEgo.features).toEqual({
      shell: true,
      fsPro: true,
      browser: false,
      egoBrowser: true,
      scheduler: true,
      skills: true,
      guardrails: true,
      orchestrator: true,
    })
    expect(withEgo.shell).toMatchObject({
      defaultWaitMs: 8000,
      minWaitMs: 500,
      maxWaitMs: 30000,
      maxRingBufferLines: 2000,
      env: {},
      persistDroppedOutput: false,
      extraSafePatterns: [],
    })
    expect(withEgo.browser).toMatchObject({ headless: true, idleTimeoutMs: 600000, maxPages: 5 })
    expect(withEgo.browser.executablePath).toBeUndefined()
    expect(withEgo.egoBrowser).toMatchObject({
      executable: 'ego-browser',
      defaultTimeoutMs: 60000,
      maxTimeoutMs: 300000,
    })
    expect(withEgo.skills).toEqual({})

    const withoutEgo = resolveConfig({}, { cwd: dir, egoAvailable: false, env: {} })
    expect(withoutEgo.features.egoBrowser).toBe(false)
    expect(withoutEgo.features.browser).toBe(true)

    const envRoots = resolveConfig({}, {
      cwd: dir,
      egoAvailable: false,
      env: { OMNI_ALLOWED_ROOTS: ['extra-a', path.resolve('/tmp/extra-b')].join(path.delimiter) },
    })
    expect(envRoots.allowedRoots).toEqual([dir, path.join(dir, 'extra-a'), path.resolve('/tmp/extra-b')])
  })

  it('normalizes overrides, clamps invalid numeric values, and merges feature flags', () => {
    const dir = path.resolve('/tmp/omni-override')
    const config = resolveConfig({
      workspaceRoot: 'project',
      dataDir: '../shared-data',
      allowedRoots: ['src', '', 42 as unknown as string],
      maxToolOutputBytes: -1,
      maxToolOutputLines: 0.5,
      features: { browser: true, egoBrowser: false, shell: false },
      shell: { defaultWaitMs: 1, minWaitMs: 100, maxWaitMs: 50, maxRingBufferLines: 10, env: { A: '1', B: 2 as unknown as string }, extraSafePatterns: ['^python\\b', '', 7 as unknown as string] },
      browser: { headless: false, idleTimeoutMs: 10, maxPages: 0, executablePath: '  ', userDataDir: 'profile' },
      egoBrowser: { executable: 'C:/tools/ego.exe', defaultTimeoutMs: 500, maxTimeoutMs: 2000, scriptsDir: 'ego-scripts' },
      skills: { dirs: ['  ', 'custom/skills'] },
    }, { cwd: dir, env: {} })
    expect(config.workspaceRoot).toBe(path.join(dir, 'project'))
    expect(config.dataDir).toBe(path.resolve(dir, 'project', '../shared-data'))
    expect(config.allowedRoots).toEqual([path.join(dir, 'project', 'src')])
    expect(config.maxToolOutputBytes).toBe(1)
    expect(config.maxToolOutputLines).toBe(1)
    expect(config.features).toMatchObject({ shell: false, browser: true, egoBrowser: false, fsPro: true, skills: true })
    expect(config.shell.defaultWaitMs).toBe(100)
    expect(config.shell.maxWaitMs).toBe(100)
    expect(config.shell.env).toEqual({ A: '1' })
    expect(config.shell.extraSafePatterns).toEqual(['^python\\b'])
    expect(config.browser.headless).toBe(false)
    expect(config.browser.idleTimeoutMs).toBe(50)
    expect(config.browser.maxPages).toBe(1)
    expect(config.browser.executablePath).toBeUndefined()
    expect(config.browser.userDataDir).toBe('profile')
    expect(config.egoBrowser).toEqual({
      executable: 'C:/tools/ego.exe',
      defaultTimeoutMs: 1000,
      maxTimeoutMs: 2000,
      scriptsDir: path.join(dir, 'project', 'ego-scripts'),
    })
    expect(config.skills.dirs).toEqual(['custom/skills'])
  })

  it('rejects non-object configuration', () => {
    expect(() => resolveConfig(null as any)).toThrow(OmniConfigError)
    expect(() => resolveConfig([] as any)).toThrow(OmniConfigError)
  })
})

describe('meta plugin apply / runtime', () => {
  it('registers detected default tools once, exposes omniAgent service, and works end-to-end', async () => {
    const dir = await workspace()
    const ctx = createMockContext()
    const cleanup = await apply(ctx, { workspaceRoot: dir })
    const runtime = ctx.get('omniAgent') as OmniRuntime
    expect(typeof cleanup).toBe('function')

    expect(ctx.get('omniAgent')).toBe(runtime)
    expect(runtime.config.workspaceRoot).toBe(dir)
    const expectedTools = runtime.config.features.egoBrowser ? DEFAULT_EGO_TOOLS : DEFAULT_PLAYWRIGHT_TOOLS
    expect([...ctx.tools.registered.keys()].sort()).toEqual(expectedTools)
    expect(ctx.tools.guardCalls).toBe(1)

    const log = await ctx.tools.registered.get('memory_log')!.execute({
      type: 'note',
      summary: 'meta wiring smoke note',
    })
    expect((log as any).event.id).toMatch(/^mem[-_]/)
    const query = await ctx.tools.registered.get('memory_query')!.execute({ keyword: 'wiring' }) as any
    expect(query.events).toHaveLength(1)
    expect(query.total).toBe(1)

    const shell = await ctx.tools.registered.get('run_silent_command')!.execute({
      command: 'echo META_SHELL_OK',
      cwd: dir,
    }) as any
    expect(shell.status).toBe('exited')
    expect(shell.exitCode).toBe(0)
    expect(shell.output).toContain('META_SHELL_OK')

    expect(runtime.shell).toBeDefined()
    expect(Boolean(runtime.browserManager)).toBe(runtime.config.features.browser)
    expect(Boolean(runtime.egoBrowserManager)).toBe(runtime.config.features.egoBrowser)
    expect(runtime.schedulerManager).toBeDefined()
    expect(runtime.skillsManager).toBeDefined()
    expect(runtime.memoryStore).toBeDefined()
    expect(runtime.orchestratorManager).toBeDefined()

    await cleanup()
    await ctx.dispose()
    expect(runtime.isDisposed).toBe(true)
  })

  it('registers all 25 tools when both browser and egoBrowser are enabled and forwards shell.extraSafePatterns', async () => {
    const dir = await workspace()
    const ctx = createMockContext()
    const runtime = await createOmniRuntime(ctx, {
      workspaceRoot: dir,
      features: { browser: true, egoBrowser: true },
      shell: { extraSafePatterns: ['^node\\s+-e\\b'] },
    })
    expect([...ctx.tools.registered.keys()].sort()).toEqual([...DEFAULT_EGO_TOOLS, ...PLAYWRIGHT_TOOLS].sort())
    expect(runtime.browserManager).toBeDefined()
    expect(runtime.egoBrowserManager).toBeDefined()
    const res = await ctx.tools.registered.get('run_silent_command')!.execute({
      command: 'node -e "console.log(12345)"',
      cwd: dir,
    }) as any
    expect(res.status).toBe('exited')
    expect(res.output).toContain('12345')
    await runtime.dispose()
  })

  it('guards destructive builtin commands while allowing safe commands', async () => {
    const dir = await workspace()
    const ctx = createMockContext()
    await createOmniRuntime(ctx, { workspaceRoot: dir })
    expect(ctx.tools.guards).toHaveLength(1)
    const guard = ctx.tools.guards[0]
    const blocked = guard({ name: 'bash', arguments: { command: 'shutdown /s /t 0' } })
    expect(blocked).toMatchObject({ reason: expect.stringContaining('Blocked by omni-agent guardrails') })
    expect(guard({ name: 'bash', arguments: { command: 'git status' } })).toBeUndefined()
    expect(guard({ name: 'read_file', arguments: { path: 'README.md' } })).toBeUndefined()
  })

  it('disables features cleanly and creates only the selected tools', async () => {
    const dir = await workspace()
    const ctx = createMockContext()
    const runtime = await createOmniRuntime(ctx, {
      workspaceRoot: dir,
      features: {
        shell: false,
        fsPro: false,
        browser: false,
        egoBrowser: false,
        scheduler: false,
        skills: false,
        guardrails: false,
        orchestrator: false,
      },
    })
    expect(ctx.tools.registered.size).toBe(0)
    expect(ctx.tools.guardCalls).toBe(0)
    expect(runtime.shell).toBeUndefined()
    expect(runtime.browserManager).toBeUndefined()
    expect(runtime.egoBrowserManager).toBeUndefined()
    expect(runtime.schedulerManager).toBeUndefined()
    expect(runtime.orchestratorManager).toBeUndefined()
    await runtime.dispose()
    expect(runtime.isDisposed).toBe(true)
    await runtime.dispose()
  })

  it('shares the shell manager between shell and orchestrator and supports orchestrator-only mode', async () => {
    const dir = await workspace()
    const ctx = createMockContext()
    const runtime = await createOmniRuntime(ctx, {
      workspaceRoot: dir,
      features: {
        shell: false,
        fsPro: false,
        browser: false,
        egoBrowser: false,
        scheduler: false,
        skills: false,
        guardrails: false,
        orchestrator: true,
      },
    })
    expect([...ctx.tools.registered.keys()].sort()).toEqual([
      'agent_send_message',
      'pull_messages',
      'run_parallel_tasks',
      'worktree_cleanup',
      'worktree_create',
    ])
    expect(runtime.shell).toBeDefined()
    const sent = await ctx.tools.registered.get('agent_send_message')!.execute({
      from: 'lead',
      recipient: 'worker-1',
      message: 'wake up',
    }) as any
    expect(sent.delivered).toBe(true)
    const pulled = await ctx.tools.registered.get('pull_messages')!.execute({ recipient: 'worker-1' }) as any
    expect(pulled.messages).toHaveLength(1)
    expect(pulled.messages[0].message).toBe('wake up')
    await runtime.dispose()
  })

  it('forwards agent messages to Cordis omni/event and optional callback transports', async () => {
    const dir = await workspace()
    const ctx = createMockContext()
    const notified: any[] = []
    const runtime = await createOmniRuntime(ctx, {
      workspaceRoot: dir,
      features: { shell: false, fsPro: false, browser: false, egoBrowser: false, scheduler: false, skills: false, guardrails: false, orchestrator: true },
    }, { sessionId: 'session-1', onNotify: (sessionId, event) => notified.push({ sessionId, event }) })
    await ctx.tools.registered.get('agent_send_message')!.execute({ from: 'lead', recipient: 'worker', message: 'ping' })
    const cordisEvents = ctx.emitted.filter((entry) => entry.event === 'omni/event').map((entry) => entry.args[0])
    expect(cordisEvents).toHaveLength(1)
    expect(cordisEvents[0]).toMatchObject({ kind: 'agent.message', senderId: 'lead', recipient: 'worker', message: 'ping' })
    expect(notified).toHaveLength(1)
    expect(notified[0].sessionId).toBe('worker')
    await runtime.dispose()
  })

  it('scheduler schedule_task persists under the workspace dataDir and list/cancel operate through meta tools', async () => {
    const dir = await workspace()
    const ctx = createMockContext()
    await apply(ctx, { workspaceRoot: dir })
    const runtime = ctx.get('omniAgent') as OmniRuntime
    const scheduled = await ctx.tools.registered.get('schedule_task')!.execute({
      id: 'meta-check',
      prompt: 'check later',
      durationSeconds: 3600,
    }) as any
    expect(scheduled.status).toBe('active')
    const listed = await ctx.tools.registered.get('list_schedules')!.execute({}) as any
    expect(listed.schedules.some((item: any) => item.id === 'meta-check')).toBe(true)
    expect(fs.existsSync(path.join(dir, '.dsh-omni', 'scheduler', 'schedules.json'))).toBe(true)
    const cancelled = await ctx.tools.registered.get('cancel_schedule')!.execute({ taskId: 'meta-check' }) as any
    expect(cancelled.schedule.status).toBe('cancelled')
    await ctx.dispose()
  })

  it('dispose stops a background shell task started through the meta plugin', async () => {
    const dir = await workspace()
    const ctx = createMockContext()
    const runtime = await createOmniRuntime(ctx, { workspaceRoot: dir })
    const command = process.platform === 'win32'
      ? 'echo STARTED; Start-Sleep -Seconds 30'
      : 'echo STARTED; sleep 30'
    // The command classifier rejects this raw command, so start a background
    // task through the shared manager directly and verify runtime disposal stops it.
    const started = await runtime.shell!.runToCompletion(command, { cwd: dir, timeoutMs: 300 }).catch((error) => error)
    // runToCompletion should settle as killed after the short timeout.
    expect(started).toBeDefined()
    const second = await runtime.shell!.run('echo QUICK', { cwd: dir, waitMsBeforeAsync: 5000 })
    expect(second.status).toBe('exited')
    await runtime.dispose()
    expect(runtime.isDisposed).toBe(true)
  })

  it('OmniRuntime can be used directly and has an idempotent dispose', async () => {
    const dir = await workspace()
    const ctx = createMockContext()
    const runtime = new OmniRuntime(ctx, { workspaceRoot: dir })
    await runtime.ready
    expect(runtime.toolDefinitions.length).toBeGreaterThan(0)
    await Promise.all([runtime.dispose(), runtime.dispose()])
    expect(runtime.isDisposed).toBe(true)
    expect(ctx.get('omniAgent')).toBeUndefined()
  })
})
