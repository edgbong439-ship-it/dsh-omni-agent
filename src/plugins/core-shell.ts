import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import type { ContextLike, ToolDefinitionLike, ToolExecutionLike } from '../shared/tool.js'
import { attachTools, makeTool, objectSchema, serializeError } from '../shared/tool.js'
import { assertWithinRoots } from '../shared/path-guard.js'
import { spillIfNeeded, type SpillResult } from '../shared/output-spill.js'
import { killProcessTree } from '../shared/process-tree.js'
import { classifyCommandDetailed, type CommandRisk } from './guardrails.js'
import type { OmniEvent } from '../shared/event-bus.js'
import type { RuntimeLike } from '../shared/runtime-types.js'

export type TaskStatus = 'running' | 'exited' | 'killed' | 'failed'

const ANSI_PATTERN = /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '').replace(/\uFEFF/g, '')
}

/** Bounded line ring buffer retaining the newest N lines and the partial tail. */
export class LineRingBuffer {
  private readonly lines: string[] = []
  private partial = ''
  private dropped = 0
  readonly maxLines: number

  constructor(maxLines: number) {
    this.maxLines = Math.max(1, Math.floor(maxLines))
  }

  push(chunk: string): string[] {
    const normalized = chunk.replace(/\r\n/g, '\n')
    const combined = this.partial + normalized
    const parts = combined.split('\n')
    this.partial = parts.pop() ?? ''
    return this.appendLines(parts)
  }

  private appendLines(newLines: string[]): string[] {
    const dropped: string[] = []
    for (const line of newLines) {
      this.lines.push(line)
      if (this.lines.length > this.maxLines) {
        const removed = this.lines.shift()
        if (removed !== undefined) { dropped.push(removed); this.dropped++ }
      }
    }
    return dropped
  }

  snapshot(includePartial = true): string {
    const out = this.lines.slice()
    if (includePartial && this.partial.length > 0) out.push(this.partial)
    return out.join('\n')
  }

  get droppedLines(): number { return this.dropped }
  get lineCount(): number { return this.lines.length + (this.partial ? 1 : 0) }
}

export interface ShellManagerOptions {
  workspaceRoot: string
  allowedRoots?: string[]
  dataDir?: string
  defaultWaitMs?: number
  minWaitMs?: number
  maxWaitMs?: number
  maxRingBufferLines?: number
  spillMaxBytes?: number
  spillMaxLines?: number
  env?: Record<string, string>
  guardEnabled?: boolean
  persistDroppedOutput?: boolean
  extraSafePatterns?: string[]
  taskLogDir?: string
  runtime?: RuntimeLike
}

export interface RunOptions {
  cwd?: string
  defaultCwd?: string
  extraAllowedRoots?: string[]
  env?: Record<string, string>
  waitMsBeforeAsync?: number
  timeoutMs?: number
  sessionId?: string
}

export interface ShellRunResult {
  status: 'running_in_background' | 'exited' | 'killed' | 'failed' | 'BLOCKED' | 'NEED_APPROVAL'
  taskId?: string
  command?: string
  cwd?: string
  exitCode?: number | null
  signal?: string | null
  output?: string
  truncated?: boolean
  spilledPath?: string | null
  bytes?: number
  lines?: number
  startedAt?: string | null
  endedAt?: string | null
  durationMs?: number | null
  error?: string
  reason?: string
  risk?: CommandRisk
}

