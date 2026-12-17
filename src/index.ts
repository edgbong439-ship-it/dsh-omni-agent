/**
 * dsh-omni-agent — unified meta-plugin for DeepSeek Harness (DSH).
 *
 * Exports `name`, `inject`, `apply` as named exports and intentionally omits a
 * default export: the DSH Loader's `unwrapExports` folds modules that have a
 * default export, which would drop `inject` metadata.
 */
import path from 'node:path'
import { EventBus, type OmniEvent } from './shared/event-bus.js'
import { DshAdapter } from './shared/dsh-adapter.js'
import type { ContextLike, ToolDefinitionLike } from './shared/tool.js'
import { addCleanup, attachTools } from './shared/tool.js'
import type {
  BrowserConfigResolved,
  EgoBrowserConfigResolved,
  OmniFeatureFlags,
  ResolvedOmniConfig,
  RuntimeLike,
  ShellConfigResolved,
  SkillsConfigResolved,
} from './shared/runtime-types.js'
import { applyGuardrails } from './plugins/guardrails.js'
import { applyShell, createShellManager, type CommandManager } from './plugins/core-shell.js'
import { applyFsPro } from './plugins/core-fs-pro.js'
import { applyBrowser, type BrowserManager } from './plugins/core-browser.js'
import { applyEgoBrowser, findEgoExecutable, type EgoBrowserManager } from './plugins/core-ego-browser.js'
import { applyScheduler, type ScheduleManager } from './plugins/core-scheduler.js'
import { applySkills, type MemoryStore, type SkillsManager } from './plugins/core-skills.js'
import { applyOrchestrator, type OrchestratorManager } from './plugins/core-orchestrator.js'

export const name = 'omni-agent'
/** `tools` is always present in DSH; requiring it keeps registration ordered. */
export const inject = ['tools']

export interface ShellFeatureConfig {
  defaultWaitMs?: number
  minWaitMs?: number
  maxWaitMs?: number
  maxRingBufferLines?: number
  env?: Record<string, string>
  persistDroppedOutput?: boolean
  extraSafePatterns?: string[]
}

export interface BrowserFeatureConfig {
  headless?: boolean
  idleTimeoutMs?: number
  maxPages?: number
  executablePath?: string
  userDataDir?: string
}

export interface EgoBrowserFeatureConfig {
  executable?: string
  defaultTimeoutMs?: number
  maxTimeoutMs?: number
  scriptsDir?: string
}

export interface SkillsFeatureConfig {
  dirs?: string[]
}

/** Plugin configuration accepted from the Cordis profile patch row. */
export interface Config {
  workspaceRoot?: string
  dataDir?: string
  allowedRoots?: string[]
  maxToolOutputBytes?: number
  maxToolOutputLines?: number
  features?: Partial<OmniFeatureFlags>
  shell?: ShellFeatureConfig
  browser?: BrowserFeatureConfig
  egoBrowser?: EgoBrowserFeatureConfig
  skills?: SkillsFeatureConfig
}

export type OmniAgentConfig = Config

export class OmniConfigError extends TypeError {
  constructor(message: string) {
    super(message)
    this.name = 'OmniConfigError'
  }
}

const DEFAULT_FEATURES: OmniFeatureFlags = {
  shell: true,
  fsPro: true,
  browser: false,
  egoBrowser: true,
  scheduler: true,
  skills: true,
  guardrails: true,
  orchestrator: true,
}

function positiveInt(value: unknown, fallback: number, min = 1): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.max(min, n)
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function sanitizeEnv(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === 'string' && key.length > 0) out[key] = value
  }
  return out
}

function resolveShellConfig(input: ShellFeatureConfig | undefined): ShellConfigResolved {
  const minWaitMs = positiveInt(input?.minWaitMs, 500)
  const maxWaitMs = Math.max(minWaitMs, positiveInt(input?.maxWaitMs, 30_000))
  const requestedDefault = positiveInt(input?.defaultWaitMs, 8_000)
  const defaultWaitMs = Math.max(minWaitMs, Math.min(maxWaitMs, requestedDefault))
  const extraSafePatterns = Array.isArray(input?.extraSafePatterns)
    ? input.extraSafePatterns.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    : []
  return {
    defaultWaitMs,
    minWaitMs,
    maxWaitMs,
    maxRingBufferLines: positiveInt(input?.maxRingBufferLines, 2_000),
    env: sanitizeEnv(input?.env),
    persistDroppedOutput: boolOr(input?.persistDroppedOutput, false),
    extraSafePatterns,
  }
}

