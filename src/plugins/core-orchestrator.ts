import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import type { ContextLike, ToolDefinitionLike } from '../shared/tool.js'
import { addCleanup, attachTools, makeTool, objectSchema, serializeError } from '../shared/tool.js'
import { assertWithinRoots, PathEscapeError } from '../shared/path-guard.js'
import { spillIfNeeded } from '../shared/output-spill.js'
import type { RuntimeLike } from '../shared/runtime-types.js'
import type { EventBus, OmniEvent } from '../shared/event-bus.js'
import { createShellManager, type CommandManager, type ShellRunResult } from './core-shell.js'

export class OrchestratorError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'OrchestratorError'
    this.code = code
  }
}

function randomId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
}

function clampInt(input: unknown, fallback: number, min: number, max: number): number {
  const n = typeof input === 'number' && Number.isFinite(input) ? Math.floor(input) : fallback
  return Math.max(min, Math.min(max, n))
}

// ---------------------------------------------------------------------------
// Inter-agent messages
// ---------------------------------------------------------------------------

export interface AgentMessage {
  id: string
  from: string
  recipient: string
  message: string
  createdAt: string
  read: boolean
}

export interface SendMessageInput {
  from?: string
  recipient: string
  message: string
}

export interface SendMessageReceipt {
  delivered: true
  queued: true
  id: string
  from: string
  recipient: string
  queueLength: number
  createdAt: string
}

export interface PullMessagesResult {
  recipient: string
  messages: AgentMessage[]
  remaining: number
}

function validateAgentName(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OrchestratorError('INVALID_AGENT', `${field} must be a non-empty string`)
  }
  if (value.length > 200) {
    throw new OrchestratorError('INVALID_AGENT', `${field} is too long (max 200 chars)`)
  }
  return value.trim()
}

/**
 * Per-recipient in-process mailbox. Messages are removed from the unread set
 * when pulled (pull_messages), so a later pull never replays them.
 */
export class AgentMessageBus {
  private readonly queues = new Map<string, AgentMessage[]>()
  private readonly eventBus?: EventBus
  private readonly now: () => Date

  constructor(bus?: EventBus, options: { now?: () => Date } = {}) {
    this.eventBus = bus
    this.now = options.now ?? (() => new Date())
  }

  send(input: SendMessageInput): SendMessageReceipt {
    const recipient = validateAgentName(input.recipient, 'recipient')
    const from = validateAgentName(input.from ?? 'agent', 'from')
    if (typeof input.message !== 'string' || input.message.trim().length === 0) {
      throw new OrchestratorError('INVALID_MESSAGE', 'message must be a non-empty string')
    }
    if (input.message.length > 100_000) {
      throw new OrchestratorError('INVALID_MESSAGE', 'message is too long (max 100000 chars)')
    }
    const createdAt = this.now().toISOString()
    const record: AgentMessage = {
      id: randomId('msg'),
      from,
      recipient,
      message: input.message,
      createdAt,
      read: false,
    }
    let queue = this.queues.get(recipient)
    if (!queue) { queue = []; this.queues.set(recipient, queue) }
    queue.push(record)
    if (this.eventBus) {
      const event: OmniEvent = {
        kind: 'agent.message',
        sessionId: recipient,
        senderId: from,
        recipient,
        messageId: record.id,
        message: record.message,
        createdAt,
      }
      this.eventBus.emit(event)
    }
    return {
      delivered: true,
      queued: true,
      id: record.id,
      from,
      recipient,
      queueLength: queue.length,
      createdAt,
    }
  }

  pull(recipientInput: string, limitInput?: number): PullMessagesResult {
    const recipient = validateAgentName(recipientInput, 'recipient')
    const limit = clampInt(limitInput, 50, 1, 500)
    const queue = this.queues.get(recipient) ?? []
    const unread = queue.filter((item) => !item.read)
    const messages = unread.slice(0, limit)
    for (const item of messages) item.read = true
    // Keep only unread records in memory; pulled messages are acknowledged.
    const remainingQueue = queue.filter((item) => !item.read)
    if (remainingQueue.length > 0) this.queues.set(recipient, remainingQueue)
    else this.queues.delete(recipient)
    return {
      recipient,
      messages: messages.map((item) => ({ ...item, read: true })),
      remaining: remainingQueue.length,
    }
  }

  /** Read-only queue length for status/diagnostics. */
  unreadCount(recipient: string): number {
    return (this.queues.get(recipient) ?? []).length
  }
}