interface TaskRecord {
  id: string
  command: string
  cwd: string
  status: TaskStatus
  exitCode: number | null
  signal: string | null
  startedAt: number
  endedAt: number | null
  child: ChildProcess
  output: LineRingBuffer
  done: Promise<void>
  resolveDone: () => void
  killRequested: boolean
  /** True only when run() timed out and returned control while the task was still running. */
  backgrounded: boolean
  sessionId?: string
  spawnError?: string
  logPath?: string
  logWrites: Promise<void>
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString()
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class CommandManager {
  private readonly options: ShellManagerOptions
  private readonly tasks = new Map<string, TaskRecord>()
  private readonly workspaceRoot: string
  private readonly allowedRoots: string[]
  private readonly spillDir: string
  private readonly taskLogDir?: string
  private readonly guardEnabled: boolean
  private readonly defaultWaitMs: number
  private readonly minWaitMs: number
  private readonly maxWaitMs: number
  private readonly spillMaxBytes?: number
  private readonly spillMaxLines?: number
  private readonly extraSafePatterns?: string[]
  private counter = 0
  private disposed = false

  constructor(options: ShellManagerOptions) {
    this.options = options
    this.workspaceRoot = path.resolve(options.workspaceRoot)
    this.allowedRoots = (options.allowedRoots ?? [this.workspaceRoot]).map((root) => path.resolve(root))
    this.defaultWaitMs = Math.max(1, options.defaultWaitMs ?? 8000)
    this.minWaitMs = Math.max(1, options.minWaitMs ?? 500)
    this.maxWaitMs = Math.max(this.minWaitMs, options.maxWaitMs ?? 30000)
    this.spillDir = path.join(options.dataDir ?? path.join(this.workspaceRoot, '.dsh-omni'), 'spill')
    this.guardEnabled = options.guardEnabled ?? true
    this.spillMaxBytes = options.spillMaxBytes
    this.spillMaxLines = options.spillMaxLines
    this.extraSafePatterns = options.extraSafePatterns
    if (options.persistDroppedOutput) {
      this.taskLogDir = path.resolve(options.taskLogDir ?? path.join(options.dataDir ?? path.join(this.workspaceRoot, '.dsh-omni'), 'task-logs'))
    }
  }

  private resolveCwd(cwd?: string, defaultCwd?: string, extraAllowedRoots?: string[]): string {
    const baseWorkspace = defaultCwd ? path.resolve(defaultCwd) : this.workspaceRoot
    const roots = extraAllowedRoots && extraAllowedRoots.length > 0
      ? [...new Set([...this.allowedRoots, ...extraAllowedRoots.map((r) => path.resolve(r))])]
      : this.allowedRoots
    const candidate = cwd ? (path.isAbsolute(cwd) ? cwd : path.resolve(baseWorkspace, cwd)) : baseWorkspace
    const real = assertWithinRoots(candidate, roots)
    let stat: fs.Stats
    try { stat = fs.statSync(real) } catch { throw new Error(`Working directory does not exist: ${candidate}`) }
    if (!stat.isDirectory()) throw new Error(`Working directory is not a directory: ${candidate}`)
    return real
  }

  private buildInvocation(command: string): { executable: string; args: string[]; detached: boolean } {
    if (process.platform === 'win32') {
      const prefix = "$ErrorActionPreference = 'Continue'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; "
      // Windows PowerShell maps a failed native command to exit code 1 unless
      // the native exit code is propagated explicitly.
      const suffix = '; exit $LASTEXITCODE'
      return { executable: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', prefix + command + suffix], detached: false }
    }
    return { executable: '/bin/sh', args: ['-lc', command], detached: true }
  }

  private buildEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...(this.options.env ?? {}),
      ...(extra ?? {}),
      CI: '1',
      GIT_TERMINAL_PROMPT: '0',
      NO_COLOR: '1',
      PAGER: 'cat',
    }
  }

  private emitCompletion(task: TaskRecord): void {
    const event: OmniEvent = {
      kind: 'task.complete',
      taskId: task.id,
      status: task.status,
      exitCode: task.exitCode,
      signal: task.signal,
      command: task.command,
      cwd: task.cwd,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
    }
    const runtime = this.options.runtime
    if (runtime?.bus) runtime.bus.emit(event)
    // A synchronous command's result is already returned in the current tool
    // result; only tasks that were handed back as running_in_background need a
    // follow-up turn. Forwarding always happens for observability.
    if (task.backgrounded && typeof runtime?.adapter?.wake === 'function') {
      try { runtime.adapter.wake(event) } catch { /* best-effort adapter */ }
    } else if (typeof runtime?.adapter?.forward === 'function') {
      try { runtime.adapter.forward(event) } catch { /* best-effort adapter */ }
    }
  }

  private finish(task: TaskRecord, code: number | null, signal: NodeJS.Signals | null, spawnError?: string): void {
    if (task.status !== 'running') return
    if (spawnError) {
      task.status = 'failed'
      task.spawnError = spawnError
      task.exitCode = null
    } else if (task.killRequested) {
      task.status = 'killed'
      task.exitCode = code
    } else {
      task.status = 'exited'
      task.exitCode = code
    }
    task.signal = signal
    task.endedAt = Date.now()
    void task.logWrites.finally(() => {
      task.resolveDone()
      this.emitCompletion(task)
    })
  }