function resolveBrowserConfig(input: BrowserFeatureConfig | undefined): BrowserConfigResolved {
  const resolved: BrowserConfigResolved = {
    headless: boolOr(input?.headless, true),
    idleTimeoutMs: positiveInt(input?.idleTimeoutMs, 600_000, 50),
    maxPages: positiveInt(input?.maxPages, 5),
  }
  if (typeof input?.executablePath === 'string' && input.executablePath.trim() !== '') {
    resolved.executablePath = input.executablePath
  }
  if (typeof input?.userDataDir === 'string' && input.userDataDir.trim() !== '') {
    resolved.userDataDir = input.userDataDir
  }
  return resolved
}

function resolveEgoBrowserConfig(
  input: EgoBrowserFeatureConfig | undefined,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): EgoBrowserConfigResolved {
  const maxTimeoutMs = positiveInt(input?.maxTimeoutMs, 300_000, 1_000)
  const defaultTimeoutMs = Math.min(maxTimeoutMs, positiveInt(input?.defaultTimeoutMs, 60_000, 1_000))
  const envExec = env.OMNI_EGO_EXECUTABLE?.trim()
  const executable = typeof input?.executable === 'string' && input.executable.trim() !== ''
    ? input.executable.trim()
    : (envExec || 'ego-browser')
  const resolved: EgoBrowserConfigResolved = {
    executable,
    defaultTimeoutMs,
    maxTimeoutMs,
  }
  if (typeof input?.scriptsDir === 'string' && input.scriptsDir.trim() !== '') {
    resolved.scriptsDir = path.isAbsolute(input.scriptsDir)
      ? path.resolve(input.scriptsDir)
      : path.resolve(workspaceRoot, input.scriptsDir)
  }
  return resolved
}

function resolveSkillsConfig(input: SkillsFeatureConfig | undefined): SkillsConfigResolved {
  if (!input || !Array.isArray(input.dirs)) return {}
  const dirs = input.dirs.filter((dir): dir is string => typeof dir === 'string' && dir.trim() !== '')
  return dirs.length > 0 ? { dirs } : {}
}

/** Normalize user configuration, filling documented defaults and auto-detecting browser backend. */
export function resolveConfig(
  input: Config = {},
  options: { cwd?: string; egoAvailable?: boolean; env?: NodeJS.ProcessEnv } = {},
): ResolvedOmniConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new OmniConfigError('omni-agent config must be an object')
  }
  const env = options.env ?? process.env
  const baseCwd = path.resolve(options.cwd ?? process.cwd())
  const workspaceRootInput = typeof input.workspaceRoot === 'string' && input.workspaceRoot.trim() !== ''
    ? input.workspaceRoot
    : baseCwd
  const workspaceRoot = path.resolve(baseCwd, workspaceRootInput)
  const dataDirInput = typeof input.dataDir === 'string' && input.dataDir.trim() !== ''
    ? input.dataDir
    : '.dsh-omni'
  const dataDir = path.resolve(workspaceRoot, dataDirInput)
  const configuredRoots = Array.isArray(input.allowedRoots) && input.allowedRoots.length > 0
    ? input.allowedRoots
      .filter((root): root is string => typeof root === 'string' && root.trim() !== '')
      .map((root) => path.resolve(workspaceRoot, root))
    : [workspaceRoot]
  const envAllowedRoots = (env.OMNI_ALLOWED_ROOTS ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((root) => path.resolve(workspaceRoot, root))
  const allowedRoots = [...new Set([...(configuredRoots.length > 0 ? configuredRoots : [workspaceRoot]), ...envAllowedRoots])]

  const featuresInput = input.features && typeof input.features === 'object' ? input.features : {}
  const egoAvailable = options.egoAvailable ?? Boolean(findEgoExecutable(input.egoBrowser?.executable, env))
  const hasExplicitBrowser = featuresInput.browser !== undefined || featuresInput.egoBrowser !== undefined
  const autoBrowser = hasExplicitBrowser ? boolOr(featuresInput.browser, false) : !egoAvailable
  const autoEgoBrowser = hasExplicitBrowser ? boolOr(featuresInput.egoBrowser, false) : egoAvailable

  const features: OmniFeatureFlags = {
    shell: boolOr(featuresInput.shell, DEFAULT_FEATURES.shell),
    fsPro: boolOr(featuresInput.fsPro, DEFAULT_FEATURES.fsPro),
    browser: autoBrowser,
    egoBrowser: autoEgoBrowser,
    scheduler: boolOr(featuresInput.scheduler, DEFAULT_FEATURES.scheduler),
    skills: boolOr(featuresInput.skills, DEFAULT_FEATURES.skills),
    guardrails: boolOr(featuresInput.guardrails, DEFAULT_FEATURES.guardrails),
    orchestrator: boolOr(featuresInput.orchestrator, DEFAULT_FEATURES.orchestrator),
  }
  return {
    workspaceRoot,
    dataDir,
    allowedRoots,
    maxToolOutputBytes: positiveInt(input.maxToolOutputBytes, 8_192),
    maxToolOutputLines: positiveInt(input.maxToolOutputLines, 200),
    features,
    shell: resolveShellConfig(input.shell),
    browser: resolveBrowserConfig(input.browser),
    egoBrowser: resolveEgoBrowserConfig(input.egoBrowser, workspaceRoot, env),
    skills: resolveSkillsConfig(input.skills),
  }
}

