import type { ContextLike, ToolExecutionLike } from './tool.js';
import { EventBus, type OmniEvent } from './event-bus.js';
/** How an event reached (or tried to reach) the target DSH Session. */
export type DshWakeMode = 'native-agent-followup' | 'cordis-event+local' | 'local-fallback';
export interface DshCapabilities {
    tools: boolean;
    approval: boolean;
    sessions: boolean;
    agents: boolean;
    workingDirectory: boolean;
    eventEmit: boolean;
    /** True when a live `agents` service with `.get()` is available for native wakeups. */
    nativeWake: boolean;
    wakeMode: DshWakeMode;
}
/** Structural subset of DSH's `Agent` (no `@deepseek-ai/*` import). */
export interface DshAgentLike {
    id?: string;
    status?: string;
    session?: unknown;
    disposed?: boolean;
    followup?: (message: DshUserMessage) => void | Promise<void>;
    [key: string]: unknown;
}
export interface DshAgentsServiceLike {
    get: (sessionId: string) => DshAgentLike | undefined;
    [key: string]: unknown;
}
export interface DshSessionsServiceLike {
    flush?: (session: unknown) => boolean | void | Promise<boolean | void>;
    [key: string]: unknown;
}
export interface DshTextBlock {
    readonly type: 'text';
    readonly text: string;
}
/** Immutable user message shaped like `createUserMessage()` from DSH. */
export interface DshUserMessage {
    readonly id: string;
    readonly role: 'user';
    readonly content: readonly DshTextBlock[];
    readonly source: Readonly<Record<string, unknown>>;
}
export type WakeFallbackReason = 'no-session-id' | 'no-agents-service' | 'agent-not-loaded' | 'agent-ended' | 'followup-unsupported' | 'followup-failed';
export interface WakeResult {
    event: OmniEvent;
    /** Wake path actually used for this event. */
    wakeMode: DshWakeMode;
    /** True when `agent.followup(message)` was invoked. */
    native: boolean;
    sessionId?: string;
    messageId?: string;
    message?: DshUserMessage;
    /** True when `sessions.flush(agent.session)` was invoked (best-effort). */
    flushStarted: boolean;
    /** Resolves to true when flush did not report `false`; never rejects. */
    flushPromise?: Promise<boolean>;
    fallbackReason?: WakeFallbackReason;
    cordisEvent: boolean;
    callback: boolean;
}
export interface NotifyResult extends WakeResult {
    localBus: true;
}
export interface WakeStats {
    attempts: number;
    nativeFollowups: number;
    followupFailures: number;
    fallbacks: number;
    fallbackReasons: Record<string, number>;
    flushesStarted: number;
    flushesAcknowledged: number;
    flushFailures: number;
}
/** Build an immutable DSH-compatible user message. */
export declare function createDshWakeMessage(text: string, source: Record<string, unknown>): DshUserMessage;
/** Format a wake turn text containing event type, ids and a summary. */
export declare function formatWakeEvent(event: OmniEvent): string;
/** Attribution source for the synthetic wake message. */
export declare function wakeSourceForEvent(event: OmniEvent): Record<string, unknown>;
/**
 * Host adapter with graceful degradation.
 *
 * When the host exposes an `agents` service and the target Session's Agent is
 * loaded, the adapter wakes it through the same public protocol DSH's own
 * schedule plugin uses: build an immutable user message, call
 * `agent.followup(message)`, then best-effort `sessions.flush(agent.session)`.
 * Otherwise it falls back to emitting `omni/event` on Cordis plus the local
 * EventBus and optional `onNotify` callback.
 */
export declare class DshAdapter {
    private readonly ctx?;
    private readonly bus;
    private readonly onNotify?;
    private readonly metrics;
    constructor(ctx: ContextLike | undefined, bus: EventBus, options?: {
        onNotify?: (sessionId: string | undefined, event: OmniEvent) => void;
    });
    private service;
    detect(): DshCapabilities;
    /**
     * Resolve the active DSH Session's working directory (when running inside
     * DSH's `workingDirectory` service or carrying session/exec cwd metadata).
     * Returns an absolute normalized path, or undefined when unavailable.
     */
    resolveSessionCwd(exec?: ToolExecutionLike): string | undefined;
    /**
     * Merge an active Session working directory into the effective workspace root
     * and allowed roots for file/shell tools, preserving existing configured roots.
     */
    resolveToolRoots(exec?: ToolExecutionLike, baseWorkspaceRoot?: string, baseAllowedRoots?: readonly string[]): {
        workspaceRoot: string;
        allowedRoots: string[];
    };
    /** Aggregate wake counters for observability. */
    getStats(): WakeStats;
    private isEnded;
    /**
     * Attempt a native DSH wake for `event`, returning whether it succeeded and
     * why it fell back. Never throws.
     */
    private tryNativeWake;
    /**
     * Wake the Session targeted by `event`: native `agent.followup()` when
     * possible, with `omni/event` + `onNotify` still emitted best-effort.
     */
    wake(event: OmniEvent): WakeResult;
    /** Forward an already-emitted event to optional Cordis/callback transports. */
    forward(event: OmniEvent): {
        cordisEvent: boolean;
        callback: boolean;
    };
    /** Emit a Session-scoped notification on the local bus and wake/adapt it. */
    notifySession(sessionId: string | undefined, payload: Omit<OmniEvent, 'kind'> & {
        kind?: string;
    }): NotifyResult;
}
//# sourceMappingURL=dsh-adapter.d.ts.map