// ---------------------------------------------------------------------------
// Git worktree lifecycle
// ---------------------------------------------------------------------------

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const BRANCH_PATTERN = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\s)(?!.*[~^:?*\[\\])[A-Za-z0-9._/-]+(?<![./])$/

export interface WorktreeManagerOptions {
  workspaceRoot: string
  allowedRoots?: string[]
  worktreesDir?: string
}

export interface WorktreeInfo {
  taskId: string
  branchName: string
  worktreePath: string
  baseRef?: string
}

export interface WorktreeCleanupResult {
  taskId: string
  removed: boolean
  branchName?: string
  branchDeleted: boolean
  worktreePath: string
}

interface GitResult {
  stdout: string
  stderr: string
}

function runGit(args: string[], cwd: string, timeoutMs = 60_000): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || stdout || error.message).trim()
          reject(new OrchestratorError('GIT_FAILED', `git ${args[0] ?? ''} failed: ${detail || error.message}`))
          return
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })
}

export class WorktreeManager {
  readonly workspaceRoot: string
  readonly allowedRoots: string[]
  readonly worktreesDir: string

  constructor(options: WorktreeManagerOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot)
    this.allowedRoots = (options.allowedRoots ?? [this.workspaceRoot]).map((root) => path.resolve(root))
    this.worktreesDir = path.resolve(options.worktreesDir ?? path.join(this.workspaceRoot, '.dsh-worktrees'))
  }

  private validateTaskId(taskId: unknown): string {
    if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId) || taskId.includes('..')) {
      throw new OrchestratorError('INVALID_TASK_ID', 'taskId must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$ and must not contain ".."')
    }
    return taskId
  }

  private validateBranch(branchName: string): string {
    if (branchName.length > 240 || !BRANCH_PATTERN.test(branchName) || branchName.endsWith('.lock') || branchName === '@') {
      throw new OrchestratorError('INVALID_BRANCH', `Invalid git branch name: ${branchName}`)
    }
    return branchName
  }

  private resolveWorktreePath(taskId: string): string {
    const target = path.resolve(this.worktreesDir, taskId)
    try {
      return assertWithinRoots(target, [this.worktreesDir])
    } catch (error) {
      if (error instanceof PathEscapeError) {
        throw new OrchestratorError('PATH_ESCAPE', error.message)
      }
      throw error
    }
  }

  async create(input: { taskId: string; baseRef?: string; branchName?: string }): Promise<WorktreeInfo> {
    const taskId = this.validateTaskId(input.taskId)
    const baseRef = input.baseRef ?? 'HEAD'
    if (typeof baseRef !== 'string' || baseRef.trim().length === 0 || baseRef.startsWith('-') || baseRef.length > 240) {
      throw new OrchestratorError('INVALID_BASE_REF', 'baseRef must be a non-empty git ref that does not start with "-"')
    }
    const branchName = this.validateBranch(input.branchName ?? `omni/${taskId}`)
    const worktreePath = this.resolveWorktreePath(taskId)

    if (!fs.existsSync(this.workspaceRoot)) {
      throw new OrchestratorError('WORKSPACE_NOT_FOUND', `Workspace does not exist: ${this.workspaceRoot}`)
    }
    await fsPromises.mkdir(this.worktreesDir, { recursive: true })
    // Re-check after mkdir and confirm the target stays inside the allowed root.
    try {
      assertWithinRoots(path.join(this.worktreesDir, taskId), this.allowedRoots)
    } catch (error) {
      throw new OrchestratorError('PATH_ESCAPE', error instanceof Error ? error.message : String(error))
    }

    if (fs.existsSync(worktreePath)) {
      throw new OrchestratorError('WORKTREE_EXISTS', `Worktree path already exists: ${worktreePath}`)
    }

    try {
      await runGit(['rev-parse', '--is-inside-work-tree'], this.workspaceRoot)
    } catch (error) {
      throw new OrchestratorError('NOT_A_GIT_REPO', `workspaceRoot is not a git repository: ${error instanceof Error ? error.message : String(error)}`)
    }

    try {
      await runGit(['check-ref-format', '--branch', branchName], this.workspaceRoot)
    } catch (error) {
      throw new OrchestratorError('INVALID_BRANCH', `Invalid git branch name ${branchName}: ${error instanceof Error ? error.message : String(error)}`)
    }

    try {
      await runGit(['worktree', 'add', '-b', branchName, worktreePath, baseRef], this.workspaceRoot)
    } catch (error) {
      throw error
    }
    return { taskId, branchName, worktreePath, baseRef }
  }

  async cleanup(input: { taskId: string; deleteBranch?: boolean }): Promise<WorktreeCleanupResult> {
    const taskId = this.validateTaskId(input.taskId)
    const worktreePath = this.resolveWorktreePath(taskId)
    if (!fs.existsSync(worktreePath)) {
      throw new OrchestratorError('WORKTREE_NOT_FOUND', `Worktree does not exist: ${worktreePath}`)
    }
    let branchName: string | undefined
    try {
      const current = await runGit(['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'], this.workspaceRoot)
      const name = current.stdout.trim()
      if (name && name !== 'HEAD') branchName = name
    } catch {
      branchName = undefined
    }

    await runGit(['worktree', 'remove', '--force', worktreePath], this.workspaceRoot)
    let branchDeleted = false
    if (input.deleteBranch === true && branchName) {
      await runGit(['branch', '-D', branchName], this.workspaceRoot)
      branchDeleted = true
    }
    return { taskId, removed: true, branchName, branchDeleted, worktreePath }
  }
}

