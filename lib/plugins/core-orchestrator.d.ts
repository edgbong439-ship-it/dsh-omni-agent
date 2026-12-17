import type { ContextLike, ToolDefinitionLike } from '../shared/tool.js';
import type { RuntimeLike } from '../shared/runtime-types.js';
import type { EventBus } from '../shared/event-bus.js';
import { type CommandManager } from './core-shell.js';
export declare class OrchestratorError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export interface AgentMessage {
    id: string;
    from: string;
    recipient: string;
    message: string;
    createdAt: string;
    read: boolean;
}
export interface SendMessageInput {
    from?: string;
    recipient: string;
    message: string;
}
export interface SendMessageReceipt {
    delivered: true;
    queued: true;
    id: string;
    from: string;
    recipient: string;
    queueLength: number;
    createdAt: string;
}
export interface PullMessagesResult {
    recipient: string;
    messages: AgentMessage[];
    remaining: number;
}
/**
 * Per-recipient in-process mailbox. Messages are removed from the unread set
 * when pulled (pull_messages), so a later pull never replays them.
 */
export declare class AgentMessageBus {
    private readonly queues;
    private readonly eventBus?;
    private readonly now;
    constructor(bus?: EventBus, options?: {
        now?: () => Date;
    });
    send(input: SendMessageInput): SendMessageReceipt;
    pull(recipientInput: string, limitInput?: number): PullMessagesResult;
    /** Read-only queue length for status/diagnostics. */
    unreadCount(recipient: string): number;
}
export interface WorktreeManagerOptions {
    workspaceRoot: string;
    allowedRoots?: string[];
    worktreesDir?: string;
}
export interface WorktreeInfo {
    taskId: string;
    branchName: string;
    worktreePath: string;
    baseRef?: string;
}
export interface WorktreeCleanupResult {
    taskId: string;
    removed: boolean;
    branchName?: string;
    branchDeleted: boolean;
    worktreePath: string;
}
export declare class WorktreeManager {
    readonly workspaceRoot: string;
    readonly allowedRoots: string[];
    readonly worktreesDir: string;
    constructor(options: WorktreeManagerOptions);
    private validateTaskId;
    private validateBranch;
    private resolveWorktreePath;
    create(input: {
        taskId: string;
        baseRef?: string;
        branchName?: string;
    }): Promise<WorktreeInfo>;
    cleanup(input: {
        taskId: string;
        deleteBranch?: boolean;
    }): Promise<WorktreeCleanupResult>;
}
export interface ParallelTaskInput {
    id?: string;
    command: string;
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
}
export interface ParallelTaskResult {
    id: string;
    status: 'passed' | 'failed' | 'error';
    exitCode: number | null | undefined;
    durationMs: number | null | undefined;
    output?: string;
    truncated?: boolean;
    spilledPath?: string | null;
    error?: string;
}
export interface ParallelRunSummary {
    total: number;
    passed: number;
    failed: number;
    errors: number;
    results: ParallelTaskResult[];
}
export interface ParallelRunnerOptions {
    maxConcurrency?: number;
    defaultTimeoutMs?: number;
    failureSliceChars?: number;
    defaultCwd?: string;
    extraAllowedRoots?: string[];
}
export declare function runParallelTasks(shell: Pick<CommandManager, 'runToCompletion'>, tasks: ParallelTaskInput[], options?: ParallelRunnerOptions & {
    concurrency?: number;
}): Promise<ParallelRunSummary>;
export interface OrchestratorOptions {
    workspaceRoot: string;
    allowedRoots?: string[];
    worktreesDir?: string;
    dataDir?: string;
    maxToolOutputBytes?: number;
    maxToolOutputLines?: number;
}
export declare class OrchestratorManager {
    readonly messages: AgentMessageBus;
    readonly worktrees: WorktreeManager;
    readonly shell: Pick<CommandManager, 'runToCompletion'>;
    private readonly options;
    private readonly ownsShell;
    constructor(shell: Pick<CommandManager, 'runToCompletion'>, options: OrchestratorOptions & {
        bus?: EventBus;
        ownsShell?: boolean;
    });
    dispose(): Promise<void>;
}
export interface CreateOrchestratorToolsOptions {
    manager: OrchestratorManager;
    runtime?: RuntimeLike;
}
export declare function createOrchestratorTools(options: CreateOrchestratorToolsOptions): ToolDefinitionLike[];
export declare function applyOrchestrator(ctx: ContextLike, runtime: RuntimeLike): OrchestratorManager;
//# sourceMappingURL=core-orchestrator.d.ts.map