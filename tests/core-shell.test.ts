import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CommandManager,
  LineRingBuffer,
  createShellTools,
  stripAnsi,
  type ShellManagerOptions,
} from '../src/plugins/core-shell.js'
import { EventBus, type OmniEvent } from '../src/shared/event-bus.js'
import { DshAdapter } from '../src/shared/dsh-adapter.js'
import { createMockContext, createMockTools, makeTempDir, cleanupDir, waitFor } from './helpers.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function setup(overrides: Partial<ShellManagerOptions> = {}) {
  const dir = await makeTempDir('omni-shell-')
  cleanups.push(() => cleanupDir(dir))
  const workspace = path.join(dir, 'workspace')
  await fs.promises.mkdir(workspace, { recursive: true })
  const manager = new CommandManager({
    workspaceRoot: workspace,
    allowedRoots: [workspace],
    dataDir: path.join(dir, 'data'),
    guardEnabled: false,
    minWaitMs: 50,
    // PowerShell + node cold starts commonly take 300-450ms on Windows; keep
    // generous defaults so synchronous expectations do not flake under load.
    defaultWaitMs: 3000,
    maxWaitMs: 5000,
    ...overrides,
  })
  cleanups.push(() => manager.dispose())
  const writeScript = async (name: string, source: string) => {
    const target = path.join(workspace, name)
    await fs.promises.writeFile(target, source, 'utf8')
    return target
  }
  return { dir, workspace, manager, writeScript }
}

describe('LineRingBuffer and stripAnsi', () => {
  it('retains only the newest lines and reports dropped lines', () => {
    const ring = new LineRingBuffer(3)
    expect(ring.push('a\nb\n')).toEqual([])
    const dropped = ring.push('c\nd\ne\npart')
    expect(dropped).toEqual(['a', 'b'])
    expect(ring.droppedLines).toBe(2)
    expect(ring.snapshot()).toBe('c\nd\ne\npart')
    expect(ring.lineCount).toBe(4)
  })

  it('normalizes CRLF and leaves partial tails visible', () => {
    const ring = new LineRingBuffer(5)
    ring.push('one\r\ntwo\r\nthr')
    ring.push('ee')
    expect(ring.snapshot()).toBe('one\ntwo\nthree')
  })

  it('strips ANSI color sequences and BOM', () => {
    expect(stripAnsi('\uFEFF\u001b[31mred\u001b[0m and \u001b]0;title\u0007ok')).toBe('red and ok')
  })
})

