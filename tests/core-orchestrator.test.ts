import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDir, createMockContext, makeTempDir } from './helpers.js'
import { EventBus } from '../src/shared/event-bus.js'
import type { RuntimeLike } from '../src/shared/runtime-types.js'
import {
  AgentMessageBus,
  OrchestratorError,
  WorktreeManager,
  applyOrchestrator,
  runParallelTasks,
  type OrchestratorManager,
  type ParallelTaskInput,
} from '../src/plugins/core-orchestrator.js'
import type { ShellRunResult } from '../src/plugins/core-shell.js'

const dirs: string[] = []

afterEach(async () => {
  while (dirs.length > 0) await cleanupDir(dirs.pop()!)
})

function fakeRuntime(workspaceRoot: string, overrides: Record<string, any> = {}): RuntimeLike {
  return {
    config: {
      workspaceRoot,
      dataDir: path.join(workspaceRoot, '.dsh-omni'),
      allowedRoots: [workspaceRoot],
      maxToolOutputBytes: 8192,
      maxToolOutputLines: 200,
      features: { shell: true, fsPro: false, browser: false, scheduler: false, skills: false, guardrails: true, orchestrator: true },
      shell: {
        defaultWaitMs: 8000,
        minWaitMs: 500,
        maxWaitMs: 30000,
        maxRingBufferLines: 2000,
        env: {},
        persistDroppedOutput: false,
      },
      browser: { headless: true, idleTimeoutMs: 10000, maxPages: 5 },
      skills: {},
      ...(overrides.config ?? {}),
    },
    bus: new EventBus(),
    adapter: {} as any,
    ...overrides,
  } as RuntimeLike
}

function initGitRepo(dir: string): void {
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', encoding: 'utf8' })
  git(['init'])
  git(['config', 'user.email', 'omni@example.test'])
  git(['config', 'user.name', 'Omni Test'])
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n', 'utf8')
  git(['add', 'base.txt'])
  git(['commit', '-m', 'initial'])
}

describe('AgentMessageBus', () => {
  it('queues messages per recipient, emits agent.message, and acknowledges pulls once', () => {
    const bus = new EventBus()
    const events: any[] = []
    bus.on('agent.message', (event) => events.push(event))
    const now = () => new Date('2026-01-02T03:04:05.000Z')
    const messages = new AgentMessageBus(bus, { now })

    const first = messages.send({ from: 'lead', recipient: 'worker-a', message: 'first' })
    const second = messages.send({ from: 'lead', recipient: 'worker-a', message: 'second' })
    const other = messages.send({ from: 'lead', recipient: 'worker-b', message: 'other' })
    expect(first.delivered).toBe(true)
    expect(first.queued).toBe(true)
    expect(first.createdAt).toBe('2026-01-02T03:04:05.000Z')
    expect(second.queueLength).toBe(2)
    expect(other.queueLength).toBe(1)
    expect(messages.unreadCount('worker-a')).toBe(2)
    expect(events).toHaveLength(3)
    expect(events[0]).toMatchObject({ kind: 'agent.message', senderId: 'lead', recipient: 'worker-a', message: 'first', messageId: first.id })

    const pulled = messages.pull('worker-a', 1)
    expect(pulled.messages).toHaveLength(1)
    expect(pulled.messages[0]).toMatchObject({ id: first.id, from: 'lead', recipient: 'worker-a', message: 'first', read: true })
    expect(pulled.remaining).toBe(1)

    const rest = messages.pull('worker-a')
    expect(rest.messages.map((m) => m.id)).toEqual([second.id])
    expect(rest.remaining).toBe(0)

    const again = messages.pull('worker-a')
    expect(again.messages).toEqual([])
    expect(messages.unreadCount('worker-a')).toBe(0)
    expect(messages.unreadCount('worker-b')).toBe(1)
  })

  it('validates names, message bodies and default sender', () => {
    const messages = new AgentMessageBus()
    expect(messages.send({ recipient: ' worker ', message: 'hi' })).toMatchObject({ from: 'agent', recipient: 'worker' })
    expect(() => messages.send({ recipient: '', message: 'x' })).toThrow(OrchestratorError)
    expect(() => messages.send({ recipient: 'a', message: '   ' })).toThrow(OrchestratorError)
    expect(() => messages.pull('')).toThrow(OrchestratorError)
  })
})

