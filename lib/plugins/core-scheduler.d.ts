import type { EventBus, OmniEvent } from '../shared/event-bus.js';
import type { RuntimeLike } from '../shared/runtime-types.js';
export type ScheduleTimerCondition = 'never' | 'any' | (string & {});
export type ScheduleStatus = 'active' | 'completed' | 'cancelled' | 'triggered_early';
export type ScheduleTriggerReason = 'timer' | 'cron' | 'early';
export interface ScheduleInput {
    id?: string;
    prompt: string;
    durationSeconds?: number;
    cronExpression?: string;
    maxIterations?: number;
    timerCondition?: ScheduleTimerCondition;
}
export interface ScheduleRecord {
    id: string;
    prompt: string;
    kind: 'timer' | 'cron';
    durationSeconds?: number;
    cronExpression?: string;
    maxIterations?: number;
    timerCondition: ScheduleTimerCondition;
    status: ScheduleStatus;
    triggerCount: number;
    createdAt: string;
    updatedAt: string;
    nextRunAt: string | null;
    lastTriggeredAt: string | null;
    sessionId?: string;
    endReason?: 'fired' | 'completed' | 'cancelled' | 'early' | 'expired-cron';
}
export interface ScheduleTriggerEvent extends OmniEvent {
    kind: 'schedule.trigger';
    scheduleId: string;
    prompt: string;
    reason: ScheduleTriggerReason;
    triggerCount: number;
    triggeredAt: string;
}
export declare class SchedulerError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export interface ScheduleManagerOptions {
    dataDir: string;
    bus?: EventBus;
    now?: () => Date;
    sessionId?: string;
    /** Injectable for tests; absolute timers longer than this are chunked (default 2^31-1 ms). */
    maxTimeoutMs?: number;
    /** Optional host wake bridge invoked after the event is emitted on the local EventBus (native DSH agent.followup when available). */
    onTrigger?: (event: ScheduleTriggerEvent) => void | Promise<void>;
    /** Optional callback for non-fatal persistence/trigger errors. */
    onError?: (error: unknown) => void;
}
/**
 * Persistent one-shot/cron scheduler with bounded timers, early-cancel
 * conditions on the EventBus, and clean lifecycle disposal.
 */
export declare class ScheduleManager {
    readonly dataDir: string;
    readonly filePath: string;
    readonly ready: Promise<void>;
    private readonly bus?;
    private readonly now;
    private readonly sessionId?;
    private readonly maxTimeoutMs;
    private readonly onTrigger?;
    private readonly onError?;
    private readonly records;
    private readonly runtime;
    private disposed;
    private writeChain;
    constructor(options: ScheduleManagerOptions);
    private nowIso;
    private load;
    private enqueuePersist;
    private clearRuntime;
    private getRuntime;
    private registerCondition;
    private armTimer;
    private armCron;
    private triggerRecord;
    schedule(input: ScheduleInput, context?: {
        sessionId?: string;
    }): Promise<ScheduleRecord>;
    list(): ScheduleRecord[];
    get(id: string): ScheduleRecord | undefined;
    /** Trigger a specific active schedule early through the normal wake path. */
    trigger(id: string, reason?: ScheduleTriggerReason): Promise<boolean>;
    cancel(taskId: string): Promise<ScheduleRecord>;
    waitForIdle(): Promise<void>;
    dispose(): Promise<void>;
}
export declare function createSchedulerTools(manager: ScheduleManager): import("../shared/tool.js").ToolDefinitionLike[];
/** Registers scheduler tools and restores persisted schedules from runtime.dataDir. */
export declare function applyScheduler(ctx: any, runtime: RuntimeLike & {
    sessionId?: string;
}): Promise<ScheduleManager>;
//# sourceMappingURL=core-scheduler.d.ts.map