describe('CommandManager execution', () => {
  it('runs a command hidden and captures stdout, stderr and exit code', async () => {
    const { workspace, manager, writeScript } = await setup()
    await writeScript('hello.js', "console.log('hello-out'); console.error('hello-err');")
    const result = await manager.run('node hello.js', { cwd: workspace })
    expect(result.status).toBe('exited')
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('hello-out')
    expect(result.output).toContain('hello-err')
    expect(result.taskId).toMatch(/^task-/)
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('keeps non-zero exit codes and supports relative cwd plus env', async () => {
    const { workspace, manager, writeScript } = await setup()
    const sub = path.join(workspace, 'sub')
    await fs.promises.mkdir(sub)
    await writeScript('sub/env.js', "console.log(process.env.OMNI_TEST_VAR + '|' + process.cwd()); process.exit(7)")
    const result = await manager.run('node env.js', { cwd: 'sub', env: { OMNI_TEST_VAR: 'sentinel-env' } })
    expect(result.status).toBe('exited')
    expect(result.exitCode).toBe(7)
    expect(result.output).toContain('sentinel-env|')
    expect(result.output?.toLowerCase()).toContain('sub')
    expect(result.cwd?.toLowerCase()).toContain('sub')
  })

  it('normalizes UTF-8 output and ANSI colors', async () => {
    const { workspace, manager, writeScript } = await setup()
    await writeScript('utf8.js', "console.log('\\u001b[32m通过-中文\\u001b[0m')")
    const result = await manager.run('node utf8.js', { cwd: workspace })
    expect(result.output).toContain('通过-中文')
    expect(result.output).not.toContain('\u001b[')
  })

  it('refuses cwd paths outside allowed roots', async () => {
    const { manager } = await setup()
    await expect(manager.run('echo hi', { cwd: '..' })).rejects.toThrow(/escapes|outside|allowed/i)
  })

  it('rejects empty commands', async () => {
    const { manager } = await setup()
    await expect(manager.run('   ')).rejects.toThrow(/non-empty/)
  })

  it('returns NEED_APPROVAL and BLOCKED when guardrails are enabled', async () => {
    const { manager: guarded } = await setup({ guardEnabled: true })
    const safe = await guarded.run('echo guard-safe')
    expect(safe.status).toBe('exited')
    expect(safe.output).toContain('guard-safe')

    const approval = await guarded.run('git push origin main')
    expect(approval.status).toBe('NEED_APPROVAL')
    expect(approval.reason).toBeTruthy()
    expect(approval.taskId).toBeUndefined()

    const blocked = await guarded.run('rm -rf /')
    expect(blocked.status).toBe('BLOCKED')
    expect(blocked.reason).toBeTruthy()
  })
})

describe('background tasks, stdin and termination', () => {
  it('returns a taskId for long commands, reports status, and completes', async () => {
    const { workspace, manager, writeScript } = await setup()
    await writeScript('delay.js', "setTimeout(() => { console.log('finished-later') }, 1500)")
    const started = await manager.run('node delay.js', { cwd: workspace, waitMsBeforeAsync: 150 })
    expect(started.status).toBe('running_in_background')
    expect(started.taskId).toBeTruthy()
    const status = await manager.manage({ action: 'status', taskId: started.taskId })
    expect(status.status).toBe('running')

    const task = manager.getTask(started.taskId!)!
    await task.done
    const after = await manager.manage({ action: 'status', taskId: started.taskId })
    expect(after.status).toBe('exited')
    expect(after.exitCode).toBe(0)
    expect(String(after.output)).toContain('finished-later')
  })

  it('sends stdin lines and receives responses', async () => {
    const { workspace, manager, writeScript } = await setup()
    await writeScript('interactive.js', `
      process.stdin.setEncoding('utf8');
      let buf = '';
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          console.log('GOT:' + line);
          if (line === 'quit') process.exit(0);
        }
      });
      console.log('READY');
    `)
    const run = await manager.run('node interactive.js', { cwd: workspace, waitMsBeforeAsync: 150 })
    expect(run.status).toBe('running_in_background')
    const sent = await manager.sendInput(run.taskId!, 'hello')
    expect(sent.ok).toBe(true)
    expect(sent.bytesWritten).toBe(6)
    const task = manager.getTask(run.taskId!)!
    await waitFor(() => task.output.snapshot().includes('GOT:hello'), 5000)
    await manager.sendInput(run.taskId!, 'quit')
    await Promise.race([task.done, new Promise((r) => setTimeout(r, 5000))])
    expect(task.status).toBe('exited')
    const status = await manager.manage({ action: 'status', taskId: run.taskId })
    expect(String(status.output)).toContain('GOT:quit')
  })

  it('kills a running task and its child process tree', async () => {
    const { workspace, manager, writeScript } = await setup()
    const pidFile = path.join(workspace, 'child.pid')
    await writeScript('tree.js', `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      console.log('TREE_READY');
      setInterval(() => {}, 1000);
    `)
    const run = await manager.run('node tree.js', { cwd: workspace, waitMsBeforeAsync: 150 })
    expect(run.status).toBe('running_in_background')
    await waitFor(() => fs.existsSync(pidFile), 5000)
    const childPid = Number(await fs.promises.readFile(pidFile, 'utf8'))
    expect(childPid).toBeGreaterThan(0)
    const kill = await manager.killTask(run.taskId!)
    expect(kill.ok).toBe(true)
    expect(kill.killed).toBe(true)
    const task = manager.getTask(run.taskId!)!
    await Promise.race([task.done, new Promise((r) => setTimeout(r, 5000))])
    expect(task.status).toBe('killed')
    await waitFor(() => {
      try { process.kill(childPid, 0); return false } catch { return true }
    }, 8000, 100)
  })

  it('send_input and kill return clear errors for unknown or finished tasks', async () => {
    const { manager } = await setup()
    expect((await manager.manage({ action: 'status', taskId: 'nope' }))).toMatchObject({ ok: false, error: 'TASK_NOT_FOUND' })
    expect((await manager.manage({ action: 'send_input', taskId: 'nope', input: 'x' }))).toMatchObject({ ok: false, error: 'TASK_NOT_FOUND' })
    expect((await manager.manage({ action: 'kill', taskId: 'nope' }))).toMatchObject({ ok: false, error: 'TASK_NOT_FOUND' })
    expect((await manager.manage({ action: 'bogus' }))).toMatchObject({ ok: false, error: 'INVALID_ACTION' })
    const finished = await manager.run('echo done')
    const send = await manager.manage({ action: 'send_input', taskId: finished.taskId, input: 'x' })
    expect(send).toMatchObject({ ok: false, error: 'TASK_NOT_RUNNING' })
    const kill = await manager.manage({ action: 'kill', taskId: finished.taskId })
    expect(kill).toMatchObject({ ok: true, killed: false, status: 'exited' })
  })

  it('lists tasks and runToCompletion enforces a timeout', async () => {
    const { workspace, manager, writeScript } = await setup()
    await writeScript('slow.js', "console.log('starting'); setTimeout(() => { console.log('never') }, 3000)")
    const result = await manager.runToCompletion('node slow.js', { cwd: workspace, timeoutMs: 300 })
    expect(result.status).toBe('killed')
    expect(result.error).toMatch(/timed out/i)
    expect(result.output).toContain('starting')
    await manager.run('echo listed')
    const list = await manager.manage({ action: 'list' })
    expect(Number(list.count)).toBeGreaterThanOrEqual(2)
    expect(Array.isArray(list.tasks)).toBe(true)
  })
})

describe('output protection and lifecycle', () => {
  it('spills oversized output to a file and returns a compact summary', async () => {
    const { workspace, manager, writeScript } = await setup({ spillMaxBytes: 250, spillMaxLines: 10, maxRingBufferLines: 200 })
    await writeScript('spam.js', "for (let i = 0; i < 200; i++) console.log('line-' + i + '-' + 'x'.repeat(20));")
    const result = await manager.run('node spam.js', { cwd: workspace })
    expect(result.truncated).toBe(true)
    expect(result.spilledPath).toBeTruthy()
    expect(fs.existsSync(result.spilledPath!)).toBe(true)
    expect(Buffer.byteLength(result.output ?? '')).toBeLessThan(1200)
    expect(result.output).toContain('line-0')
    expect(result.output).toContain('line-199')
    const full = await fs.promises.readFile(result.spilledPath!, 'utf8')
    expect(full).toContain('line-100')
  })

  it('can persist dropped ring-buffer lines to a task log', async () => {
    const { workspace, writeScript } = await setup()
    const dataDir = path.join(path.dirname(workspace), 'data-logs')
    const logged = new CommandManager({
      workspaceRoot: workspace,
      allowedRoots: [workspace],
      dataDir,
      guardEnabled: false,
      maxRingBufferLines: 5,
      persistDroppedOutput: true,
      spillMaxBytes: 100000,
    })
    cleanups.push(() => logged.dispose())
    await writeScript('spam2.js', "for (let i = 0; i < 30; i++) console.log('row-' + i);")
    const result = await logged.run('node spam2.js', { cwd: workspace })
    expect(result.status).toBe('exited')
    const task = logged.getTask(result.taskId!)!
    expect(task.output.droppedLines).toBeGreaterThan(0)
    await task.done
    await waitFor(() => !!task.logPath && fs.existsSync(task.logPath), 2000)
    const persist = await fs.promises.readFile(task.logPath!, 'utf8')
    expect(persist).toContain('row-0')
    expect(persist).toContain('row-1')
  })

  it('emits task.complete with sessionId and forwards through adapter', async () => {
    const { workspace, writeScript } = await setup()
    await writeScript('quick.js', "console.log('quick')")
    const bus = new EventBus()
    const events: OmniEvent[] = []
    bus.on('task.complete', (event) => events.push(event))
    let forwarded = 0
    const adapter = new DshAdapter(createMockContext(), bus, { onNotify: () => { forwarded++ } })
    const wrapping = new CommandManager({
      workspaceRoot: workspace,
      allowedRoots: [workspace],
      dataDir: path.join(path.dirname(workspace), 'data2'),
      guardEnabled: false,
      runtime: {
        config: {
          workspaceRoot: workspace, dataDir: '', allowedRoots: [workspace], maxToolOutputBytes: 8192, maxToolOutputLines: 200,
          features: { shell: true, fsPro: false, browser: false, scheduler: false, skills: false, guardrails: false, orchestrator: false },
          shell: { defaultWaitMs: 500, minWaitMs: 50, maxWaitMs: 2000, maxRingBufferLines: 50, env: {}, persistDroppedOutput: false },
          browser: { headless: true, idleTimeoutMs: 1000, maxPages: 2 }, skills: {},
        },
        bus,
        adapter,
      },
    })
    cleanups.push(() => wrapping.dispose())
    await wrapping.run('node quick.js', { cwd: workspace, sessionId: 'sess-42' })
    await waitFor(() => events.length === 1, 2000)
    expect(events[0]).toMatchObject({ kind: 'task.complete', sessionId: 'sess-42', status: 'exited', exitCode: 0 })
    expect(forwarded).toBeGreaterThanOrEqual(1)
  })

  it('captures exec.agent.session.id and does not wake the native DSH Agent for synchronous task.complete', async () => {
    const { workspace, writeScript } = await setup()
    await writeScript('quick.js', "console.log('quick')")
    const bus = new EventBus()
    const followups: any[] = []
    const flushed: unknown[] = []
    let notified = 0
    const agentSession = { id: 'sess-agent', meta: {} }
    const agent = {
      id: 'sess-agent',
      session: agentSession,
      status: 'idle',
      inbox: { pending: [] },
      followup(message: any) { followups.push(message) },
      steer() {},
      inject() {},
      async whenIdle() {},
    }
    const ctx = createMockContext()
    ctx.provide('agents', { get: (id: string) => id === 'sess-agent' ? agent : undefined })
    ctx.provide('sessions', { flush: async (session: unknown) => { flushed.push(session); return true } })
    const adapter = new DshAdapter(ctx, bus, { onNotify: () => { notified++ } })
    const wrapping = new CommandManager({
      workspaceRoot: workspace,
      allowedRoots: [workspace],
      dataDir: path.join(path.dirname(workspace), 'data-wake'),
      guardEnabled: false,
      runtime: {
        config: {
          workspaceRoot: workspace, dataDir: '', allowedRoots: [workspace], maxToolOutputBytes: 8192, maxToolOutputLines: 200,
          features: { shell: true, fsPro: false, browser: false, scheduler: false, skills: false, guardrails: false, orchestrator: false },
          shell: { defaultWaitMs: 3000, minWaitMs: 50, maxWaitMs: 5000, maxRingBufferLines: 50, env: {}, persistDroppedOutput: false },
          browser: { headless: true, idleTimeoutMs: 1000, maxPages: 2 }, skills: {},
        },
        bus,
        adapter,
      },
    })
    cleanups.push(() => wrapping.dispose())
    const runTool = createShellTools(wrapping)[0]
    const result = await runTool.execute(
      { command: 'node quick.js', cwd: workspace },
      { agent: { session: { id: 'sess-agent' } } },
    ) as any
    expect(result.status).toBe('exited')
    await waitFor(() => bus.recent('task.complete').length === 1 && notified >= 1, 2000)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(bus.recent('task.complete')[0].sessionId).toBe('sess-agent')
    expect(followups).toHaveLength(0)
    expect(flushed).toHaveLength(0)
    expect(adapter.getStats().nativeFollowups).toBe(0)
  })

  it('wakes the native DSH Agent when a backgrounded task completes', async () => {
    const { workspace, writeScript } = await setup()
    await writeScript('delayed.js', "setTimeout(() => { console.log('delayed-done') }, 1000)")
    const bus = new EventBus()
    const followups: any[] = []
    const flushed: unknown[] = []
    const agentSession = { id: 'sess-agent', meta: {} }
    const agent = {
      id: 'sess-agent',
      session: agentSession,
      status: 'idle',
      inbox: { pending: [] },
      followup(message: any) { followups.push(message) },
      steer() {},
      inject() {},
      async whenIdle() {},
    }
    const ctx = createMockContext()
    ctx.provide('agents', { get: (id: string) => id === 'sess-agent' ? agent : undefined })
    ctx.provide('sessions', { flush: async (session: unknown) => { flushed.push(session); return true } })
    const adapter = new DshAdapter(ctx, bus)
    const wrapping = new CommandManager({
      workspaceRoot: workspace,
      allowedRoots: [workspace],
      dataDir: path.join(path.dirname(workspace), 'data-wake-bg'),
      guardEnabled: false,
      runtime: {
        config: {
          workspaceRoot: workspace, dataDir: '', allowedRoots: [workspace], maxToolOutputBytes: 8192, maxToolOutputLines: 200,
          features: { shell: true, fsPro: false, browser: false, scheduler: false, skills: false, guardrails: false, orchestrator: false },
          shell: { defaultWaitMs: 3000, minWaitMs: 50, maxWaitMs: 5000, maxRingBufferLines: 50, env: {}, persistDroppedOutput: false },
          browser: { headless: true, idleTimeoutMs: 1000, maxPages: 2 }, skills: {},
        },
        bus,
        adapter,
      },
    })
    cleanups.push(() => wrapping.dispose())
    const runTool = createShellTools(wrapping)[0]
    const result = await runTool.execute(
      { command: 'node delayed.js', cwd: workspace, waitMsBeforeAsync: 500 },
      { agent: { session: { id: 'sess-agent' } } },
    ) as any
    expect(result.status).toBe('running_in_background')
    expect(result.taskId).toBeTruthy()
    await waitFor(() => followups.length === 1, 5000)
    await waitFor(() => flushed.length === 1, 5000)
    expect(bus.recent('task.complete')[0].sessionId).toBe('sess-agent')
    const message = followups[0]
    expect(message.role).toBe('user')
    expect(message.content[0].text).toContain('task.complete')
    expect(message.content[0].text).toContain('node delayed.js')
    expect(message.content[0].text).toContain('sessionId: sess-agent')
    expect(flushed[0]).toBe(agentSession)
    expect(adapter.getStats().nativeFollowups).toBe(1)
  })

  it('disposes running tasks and rejects subsequent runs', async () => {
    const { workspace, manager, writeScript } = await setup()
    await writeScript('hang.js', 'setInterval(() => {}, 1000)')
    const started = await manager.run('node hang.js', { cwd: workspace, waitMsBeforeAsync: 100 })
    expect(started.status).toBe('running_in_background')
    const task = manager.getTask(started.taskId!)!
    await manager.dispose()
    expect(task.status).toBe('killed')
    await expect(manager.run('echo nope')).rejects.toThrow(/disposed/)
  })
})

describe('shell tool definitions', () => {
  it('registers run_silent_command and manage_task with valid schemas', async () => {
    const { manager } = await setup({ guardEnabled: true })
    const tools = createShellTools(manager)
    expect(tools.map((tool) => tool.name)).toEqual(['run_silent_command', 'manage_task'])
    const runTool = tools[0]
    await expect(runTool.execute({}, {})).rejects.toThrow(/command/)
    const result = await runTool.execute({ command: 'echo tool-safe' }, { sessionId: 's1' }) as any
    expect(result.status).toBe('exited')
    expect(result.output).toContain('tool-safe')
    const blocked = await runTool.execute({ command: 'rm -rf /' }, {}) as any
    expect(blocked.status).toBe('BLOCKED')
    const manageTool = tools[1]
    const list = await manageTool.execute({ action: 'list' }, {}) as any
    expect(list.ok).toBe(true)
    const ctx = createMockContext()
    void ctx
    const mocks = createMockTools()
    expect(mocks.register).toBeTypeOf('function')
  })

  it('uses DSH workingDirectory service session cwd when running commands outside base workspaceRoot', async () => {
    const { workspace } = await setup()
    const sessionDir = await makeTempDir('omni-shell-session-')
    cleanups.push(() => cleanupDir(sessionDir))
    const ctx = createMockContext()
    const sessionObj = { id: 'sess-cwd' }
    ctx.provide('workingDirectory', { get: (s: any) => s === sessionObj ? sessionDir : undefined })
    const adapter = new DshAdapter(ctx, new EventBus())
    const mgr = new CommandManager({
      workspaceRoot: workspace,
      allowedRoots: [workspace],
      dataDir: path.join(path.dirname(workspace), 'data-session-cwd'),
      guardEnabled: false,
      runtime: { config: {} as any, bus: new EventBus(), adapter },
    })
    cleanups.push(() => mgr.dispose())
    const runTool = createShellTools(mgr)[0]
    const res = await runTool.execute(
      { command: 'node -e "console.log(process.cwd())"' },
      { agent: { session: sessionObj } },
    ) as any
    expect(res.status).toBe('exited')
    expect(fs.realpathSync.native(res.output.trim())).toBe(fs.realpathSync.native(sessionDir))
  })
})