// ---------------------------------------------------------------------------
// Parallel shell fan-out
// ---------------------------------------------------------------------------

export interface ParallelTaskInput {
  id?: string
  command: string
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
}

export interface ParallelTaskResult {
  id: string
  status: 'passed' | 'failed' | 'error'
  exitCode: number | null | undefined
  durationMs: number | null | undefined
  output?: string
  truncated?: boolean
  spilledPath?: string | null
  error?: string
}

export interface ParallelRunSummary {
  total: number
  passed: number
  failed: number
  errors: number
  results: ParallelTaskResult[]
}

export interface ParallelRunnerOptions {
  maxConcurrency?: number
  defaultTimeoutMs?: number
  failureSliceChars?: number
  defaultCwd?: string
  extraAllowedRoots?: string[]
}

function tailSlice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `... [${text.length - maxChars} earlier chars omitted]\n${text.slice(-maxChars)}`
}

export async function runParallelTasks(
  shell: Pick<CommandManager, 'runToCompletion'>,
  tasks: ParallelTaskInput[],
  options: ParallelRunnerOptions & { concurrency?: number } = {},
): Promise<ParallelRunSummary> {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new OrchestratorError('INVALID_TASKS', 'tasks must be a non-empty array')
  }
  if (tasks.length > 64) {
    throw new OrchestratorError('INVALID_TASKS', 'Too many tasks (max 64 per fan-out)')
  }
  const seen = new Set<string>()
  const normalized = tasks.map((task, index) => {
    if (!task || typeof task.command !== 'string' || task.command.trim().length === 0) {
      throw new OrchestratorError('INVALID_TASKS', `tasks[${index}].command must be a non-empty string`)
    }
    const id = typeof task.id === 'string' && task.id.trim().length > 0 ? task.id.trim() : `task-${index + 1}`
    if (seen.has(id)) throw new OrchestratorError('INVALID_TASKS', `Duplicate task id: ${id}`)
    seen.add(id)
    return { ...task, id }
  })
  const maxConcurrency = clampInt(options.concurrency ?? options.maxConcurrency, 4, 1, 16)
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000
  const failureSliceChars = options.failureSliceChars ?? 2000
  const results = new Array<ParallelTaskResult>(normalized.length)
  let nextIndex = 0

  async function worker(): Promise<void> {
    while (true) {
      const index = nextIndex++
      if (index >= normalized.length) return
      const task = normalized[index]!
      const started = Date.now()
      try {
        const timeoutMs = typeof task.timeoutMs === 'number' && task.timeoutMs > 0
          ? Math.max(1000, Math.min(1_800_000, Math.floor(task.timeoutMs)))
          : defaultTimeoutMs
        const result: ShellRunResult = await shell.runToCompletion(task.command, {
          cwd: task.cwd,
          ...(options.defaultCwd ? { defaultCwd: options.defaultCwd } : {}),
          ...(options.extraAllowedRoots ? { extraAllowedRoots: options.extraAllowedRoots } : {}),
          env: task.env,
          timeoutMs,
        })
        const durationMs = result.durationMs ?? (Date.now() - started)
        const exitCode = result.exitCode
        if (result.status === 'exited' && exitCode === 0) {
          results[index] = {
            id: task.id,
            status: 'passed',
            exitCode,
            durationMs,
          }
        } else {
          const fullOutput = typeof result.output === 'string' ? result.output : ''
          results[index] = {
            id: task.id,
            status: result.status === 'failed' || result.status === 'BLOCKED' || result.status === 'NEED_APPROVAL' ? 'error' : 'failed',
            exitCode,
            durationMs,
            output: tailSlice(fullOutput, failureSliceChars),
            ...(result.truncated ? { truncated: true } : {}),
            ...(result.spilledPath ? { spilledPath: result.spilledPath } : {}),
            ...(result.error ? { error: result.error } : {}),
          }
        }
      } catch (error) {
        results[index] = {
          id: task.id,
          status: 'error',
          exitCode: undefined,
          durationMs: Date.now() - started,
          error: serializeError(error).message,
        }
      }
    }
  }

  const workers = Array.from({ length: Math.min(maxConcurrency, normalized.length) }, () => worker())
  await Promise.all(workers)
  const summary = results.reduce(
    (acc, item) => {
      if (item.status === 'passed') acc.passed++
      else if (item.status === 'failed') acc.failed++
      else acc.errors++
      return acc
    },
    { total: results.length, passed: 0, failed: 0, errors: 0 },
  )
  return { ...summary, results }
}

