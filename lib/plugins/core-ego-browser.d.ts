import type { RuntimeLike } from '../shared/runtime-types.js';
import { type ContextLike, type ToolDefinitionLike } from '../shared/tool.js';
export declare class EgoBrowserError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export interface EgoBrowserManagerOptions {
    dataDir: string;
    executable?: string;
    argsPrefix?: string[];
    defaultTimeoutMs?: number;
    maxTimeoutMs?: number;
    scriptsDir?: string;
    spillMaxBytes?: number;
    spillMaxLines?: number;
    env?: Record<string, string>;
}
export interface EgoSkillResult {
    ok: boolean;
    exitCode: number | null;
    timedOut: boolean;
    guide: string;
    stderr: string;
    durationMs: number;
    truncated: boolean;
    spilledPath: string | null;
    error?: string;
    message?: string;
}
export interface EgoRunInput {
    script: string;
    goalName?: string;
    timeoutMs?: number;
}
export interface EgoRunResult {
    ok: boolean;
    exitCode: number | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
    scriptPath: string;
    durationMs: number;
    truncated: boolean;
    spilledPath: string | null;
    error?: string;
    message?: string;
}
/**
 * Pure filesystem probe for an installed `ego-browser` CLI executable.
 * Checks configured/OMNI_EGO_EXECUTABLE, PATH, and standard user install paths
 * without spawning a subprocess.
 */
export declare function findEgoExecutable(configured?: string, env?: NodeJS.ProcessEnv): string | undefined;
export declare class EgoBrowserManager {
    readonly executable: string;
    readonly argsPrefix: string[];
    readonly defaultTimeoutMs: number;
    readonly maxTimeoutMs: number;
    readonly scriptsDir: string;
    readonly spillDir: string;
    private readonly spillMaxBytes?;
    private readonly spillMaxLines?;
    private readonly envOverrides?;
    private readonly activeProcesses;
    private disposed;
    constructor(options: EgoBrowserManagerOptions);
    get isDisposed(): boolean;
    private assertActive;
    private buildEnv;
    private execCli;
    /** Fetch the installed ego-browser usage guide via `ego-browser skill`. */
    getSkillGuide(timeoutMs?: number): Promise<EgoSkillResult>;
    /**
     * Persist a JS/ESM round script as UTF-8 `.mjs` and execute it silently
     * via `ego-browser nodejs -e "await import('file:///...')"`.
     */
    runScript(input: EgoRunInput): Promise<EgoRunResult>;
    /** Terminate any running ego-browser CLI processes. Idempotent. */
    dispose(): Promise<void>;
}
export declare function createEgoBrowserTools(manager: EgoBrowserManager): ToolDefinitionLike[];
export declare function createEgoBrowserManager(runtime: RuntimeLike): EgoBrowserManager;
export declare function applyEgoBrowser(ctx: ContextLike, runtime: RuntimeLike): EgoBrowserManager;
//# sourceMappingURL=core-ego-browser.d.ts.map