export interface OmniRuntimeOptions {
  cwd?: string
  sessionId?: string
  onNotify?: (sessionId: string | undefined, event: OmniEvent) => void
  /** Overrides the previous-session id used by restored schedules. */
  notifySessionId?: string
}

/**
 * Shared runtime for every feature module. Owns the event bus, host adapter,
 * feature managers and all resources that need disposal.
 */
export class OmniRuntime implements RuntimeLike {
  readonly config: ResolvedOmniConfig
  readonly bus: EventBus
  readonly adapter: DshAdapter
  readonly ctx: ContextLike
  readonly options: OmniRuntimeOptions
  readonly toolDefinitions: ToolDefinitionLike[] = []
  readonly disposers: Array<() => void | Promise<void>> = []
  readonly guardDisposers: Array<() => void> = []

  shell?: CommandManager
  browserManager?: BrowserManager
  egoBrowserManager?: EgoBrowserManager
  schedulerManager?: ScheduleManager
  skillsManager?: SkillsManager
  memoryStore?: MemoryStore
  orchestratorManager?: OrchestratorManager

  sessionId?: string
  private readonly providedKeys = new Set<string>()
  private initPromise?: Promise<OmniRuntime>
  private disposed = false
  private disposePromise?: Promise<void>

  constructor(ctx: ContextLike, config: Config = {}, options: OmniRuntimeOptions = {}) {
    this.ctx = ctx
    this.options = options
    this.config = resolveConfig(config, { ...(options.cwd ? { cwd: options.cwd } : {}) })
    this.bus = new EventBus()
    this.adapter = new DshAdapter(ctx, this.bus, {
      ...(options.onNotify ? { onNotify: options.onNotify } : {}),
    })
    if (options.sessionId) this.sessionId = options.sessionId
  }

  /** Initialize enabled features once. Tool registration happens through `ctx.tools`. */
  initialize(): Promise<OmniRuntime> {
    if (!this.initPromise) {
      this.initPromise = this.doInitialize().catch(async (error) => {
        await this.dispose()
        throw error
      })
    }
    return this.initPromise
  }

  get ready(): Promise<void> {
    return this.initialize().then(() => undefined)
  }

  private async doInitialize(): Promise<OmniRuntime> {
    const features = this.config.features
    // Wake the recipient Session (native DSH agent.followup when available; otherwise Cordis/local fallback).
    this.bus.on('agent.message', (event) => { this.adapter.wake(event) })

    if (features.guardrails) {
      applyGuardrails(this.ctx, { enabled: true, blockDangerousCommands: true }, this)
    }

    if (features.shell) {
      this.shell = applyShell(this.ctx, this)
    }

    if (features.fsPro) {
      applyFsPro(this.ctx, this)
    }

    if (features.browser) {
      const browser = this.config.browser
      this.browserManager = applyBrowser(this.ctx, {
        config: {
          dataDir: this.config.dataDir,
          workspaceRoot: this.config.workspaceRoot,
          toolOutput: {
            tmpDir: path.join(this.config.dataDir, 'spill'),
            maxBytes: this.config.maxToolOutputBytes,
            maxLines: this.config.maxToolOutputLines,
          },
          browser: {
            headless: browser.headless,
            idleTimeoutMs: browser.idleTimeoutMs,
            maxPages: browser.maxPages,
            ...(browser.executablePath ? { executablePath: browser.executablePath } : {}),
            ...(browser.userDataDir ? { userDataDir: browser.userDataDir } : {}),
            ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}),
          },
        },
        registerTools: (tools) => {
          this.toolDefinitions.push(...tools)
          attachTools(this.ctx, () => tools)
        },
        addDisposer: (fn) => { this.disposers.push(fn) },
      })
    }

    if (features.egoBrowser) {
      this.egoBrowserManager = applyEgoBrowser(this.ctx, this)
    }

    if (features.scheduler) {
      this.schedulerManager = await applyScheduler(this.ctx, this)
    }

    if (features.skills) {
      const { skillsManager, memoryStore } = await applySkills(this.ctx, this)
      this.skillsManager = skillsManager
      this.memoryStore = memoryStore
    }

    if (features.orchestrator) {
      this.orchestratorManager = applyOrchestrator(this.ctx, this)
    }

    return this
  }

  /** Dispose all managers, timers, listeners and guard hook registrations. Idempotent. */
  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.disposePromise = (async () => {
      for (const disposeGuard of this.guardDisposers.splice(0).reverse()) {
        try { disposeGuard() } catch { /* best-effort cleanup */ }
      }
      for (const dispose of this.disposers.splice(0).reverse()) {
        try { await dispose() } catch { /* best-effort cleanup */ }
      }
      if (this.orchestratorManager) {
        try { await this.orchestratorManager.dispose() } catch { /* best-effort cleanup */ }
      }
      if (this.shell) {
        try { await this.shell.dispose() } catch { /* best-effort cleanup */ }
      }
      if (this.browserManager) {
        try { await this.browserManager.dispose() } catch { /* best-effort cleanup */ }
      }
      if (this.egoBrowserManager) {
        try { await this.egoBrowserManager.dispose() } catch { /* best-effort cleanup */ }
      }
      if (this.schedulerManager) {
        try { await this.schedulerManager.dispose() } catch { /* best-effort cleanup */ }
      }
      this.bus.clear()
    })()
    return this.disposePromise
  }

  get isDisposed(): boolean { return this.disposed }
}