// ---------------------------------------------------------------------------
// Facade + tools
// ---------------------------------------------------------------------------

export interface OrchestratorOptions {
  workspaceRoot: string
  allowedRoots?: string[]
  worktreesDir?: string
  dataDir?: string
  maxToolOutputBytes?: number
  maxToolOutputLines?: number
}

export class OrchestratorManager {
  readonly messages: AgentMessageBus
  readonly worktrees: WorktreeManager
  readonly shell: Pick<CommandManager, 'runToCompletion'>
  private readonly options: OrchestratorOptions
  private readonly ownsShell: boolean

  constructor(shell: Pick<CommandManager, 'runToCompletion'>, options: OrchestratorOptions & { bus?: EventBus; ownsShell?: boolean }) {
    this.shell = shell
    this.options = options
    this.ownsShell = options.ownsShell === true
    this.messages = new AgentMessageBus(options.bus)
    this.worktrees = new WorktreeManager({
      workspaceRoot: options.workspaceRoot,
      allowedRoots: options.allowedRoots,
      worktreesDir: options.worktreesDir,
    })
  }

  async dispose(): Promise<void> {
    if (this.ownsShell && typeof (this.shell as CommandManager).dispose === 'function') {
      await (this.shell as CommandManager).dispose()
    }
  }
}

export interface CreateOrchestratorToolsOptions {
  manager: OrchestratorManager
  runtime?: RuntimeLike
}