  private startTask(command: string, options: RunOptions): TaskRecord {
    if (this.disposed) throw new Error('CommandManager has been disposed')
    if (typeof command !== 'string' || command.trim() === '') throw new Error('command must be a non-empty string')
    const cwd = this.resolveCwd(options.cwd, options.defaultCwd, options.extraAllowedRoots)
    const id = `task-${Date.now().toString(36)}-${(++this.counter).toString(36)}`
    const { executable, args, detached } = this.buildInvocation(command)
    const child = spawn(executable, args, {
      cwd,
      env: this.buildEnv(options.env),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached,
    })
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    const task: TaskRecord = {
      id,
      command,
      cwd,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      endedAt: null,
      child,
      output: new LineRingBuffer(this.options.maxRingBufferLines ?? 2000),
      done,
      resolveDone,
      killRequested: false,
      backgrounded: false,
      sessionId: options.sessionId,
      logWrites: Promise.resolve(),
    }
    this.tasks.set(id, task)

    const onData = (chunk: Buffer | string) => {
      const text = stripAnsi(chunk.toString())
      const dropped = task.output.push(text)
      if (dropped.length > 0 && this.taskLogDir) {
        const file = path.join(this.taskLogDir, `${id}.log`)
        task.logPath = file
        const payload = dropped.join('\n') + '\n'
        task.logWrites = task.logWrites
          .then(async () => { await fsp.mkdir(this.taskLogDir!, { recursive: true }); await fsp.appendFile(file, payload, 'utf8') })
          .catch(() => {})
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.stdin?.on('error', () => { /* EPIPE after child exit is non-fatal */ })
    child.once('error', (error) => this.finish(task, null, null, serializeError(error).message))
    child.once('close', (code, signal) => {
      if (task.status === 'running') this.finish(task, code, signal)
    })
    return task
  }

  private async spill(raw: string): Promise<SpillResult> {
    return await spillIfNeeded(raw, { tmpDir: this.spillDir, maxBytes: this.spillMaxBytes, maxLines: this.spillMaxLines })
  }

  private async resultFor(task: TaskRecord, running = false): Promise<ShellRunResult> {
    const raw = task.output.snapshot(!running || true)
    const spill = await this.spill(raw)
    return {
      status: task.status === 'running' ? (running ? 'running_in_background' : 'running_in_background') : task.status,
      taskId: task.id,
      command: task.command,
      cwd: task.cwd,
      exitCode: task.exitCode,
      signal: task.signal,
      output: spill.summary,
      truncated: spill.spilled,
      spilledPath: spill.fullOutputPath ?? null,
      bytes: spill.bytes,
      lines: spill.lines,
      startedAt: iso(task.startedAt),
      endedAt: iso(task.endedAt),
      durationMs: task.endedAt !== null ? task.endedAt - task.startedAt : null,
      ...(task.spawnError ? { error: task.spawnError } : {}),
    }
  }

  /** Run a command, waiting up to `waitMsBeforeAsync` before returning a background task ID. */
  async run(command: string, options: RunOptions = {}): Promise<ShellRunResult> {
    const risk = classifyCommandDetailed(command, this.extraSafePatterns)
    if (this.guardEnabled && risk.level === 'blocked') {
      return { status: 'BLOCKED', command, reason: `${risk.reason} (${risk.rule})`, risk }
    }
    if (this.guardEnabled && risk.level === 'approval') {
      return { status: 'NEED_APPROVAL', command, reason: `${risk.reason} (${risk.rule})`, risk }
    }
    const requested = options.waitMsBeforeAsync ?? this.defaultWaitMs
    const waitMs = Math.max(this.minWaitMs, Math.min(this.maxWaitMs, Math.floor(Number.isFinite(requested) ? requested : this.defaultWaitMs)))
    const task = this.startTask(command, options)
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      task.done,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs) }),
    ])
    if (timer) clearTimeout(timer)
    if (task.status === 'running') task.backgrounded = true
    return await this.resultFor(task, task.status === 'running')
  }

  /** Internal executor that bypasses command classification; used by trusted fan-out orchestration. */
  async runToCompletion(command: string, options: RunOptions = {}): Promise<ShellRunResult> {
    const task = this.startTask(command, options)
    let timer: NodeJS.Timeout | undefined
    let timedOut = false
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        task.killRequested = true
        if (task.child.pid) void killProcessTree(task.child.pid).catch(() => {})
      }, options.timeoutMs)
    }
    await task.done
    if (timer) clearTimeout(timer)
    const result = await this.resultFor(task)
    if (timedOut) result.error = `Command timed out after ${options.timeoutMs}ms`
    return result
  }

  async sendInput(taskId: string, input: string): Promise<Record<string, unknown>> {
    const task = this.tasks.get(taskId)
    if (!task) return { ok: false, error: 'TASK_NOT_FOUND', message: `Task not found: ${taskId}`, taskId }
    if (task.status !== 'running' || !task.child.stdin || task.child.stdin.destroyed) {
      return { ok: false, error: 'TASK_NOT_RUNNING', message: `Task is not accepting input: ${taskId}`, taskId, status: task.status }
    }
    const payload = input.endsWith('\n') ? input : input + '\n'
    await new Promise<void>((resolve, reject) => {
      task.child.stdin!.write(payload, 'utf8', (error) => error ? reject(error) : resolve())
    })
    return { ok: true, taskId, bytesWritten: Buffer.byteLength(payload, 'utf8'), input: payload }
  }

  async killTask(taskId: string): Promise<Record<string, unknown>> {
    const task = this.tasks.get(taskId)
    if (!task) return { ok: false, error: 'TASK_NOT_FOUND', message: `Task not found: ${taskId}`, taskId }
    if (task.status !== 'running') {
      return { ok: true, taskId, killed: false, status: task.status, exitCode: task.exitCode }
    }
    task.killRequested = true
    if (task.child.pid) await killProcessTree(task.child.pid)
    await Promise.race([task.done, delay(1500)])
    if (task.status === 'running') {
      // The close event can lag behind taskkill on Windows; the task is already terminating.
      return { ok: true, taskId, killed: true, status: 'running', stopRequested: true }
    }
    return { ok: true, taskId, killed: true, status: task.status, exitCode: task.exitCode }
  }

  async manage(args: { action: string; taskId?: string; input?: string }): Promise<Record<string, unknown>> {
    switch (args.action) {
      case 'list': {
        const tasks = [...this.tasks.values()].map((task) => ({
          taskId: task.id,
          status: task.status,
          command: task.command,
          cwd: task.cwd,
          pid: task.child.pid,
          exitCode: task.exitCode,
          startedAt: iso(task.startedAt),
          endedAt: iso(task.endedAt),
          outputLines: task.output.lineCount,
        }))
        return { ok: true, count: tasks.length, tasks }
      }
      case 'status': {
        if (!args.taskId) return { ok: false, error: 'MISSING_TASK_ID', message: 'taskId is required for status' }
        const task = this.tasks.get(args.taskId)
        if (!task) return { ok: false, error: 'TASK_NOT_FOUND', message: `Task not found: ${args.taskId}`, taskId: args.taskId }
        const result = await this.resultFor(task, task.status === 'running')
        const spilled = await this.spill(task.output.snapshot(true))
        return {
          ok: true,
          taskId: task.id,
          status: task.status,
          command: task.command,
          cwd: task.cwd,
          exitCode: task.exitCode,
          signal: task.signal,
          output: spilled.summary,
          truncated: spilled.spilled,
          spilledPath: spilled.fullOutputPath ?? null,
          bytes: spilled.bytes,
          lines: spilled.lines,
          orphanedLines: task.output.droppedLines,
          logPath: task.logPath ?? null,
          startedAt: result.startedAt,
          endedAt: result.endedAt,
          durationMs: result.durationMs,
          ...(task.spawnError ? { error: task.spawnError } : {}),
        }
      }
      case 'send_input': {
        if (!args.taskId) return { ok: false, error: 'MISSING_TASK_ID', message: 'taskId is required for send_input' }
        if (typeof args.input !== 'string') return { ok: false, error: 'MISSING_INPUT', message: 'input is required for send_input' }
        return await this.sendInput(args.taskId, args.input)
      }
      case 'kill': {
        if (!args.taskId) return { ok: false, error: 'MISSING_TASK_ID', message: 'taskId is required for kill' }
        return await this.killTask(args.taskId)
      }
      default:
        return { ok: false, error: 'INVALID_ACTION', message: `Unknown action: ${args.action}` }
    }
  }

  getTask(taskId: string): TaskRecord | undefined { return this.tasks.get(taskId) }

  sessionCwdOf(exec?: ToolExecutionLike): string | undefined {
    const adapter = this.options.runtime?.adapter
    return typeof adapter?.resolveSessionCwd === 'function' ? adapter.resolveSessionCwd(exec) : undefined
  }

  /** Kill outstanding child trees and release manager state. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const running = [...this.tasks.values()].filter((task) => task.status === 'running')
    for (const task of running) {
      task.killRequested = true
      if (task.child.pid) await killProcessTree(task.child.pid).catch(() => {})
    }
    if (running.length > 0) {
      await Promise.race([Promise.all(running.map((task) => task.done)), delay(2000)])
    }
    this.tasks.clear()
  }
}

export function createShellManager(runtime: RuntimeLike, overrides: { guardEnabled?: boolean } = {}): CommandManager {
  const config = runtime.config
  return new CommandManager({
    workspaceRoot: config.workspaceRoot,
    allowedRoots: config.allowedRoots,
    dataDir: config.dataDir,
    defaultWaitMs: config.shell.defaultWaitMs,
    maxWaitMs: config.shell.maxWaitMs,
    maxRingBufferLines: config.shell.maxRingBufferLines,
    spillMaxBytes: config.maxToolOutputBytes,
    spillMaxLines: config.maxToolOutputLines,
    env: config.shell.env,
    persistDroppedOutput: config.shell.persistDroppedOutput,
    extraSafePatterns: config.shell.extraSafePatterns,
    guardEnabled: overrides.guardEnabled ?? config.features.guardrails,
    runtime,
  })
}

function sessionIdOf(exec?: ToolExecutionLike): string | undefined {
  return exec?.agent?.session?.id ?? exec?.sessionId ?? (typeof exec?.agent?.id === 'string' ? exec.agent.id : undefined)
}

export function createShellTools(manager: CommandManager): ToolDefinitionLike[] {
  const runTool = makeTool({
    name: 'run_silent_command',
    description: 'Run a command without a visible console window via a managed child process. Returns exit status and output, or a taskId for background execution after waitMsBeforeAsync. Safe read/build/test commands run directly; approval-level commands return NEED_APPROVAL; destructive commands return BLOCKED. Long output spills to a log file.',
    parameters: objectSchema({
      command: { type: 'string', minLength: 1, description: 'Command line to execute in PowerShell (Windows) or /bin/sh (POSIX).' },
      cwd: { type: 'string', description: 'Working directory, relative to workspaceRoot or within allowedRoots.' },
      waitMsBeforeAsync: { type: 'integer', minimum: 500, maximum: 30000, description: 'How long to wait before returning a background task ID. Default 8000.' },
      env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment variables.' },
    }, ['command']),
    execute: async (args, exec) => {
      const sessionCwd = manager.sessionCwdOf(exec)
      return await manager.run(args.command, {
        cwd: args.cwd,
        ...(sessionCwd ? { defaultCwd: sessionCwd, extraAllowedRoots: [sessionCwd] } : {}),
        waitMsBeforeAsync: args.waitMsBeforeAsync,
        env: args.env,
        sessionId: sessionIdOf(exec),
      })
    },
  })
  const manageTool = makeTool({
    name: 'manage_task',
    description: 'Manage background shell tasks: list, status (recent output slice), send_input (writes stdin, appending a newline when absent), or kill (terminates the process tree).',
    parameters: objectSchema({
      action: { type: 'string', enum: ['list', 'status', 'send_input', 'kill'] },
      taskId: { type: 'string', minLength: 1 },
      input: { type: 'string', description: 'Text to write to stdin for send_input.' },
    }, ['action']),
    execute: async (args) => await manager.manage({ action: args.action, taskId: args.taskId, input: args.input }),
  })
  return [runTool, manageTool]
}

export function applyShell(ctx: ContextLike, runtime: RuntimeLike): CommandManager {
  const manager = runtime.shell ?? createShellManager(runtime)
  runtime.shell = manager
  attachTools(ctx, () => createShellTools(manager), runtime.toolDefinitions)
  return manager
}