/** Build and initialize a runtime without mounting it as a Cordis plugin. */
export async function createOmniRuntime(
  ctx: ContextLike,
  config: Config = {},
  options: OmniRuntimeOptions = {},
): Promise<OmniRuntime> {
  const runtime = new OmniRuntime(ctx, config, options)
  await runtime.initialize()
  return runtime
}

/**
 * Cordis/DSH plugin entry point. Registers all enabled tools and installs
 * disposal for the shared runtime. Exposes the runtime as `ctx.omniAgent`.
 *
 * The returned promise resolves to a disposer function because Cordis treats
 * the resolved value of an async plugin as its effect cleanup. Other code
 * should use `createOmniRuntime()` to obtain the runtime instance directly.
 */
export async function apply(ctx: ContextLike, config: Config = {}): Promise<() => Promise<void>> {
  const runtime = await createOmniRuntime(ctx, config)
  try {
    ctx.provide?.('omniAgent', runtime)
  } catch { /* provide is optional outside Cordis */ }
  return () => runtime.dispose()
}

export * from './shared/event-bus.js'
export * from './shared/dsh-adapter.js'
export * from './shared/output-spill.js'
export * from './shared/runtime-types.js'
export { assertWithinRoots, assertSafeForWrite, PathEscapeError } from './shared/path-guard.js'
export {
  classifyCommand,
  classifyCommandDetailed,
  applyGuardrails,
  installGlobalGuard,
  type CommandRisk,
  type CommandRiskLevel,
  type GuardrailsOptions,
} from './plugins/guardrails.js'
export {
  CommandManager,
  LineRingBuffer,
  createShellManager,
  createShellTools,
  applyShell,
  stripAnsi,
  type ShellRunResult,
  type ShellManagerOptions,
  type RunOptions,
} from './plugins/core-shell.js'
export {
  applyEdits,
  outlineContent,
  outlinePaths,
  readMediaInfo,
  createFsProTools,
  applyFsPro,
  EditError,
  type FileEdit,
  type ApplyEditsResult,
  type OutlineSymbol,
  type FileOutline,
  type MediaInfo,
} from './plugins/core-fs-pro.js'
export {
  BrowserManager,
  PlaywrightBrowserDriver,
  createBrowserTools,
  applyBrowser,
  detectHumanIntervention,
  findBrowserExecutable,
  BrowserError,
  type BrowserDriver,
  type BrowserManagerOptions,
  type BrowserPageLike,
  type BrowserSessionLike,
  type BrowserOpenResult,
  type BrowserActResult,
  type BrowserSnapshot,
} from './plugins/core-browser.js'
export {
  EgoBrowserManager,
  EgoBrowserError,
  createEgoBrowserManager,
  createEgoBrowserTools,
  applyEgoBrowser,
  findEgoExecutable,
  type EgoBrowserManagerOptions,
  type EgoSkillResult,
  type EgoRunInput,
  type EgoRunResult,
} from './plugins/core-ego-browser.js'
export {
  ScheduleManager,
  SchedulerError,
  createSchedulerTools,
  applyScheduler,
  type ScheduleInput,
  type ScheduleRecord,
  type ScheduleManagerOptions,
} from './plugins/core-scheduler.js'
export {
  SkillsManager,
  MemoryStore,
  SkillsError,
  createSkillsTools,
  applySkills,
  type SkillSummary,
  type SkillDetail,
  type WebSearchResponse,
  type MemoryEventInput,
  type MemoryEvent,
} from './plugins/core-skills.js'
export {
  AgentMessageBus,
  WorktreeManager,
  OrchestratorManager,
  OrchestratorError,
  runParallelTasks,
  createOrchestratorTools,
  applyOrchestrator,
  type AgentMessage,
  type ParallelTaskInput,
  type ParallelTaskResult,
  type ParallelRunSummary,
  type OrchestratorOptions,
} from './plugins/core-orchestrator.js'