describe('WorktreeManager', () => {
  it('creates an isolated worktree on a new branch and cleans it up with optional branch deletion', async () => {
    const workspace = await makeTempDir('omni-git-')
    dirs.push(workspace)
    initGitRepo(workspace)
    const manager = new WorktreeManager({ workspaceRoot: workspace })

    const first = await manager.create({ taskId: 'feature-a' })
    expect(first.branchName).toBe('omni/feature-a')
    expect(first.worktreePath).toBe(path.join(fs.realpathSync.native(workspace), '.dsh-worktrees', 'feature-a'))
    expect(fs.readFileSync(path.join(first.worktreePath, 'base.txt'), 'utf8').trim()).toBe('base')

    // New untracked files in main do not leak into the isolated worktree.
    fs.writeFileSync(path.join(workspace, 'main-only.txt'), 'main')
    expect(fs.existsSync(path.join(first.worktreePath, 'main-only.txt'))).toBe(false)
    fs.writeFileSync(path.join(first.worktreePath, 'worktree-only.txt'), 'wt')
    expect(fs.existsSync(path.join(workspace, 'worktree-only.txt'))).toBe(false)

    const branches = execFileSync('git', ['branch', '--list', 'omni/feature-a'], { cwd: workspace, encoding: 'utf8' })
    expect(branches).toContain('omni/feature-a')

    const cleanup = await manager.cleanup({ taskId: 'feature-a' })
    expect(cleanup).toMatchObject({ taskId: 'feature-a', removed: true, branchName: 'omni/feature-a', branchDeleted: false })
    expect(fs.existsSync(first.worktreePath)).toBe(false)
    const branchStillThere = execFileSync('git', ['branch', '--list', 'omni/feature-a'], { cwd: workspace, encoding: 'utf8' })
    expect(branchStillThere).toContain('omni/feature-a')

    const second = await manager.create({ taskId: 'feature-b', branchName: 'custom/branch-b' })
    expect(second.branchName).toBe('custom/branch-b')
    const cleaned = await manager.cleanup({ taskId: 'feature-b', deleteBranch: true })
    expect(cleaned.branchDeleted).toBe(true)
    const gone = execFileSync('git', ['branch', '--list', 'custom/branch-b'], { cwd: workspace, encoding: 'utf8' })
    expect(gone.trim()).toBe('')

    await expect(manager.cleanup({ taskId: 'feature-b' })).rejects.toMatchObject({ code: 'WORKTREE_NOT_FOUND' })
  }, 30_000)

  it('rejects traversal task ids, invalid branches, duplicates, and missing base refs', async () => {
    const workspace = await makeTempDir('omni-git-bad-')
    dirs.push(workspace)
    initGitRepo(workspace)
    const manager = new WorktreeManager({ workspaceRoot: workspace })
    await expect(manager.create({ taskId: '../escape' })).rejects.toMatchObject({ code: 'INVALID_TASK_ID' })
    await expect(manager.create({ taskId: '..' })).rejects.toMatchObject({ code: 'INVALID_TASK_ID' })
    await expect(manager.create({ taskId: 'ok', branchName: '-evil' })).rejects.toMatchObject({ code: 'INVALID_BRANCH' })
    await expect(manager.create({ taskId: 'ok', baseRef: '--help' })).rejects.toMatchObject({ code: 'INVALID_BASE_REF' })
    await expect(manager.create({ taskId: 'ok', baseRef: 'does-not-exist' })).rejects.toMatchObject({ code: 'GIT_FAILED' })

    const created = await manager.create({ taskId: 'dupe' })
    expect(fs.existsSync(created.worktreePath)).toBe(true)
    await expect(manager.create({ taskId: 'dupe' })).rejects.toMatchObject({ code: 'WORKTREE_EXISTS' })
  }, 30_000)
})

