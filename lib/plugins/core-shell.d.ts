import { type ChildProcess } from 'node:child_process';
import type { ContextLike, ToolDefinitionLike, ToolExecutionLike } from '../shared/tool.js';
import { type CommandRisk } from './guardrails.js';
import type { RuntimeLike } from '../shared/runtime-types.js';
export type TaskStatus = 'running' | 'exited' | 'killed' | 'failed';
export declare function stripAnsi(text: string): string;
/** Bounded line ring buffer retaining the newest N lines and the partial tail. */
export declare class LineRingBuffer {
    private readonly lines;
    private partial;
    private dropped;
    readonly maxLines: number;
    constructor(maxLines: number);
    push(chunk: string): string[];
    private appendLines;
    snapshot(includePartial?: boolean): string;
    get droppedLines(): number;
    get lineCount(): number;
}
export interface ShellManagerOptions {
    workspaceRoot: string;
    allowedRoots?: string[];
    dataDir?: string;
    defaultWaitMs?: number;
    minWaitMs?: number;
    maxWaitMs?: number;
    maxRingBufferLines?: number;
    spillMaxBytes?: number;
    spillMaxLines?: number;
    env?: Record<string, string>;
    guardEnabled?: boolean;
    persistDroppedOutput?: boolean;
    extraSafePatterns?: string[];
    taskLogDir?: string;
    runtime?: RuntimeLike;
}
export interface RunOptions {
    cwd?: string;
    defaultCwd?: string;
    extraAllowedRoots?: string[];
    env?: Record<string, string>;
    waitMsBeforeAsync?: number;
    timeoutMs?: number;
    sessionId?: string;
}
export interface ShellRunResult {
    status: 'running_in_background' | 'exited' | 'killed' | 'failed' | 'BLOCKED' | 'NEED_APPROVAL';
    taskId?: string;
    command?: string;
    cwd?: string;
    exitCode?: number | null;
    signal?: string | null;
    output?: string;
    truncated?: boolean;
    spilledPath?: string | null;
    bytes?: number;
    lines?: number;
    startedAt?: string | null;
    endedAt?: string | null;
    durationMs?: number | null;
    error?: string;
    reason?: string;
    risk?: CommandRisk;
}
interface TaskRecord {
    id: string;
    command: string;
    cwd: string;
    status: TaskStatus;
    exitCode: number | null;
    signal: string | null;
    startedAt: number;
    endedAt: number | null;
    child: ChildProcess;
    output: LineRingBuffer;
    done: Promise<void>;
    resolveDone: () => void;
    killRequested: boolean;
    /** True only when run() timed out and returned control while the task was still running. */
    backgrounded: boolean;
    sessionId?: string;
    spawnError?: string;
    logPath?: string;
    logWrites: Promise<void>;
}
export declare class CommandManager {
    private readonly options;
    private readonly tasks;
    private readonly workspaceRoot;
    private readonly allowedRoots;
    private readonly spillDir;
    private readonly taskLogDir?;
    private readonly guardEnabled;
    private readonly defaultWaitMs;
    private readonly minWaitMs;
    private readonly maxWaitMs;
    private readonly spillMaxBytes?;
    private readonly spillMaxLines?;
    private readonly extraSafePatterns?;
    private counter;
    private disposed;
    constructor(options: ShellManagerOptions);
    private resolveCwd;
    private buildInvocation;
    private buildEnv;
    private emitCompletion;
    private finish;
    private startTask;
    private spill;
    private resultFor;
    /** Run a command, waiting up to `waitMsBeforeAsync` before returning a background task ID. */
    run(command: string, options?: RunOptions): Promise<ShellRunResult>;
    /** Internal executor that bypasses command classification; used by trusted fan-out orchestration. */
    runToCompletion(command: string, options?: RunOptions): Promise<ShellRunResult>;
    sendInput(taskId: string, input: string): Promise<Record<string, unknown>>;
    killTask(taskId: string): Promise<Record<string, unknown>>;
    manage(args: {
        action: string;
        taskId?: string;
        input?: string;
    }): Promise<Record<string, unknown>>;
    getTask(taskId: string): TaskRecord | undefined;
    sessionCwdOf(exec?: ToolExecutionLike): string | undefined;
    /** Kill outstanding child trees and release manager state. */
    dispose(): Promise<void>;
}
export declare function createShellManager(runtime: RuntimeLike, overrides?: {
    guardEnabled?: boolean;
}): CommandManager;
export declare function createShellTools(manager: CommandManager): ToolDefinitionLike[];
export declare function applyShell(ctx: ContextLike, runtime: RuntimeLike): CommandManager;
export {};
//# sourceMappingURL=core-shell.d.ts.map