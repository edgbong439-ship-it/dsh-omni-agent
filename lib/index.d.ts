import { EventBus, type OmniEvent } from './shared/event-bus.js';
import { DshAdapter } from './shared/dsh-adapter.js';
import type { ContextLike, ToolDefinitionLike } from './shared/tool.js';
import type { OmniFeatureFlags, ResolvedOmniConfig, RuntimeLike } from './shared/runtime-types.js';
import { type CommandManager } from './plugins/core-shell.js';
import { type BrowserManager } from './plugins/core-browser.js';
import { type EgoBrowserManager } from './plugins/core-ego-browser.js';
import { type ScheduleManager } from './plugins/core-scheduler.js';
import { type MemoryStore, type SkillsManager } from './plugins/core-skills.js';
import { type OrchestratorManager } from './plugins/core-orchestrator.js';
export declare const name = "omni-agent";
/** `tools` is always present in DSH; requiring it keeps registration ordered. */
export declare const inject: string[];
export interface ShellFeatureConfig {
    defaultWaitMs?: number;
    minWaitMs?: number;
    maxWaitMs?: number;
    maxRingBufferLines?: number;
    env?: Record<string, string>;
    persistDroppedOutput?: boolean;
    extraSafePatterns?: string[];
}
export interface BrowserFeatureConfig {
    headless?: boolean;
    idleTimeoutMs?: number;
    maxPages?: number;
    executablePath?: string;
    userDataDir?: string;
}
export interface EgoBrowserFeatureConfig {
    executable?: string;
    defaultTimeoutMs?: number;
    maxTimeoutMs?: number;
    scriptsDir?: string;
}
export interface SkillsFeatureConfig {
    dirs?: string[];
}
/** Plugin configuration accepted from the Cordis profile patch row. */
export interface Config {
    workspaceRoot?: string;
    dataDir?: string;
    allowedRoots?: string[];
    maxToolOutputBytes?: number;
    maxToolOutputLines?: number;
    features?: Partial<OmniFeatureFlags>;
    shell?: ShellFeatureConfig;
    browser?: BrowserFeatureConfig;
    egoBrowser?: EgoBrowserFeatureConfig;
    skills?: SkillsFeatureConfig;
}
export type OmniAgentConfig = Config;
export declare class OmniConfigError extends TypeError {
    constructor(message: string);
}
/** Normalize user configuration, filling documented defaults and auto-detecting browser backend. */
export declare function resolveConfig(input?: Config, options?: {
    cwd?: string;
    egoAvailable?: boolean;
    env?: NodeJS.ProcessEnv;
}): ResolvedOmniConfig;
export interface OmniRuntimeOptions {
    cwd?: string;
    sessionId?: string;
    onNotify?: (sessionId: string | undefined, event: OmniEvent) => void;
    /** Overrides the previous-session id used by restored schedules. */
    notifySessionId?: string;
}
/**
 * Shared runtime for every feature module. Owns the event bus, host adapter,
 * feature managers and all resources that need disposal.
 */
export declare class OmniRuntime implements RuntimeLike {
    readonly config: ResolvedOmniConfig;
    readonly bus: EventBus;
    readonly adapter: DshAdapter;
    readonly ctx: ContextLike;
    readonly options: OmniRuntimeOptions;
    readonly toolDefinitions: ToolDefinitionLike[];
    readonly disposers: Array<() => void | Promise<void>>;
    readonly guardDisposers: Array<() => void>;
    shell?: CommandManager;
    browserManager?: BrowserManager;
    egoBrowserManager?: EgoBrowserManager;
    schedulerManager?: ScheduleManager;
    skillsManager?: SkillsManager;
    memoryStore?: MemoryStore;
    orchestratorManager?: OrchestratorManager;
    sessionId?: string;
    private readonly providedKeys;
    private initPromise?;
    private disposed;
    private disposePromise?;
    constructor(ctx: ContextLike, config?: Config, options?: OmniRuntimeOptions);
    /** Initialize enabled features once. Tool registration happens through `ctx.tools`. */
    initialize(): Promise<OmniRuntime>;
    get ready(): Promise<void>;
    private doInitialize;
    /** Dispose all managers, timers, listeners and guard hook registrations. Idempotent. */
    dispose(): Promise<void>;
    get isDisposed(): boolean;
}
/** Build and initialize a runtime without mounting it as a Cordis plugin. */
export declare function createOmniRuntime(ctx: ContextLike, config?: Config, options?: OmniRuntimeOptions): Promise<OmniRuntime>;
/**
 * Cordis/DSH plugin entry point. Registers all enabled tools and installs
 * disposal for the shared runtime. Exposes the runtime as `ctx.omniAgent`.
 *
 * The returned promise resolves to a disposer function because Cordis treats
 * the resolved value of an async plugin as its effect cleanup. Other code
 * should use `createOmniRuntime()` to obtain the runtime instance directly.
 */
export declare function apply(ctx: ContextLike, config?: Config): Promise<() => Promise<void>>;
export * from './shared/event-bus.js';
export * from './shared/dsh-adapter.js';
export * from './shared/output-spill.js';
export * from './shared/runtime-types.js';
export { assertWithinRoots, assertSafeForWrite, PathEscapeError } from './shared/path-guard.js';
export { classifyCommand, classifyCommandDetailed, applyGuardrails, installGlobalGuard, type CommandRisk, type CommandRiskLevel, type GuardrailsOptions, } from './plugins/guardrails.js';
export { CommandManager, LineRingBuffer, createShellManager, createShellTools, applyShell, stripAnsi, type ShellRunResult, type ShellManagerOptions, type RunOptions, } from './plugins/core-shell.js';
export { applyEdits, outlineContent, outlinePaths, readMediaInfo, createFsProTools, applyFsPro, EditError, type FileEdit, type ApplyEditsResult, type OutlineSymbol, type FileOutline, type MediaInfo, } from './plugins/core-fs-pro.js';
export { BrowserManager, PlaywrightBrowserDriver, createBrowserTools, applyBrowser, detectHumanIntervention, findBrowserExecutable, BrowserError, type BrowserDriver, type BrowserManagerOptions, type BrowserPageLike, type BrowserSessionLike, type BrowserOpenResult, type BrowserActResult, type BrowserSnapshot, } from './plugins/core-browser.js';
export { EgoBrowserManager, EgoBrowserError, createEgoBrowserManager, createEgoBrowserTools, applyEgoBrowser, findEgoExecutable, type EgoBrowserManagerOptions, type EgoSkillResult, type EgoRunInput, type EgoRunResult, } from './plugins/core-ego-browser.js';
export { ScheduleManager, SchedulerError, createSchedulerTools, applyScheduler, type ScheduleInput, type ScheduleRecord, type ScheduleManagerOptions, } from './plugins/core-scheduler.js';
export { SkillsManager, MemoryStore, SkillsError, createSkillsTools, applySkills, type SkillSummary, type SkillDetail, type WebSearchResponse, type MemoryEventInput, type MemoryEvent, } from './plugins/core-skills.js';
export { AgentMessageBus, WorktreeManager, OrchestratorManager, OrchestratorError, runParallelTasks, createOrchestratorTools, applyOrchestrator, type AgentMessage, type ParallelTaskInput, type ParallelTaskResult, type ParallelRunSummary, type OrchestratorOptions, } from './plugins/core-orchestrator.js';
//# sourceMappingURL=index.d.ts.map