describe('runParallelTasks', () => {
  it('limits concurrency, preserves input order, and summarizes pass/fail/error', async () => {
    let active = 0
    let maxActive = 0
    const shell = {
      async runToCompletion(command: string): Promise<ShellRunResult> {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, command === 'slow' ? 80 : 15))
        active--
        if (command === 'slow') return { status: 'exited', exitCode: 0, durationMs: 80, output: 'slow ok' }
        if (command === 'pass') return { status: 'exited', exitCode: 0, durationMs: 20, output: 'ok' }
        if (command === 'fail') return { status: 'exited', exitCode: 2, durationMs: 21, output: `prefix-${'x'.repeat(2500)}-TAIL` }
        if (command === 'spill') return { status: 'exited', exitCode: 1, durationMs: 22, output: 'summary', truncated: true, spilledPath: '/tmp/full.log' }
        if (command === 'error-status') return { status: 'failed', exitCode: null, durationMs: 23, output: 'spawn failed', error: 'ENOENT' }
        throw new Error('runner exploded')
      },
    }
    const tasks: ParallelTaskInput[] = [
      { id: 'a', command: 'slow' },
      { id: 'b', command: 'pass' },
      { id: 'c', command: 'fail' },
      { id: 'd', command: 'spill' },
      { id: 'e', command: 'error-status' },
      { id: 'f', command: 'throw' },
    ]
    const result = await runParallelTasks(shell, tasks, { concurrency: 2, failureSliceChars: 400 })
    expect(result).toMatchObject({ total: 6, passed: 2, failed: 2, errors: 2 })
    expect(result.results.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    expect(result.results[0]).toMatchObject({ status: 'passed', exitCode: 0 })
    expect(result.results[0].output).toBeUndefined()
    expect(result.results[1]).toMatchObject({ status: 'passed', exitCode: 0 })
    expect(result.results[2]).toMatchObject({ status: 'failed', exitCode: 2 })
    expect(result.results[2].output!.length).toBeLessThan(500)
    expect(result.results[2].output).toContain('TAIL')
    expect(result.results[3]).toMatchObject({ status: 'failed', truncated: true, spilledPath: '/tmp/full.log' })
    expect(result.results[4]).toMatchObject({ status: 'error', exitCode: null, error: 'ENOENT' })
    expect(result.results[5]).toMatchObject({ status: 'error', error: 'runner exploded' })
    expect(maxActive).toBe(2)
  })

  it('validates task arrays, duplicate ids, and concurrency bounds', async () => {
    const shell = { async runToCompletion(): Promise<ShellRunResult> { return { status: 'exited', exitCode: 0 } } }
    await expect(runParallelTasks(shell, [])).rejects.toMatchObject({ code: 'INVALID_TASKS' })
    await expect(runParallelTasks(shell, [{ command: ' ' }])).rejects.toMatchObject({ code: 'INVALID_TASKS' })
    await expect(runParallelTasks(shell, [{ id: 'x', command: 'a' }, { id: 'x', command: 'b' }])).rejects.toMatchObject({ code: 'INVALID_TASKS' })
    const clamped = await runParallelTasks(shell, [1, 2, 3].map((n) => ({ id: `t${n}`, command: 'ok' })), { concurrency: 99 })
    expect(clamped.passed).toBe(3)
  })
})