export function createOrchestratorTools(options: CreateOrchestratorToolsOptions): ToolDefinitionLike[] {
  const { manager } = options
  const runtime = options.runtime
  const spillMaxBytes = runtime?.config.maxToolOutputBytes
  const spillMaxLines = runtime?.config.maxToolOutputLines
  const spillTmpDir = runtime ? path.join(runtime.config.dataDir, 'spill') : undefined

  const sendTool = makeTool({
    name: 'agent_send_message',
    description: 'Send a message to another agent mailbox in this DSH session. Emits agent.message on the local event bus and returns a delivery receipt.',
    parameters: objectSchema({
      from: { type: 'string', description: 'Sender name. Defaults to "agent".' },
      recipient: { type: 'string', minLength: 1, description: 'Recipient agent name.' },
      message: { type: 'string', minLength: 1, description: 'Message body.' },
    }, ['recipient', 'message']),
    execute: async (args: { from?: string; recipient: string; message: string }, exec) => {
      const defaultFrom = typeof exec?.agent?.id === 'string' ? exec.agent.id : 'agent'
      return manager.messages.send({ from: args.from ?? defaultFrom, recipient: args.recipient, message: args.message })
    },
  })

  const pullTool = makeTool({
    name: 'pull_messages',
    description: 'Pull and acknowledge unread messages for a recipient agent. Pulled messages are returned once and removed from the unread queue.',
    parameters: objectSchema({
      recipient: { type: 'string', minLength: 1, description: 'Recipient agent name.' },
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum messages to return. Default 50.' },
    }, ['recipient']),
    execute: async (args: { recipient: string; limit?: number }) => manager.messages.pull(args.recipient, args.limit),
  })

  const worktreeCreateTool = makeTool({
    name: 'worktree_create',
    description: 'Create an isolated git worktree under .dsh-worktrees/<taskId> on a new branch (default omni/<taskId>) from baseRef (default HEAD).',
    parameters: objectSchema({
      taskId: { type: 'string', minLength: 1, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$', description: 'Unique task identifier used as the worktree directory name.' },
      baseRef: { type: 'string', description: 'Git ref to branch from. Default HEAD.' },
      branchName: { type: 'string', description: 'New branch name. Default omni/<taskId>.' },
    }, ['taskId']),
    execute: async (args: { taskId: string; baseRef?: string; branchName?: string }) => manager.worktrees.create(args),
  })

  const worktreeCleanupTool = makeTool({
    name: 'worktree_cleanup',
    description: 'Remove a previously created git worktree and optionally delete its branch.',
    parameters: objectSchema({
      taskId: { type: 'string', minLength: 1, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$', description: 'Task identifier passed to worktree_create.' },
      deleteBranch: { type: 'boolean', description: 'Also delete the worktree branch. Default false.' },
    }, ['taskId']),
    execute: async (args: { taskId: string; deleteBranch?: boolean }) => manager.worktrees.cleanup(args),
  })

  const parallelTool = makeTool({
    name: 'run_parallel_tasks',
    description: 'Run developer tasks in parallel via the shared silent command executor. Returns compact Pass/Fail results with a bounded failure output slice. Default concurrency 4 (max 16).',
    parameters: objectSchema({
      concurrency: { type: 'integer', minimum: 1, maximum: 16, description: 'Maximum simultaneously running commands. Default 4.' },
      tasks: {
        type: 'array',
        minItems: 1,
        maxItems: 64,
        items: objectSchema({
          id: { type: 'string', description: 'Optional unique task id; defaults to task-<index>.' },
          command: { type: 'string', minLength: 1, description: 'Command to execute.' },
          cwd: { type: 'string', description: 'Optional working directory relative to workspaceRoot or inside allowedRoots.' },
          env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment variables.' },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 1800000, description: 'Per-task timeout in milliseconds. Default 120000.' },
        }, ['command']),
      },
    }, ['tasks']),
    execute: async (args: { concurrency?: number; tasks: ParallelTaskInput[] }, exec) => {
      const sessionCwd = typeof runtime?.adapter?.resolveSessionCwd === 'function'
        ? runtime.adapter.resolveSessionCwd(exec)
        : undefined
      const result = await runParallelTasks(manager.shell, args.tasks, {
        concurrency: args.concurrency,
        defaultTimeoutMs: 120_000,
        ...(sessionCwd ? { defaultCwd: sessionCwd, extraAllowedRoots: [sessionCwd] } : {}),
      })
      const serialized = JSON.stringify(result)
      const spill = await spillIfNeeded(serialized, {
        maxBytes: spillMaxBytes,
        maxLines: spillMaxLines,
        tmpDir: spillTmpDir,
      })
      if (!spill.spilled) return result
      return {
        summary: {
          total: result.total,
          passed: result.passed,
          failed: result.failed,
          errors: result.errors,
        },
        truncated: true,
        output: spill.summary,
        spilledPath: spill.fullOutputPath,
      }
    },
  })

  return [
    sendTool,
    pullTool,
    worktreeCreateTool,
    worktreeCleanupTool,
    parallelTool,
  ]
}

export function applyOrchestrator(ctx: ContextLike, runtime: RuntimeLike): OrchestratorManager {
  let shell = runtime.shell as CommandManager | undefined
  let ownsShell = false
  if (!shell) {
    shell = createShellManager(runtime, { guardEnabled: false })
    runtime.shell = shell
    ownsShell = true
  }
  const manager = new OrchestratorManager(shell, {
    workspaceRoot: runtime.config.workspaceRoot,
    allowedRoots: runtime.config.allowedRoots,
    worktreesDir: path.join(runtime.config.workspaceRoot, '.dsh-worktrees'),
    dataDir: runtime.config.dataDir,
    maxToolOutputBytes: runtime.config.maxToolOutputBytes,
    maxToolOutputLines: runtime.config.maxToolOutputLines,
    bus: runtime.bus,
    ownsShell,
  })
  runtime.orchestratorManager = manager
  attachTools(ctx, () => createOrchestratorTools({ manager, runtime }), runtime.toolDefinitions)
  addCleanup(ctx, () => manager.dispose(), 'omni-orchestrator')
  return manager
}