describe('orchestrator tools and real fan-out', () => {
  it('registers all tools, exposes pull_messages, and shuts down its owned shell on dispose', async () => {
    const workspace = await makeTempDir('omni-orch-')
    dirs.push(workspace)
    initGitRepo(workspace)
    const ctx = createMockContext()
    const runtime = fakeRuntime(workspace)
    const manager: OrchestratorManager = applyOrchestrator(ctx, runtime)
    expect([...ctx.tools.registered.keys()].sort()).toEqual([
      'agent_send_message', 'pull_messages', 'run_parallel_tasks', 'worktree_cleanup', 'worktree_create',
    ])
    const send = ctx.tools.registered.get('agent_send_message')!
    const receipt = await send.execute({ from: 'lead', recipient: 'worker', message: 'hello' }, { agent: { id: 'lead' } }) as any
    expect(receipt.delivered).toBe(true)
    const pull = ctx.tools.registered.get('pull_messages')!
    const pulled = await pull.execute({ recipient: 'worker' }, {}) as any
    expect(pulled.messages).toHaveLength(1)
    expect(pulled.messages[0].message).toBe('hello')
    expect(((await pull.execute({ recipient: 'worker' }, {})) as any).messages).toEqual([])

    const create = ctx.tools.registered.get('worktree_create')!
    const created = await create.execute({ taskId: 'tool-task' }, {}) as any
    expect(fs.existsSync(created.worktreePath)).toBe(true)
    const cleanup = ctx.tools.registered.get('worktree_cleanup')!
    const cleaned = await cleanup.execute({ taskId: 'tool-task', deleteBranch: true }, {}) as any
    expect(cleaned).toMatchObject({ removed: true, branchDeleted: true })

    const parallel = ctx.tools.registered.get('run_parallel_tasks')!
    const result = await parallel.execute({
      concurrency: 2,
      tasks: [
        { id: 'ok', command: `node -e "console.log('HELLO-PARALLEL')"` },
        { id: 'bad', command: `node -e "console.log('y'.repeat(3000)); process.exit(3)"` },
      ],
    }, {}) as any
    expect(result.total).toBe(2)
    expect(result.passed).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.results[0]).toMatchObject({ id: 'ok', status: 'passed', exitCode: 0 })
    expect(result.results[1]).toMatchObject({ id: 'bad', status: 'failed', exitCode: 3 })
    expect(result.results[1].output.length).toBeLessThan(2200)
    expect(result.results[1].output).toContain('yyyy')

    await ctx.dispose()
    expect(manager.shell).toBeDefined()
  }, 40_000)

  it('spills oversized run_parallel_tasks tool results to a full-output file', async () => {
    const workspace = await makeTempDir('omni-orch-spill-')
    dirs.push(workspace)
    const ctx = createMockContext()
    const runtime = fakeRuntime(workspace, {
      config: {
        workspaceRoot: workspace,
        dataDir: path.join(workspace, '.dsh-omni'),
        allowedRoots: [workspace],
        maxToolOutputBytes: 160,
        maxToolOutputLines: 6,
        features: { shell: true, fsPro: false, browser: false, scheduler: false, skills: false, guardrails: true, orchestrator: true },
        shell: { defaultWaitMs: 8000, minWaitMs: 500, maxWaitMs: 30000, maxRingBufferLines: 2000, env: {}, persistDroppedOutput: false },
        browser: { headless: true, idleTimeoutMs: 10000, maxPages: 5 },
        skills: {},
      },
    })
    applyOrchestrator(ctx, runtime)
    const tool = ctx.tools.registered.get('run_parallel_tasks')!
    const result = await tool.execute({
      tasks: [
        { id: 'one', command: 'node -e "console.log(1)"' },
        { id: 'two', command: 'node -e "console.log(2)"' },
      ],
    }, {}) as any
    expect(result.truncated).toBe(true)
    expect(result.spilledPath).toBeTruthy()
    expect(fs.statSync(result.spilledPath).size).toBeGreaterThan(160)
    expect(result.output).toContain('output truncated')
    await ctx.dispose()
  }, 30_000)
})
