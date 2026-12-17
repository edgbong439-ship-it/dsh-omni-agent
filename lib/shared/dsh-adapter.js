import path from 'node:path';
import { randomUUID } from 'node:crypto';
function safeGet(ctx, name) {
    if (!ctx)
        return undefined;
    try {
        if (typeof ctx.get === 'function')
            return ctx.get(name, true);
        return undefined;
    }
    catch {
        return undefined;
    }
}
/** Deep-freeze plain data, mirroring DSH's `deepFreeze(structuredClone(message))` convention. */
function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const key of Object.keys(value))
            deepFreeze(value[key]);
    }
    return value;
}
/** Build an immutable DSH-compatible user message. */
export function createDshWakeMessage(text, source) {
    const draft = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { ...source },
    };
    return deepFreeze(structuredClone(draft));
}
function text(value, fallback = '') {
    if (typeof value === 'string')
        return value;
    if (value === undefined || value === null)
        return fallback;
    try {
        return JSON.stringify(value) ?? fallback;
    }
    catch {
        return fallback;
    }
}
function clip(value, max) {
    if (value.length <= max)
        return value;
    return `${value.slice(0, Math.max(0, max - 1))}…`;
}
function oneLine(value, max = 160) {
    return clip(value.replace(/\s+/g, ' ').trim(), max);
}
/** Format a wake turn text containing event type, ids and a summary. */
export function formatWakeEvent(event) {
    const lines = [`[omni-agent] ${event.kind}`];
    switch (event.kind) {
        case 'schedule.trigger': {
            const scheduleId = text(event.scheduleId, '(unknown)');
            const prompt = text(event.prompt);
            const reason = event.reason !== undefined ? text(event.reason) : 'timer';
            const count = event.triggerCount !== undefined ? ` #${text(event.triggerCount)}` : '';
            lines.push(`summary: schedule ${scheduleId} triggered (${reason}${count}): ${oneLine(prompt) || '(no prompt)'}`);
            lines.push(`scheduleId: ${scheduleId}`);
            lines.push(`reason: ${reason}`);
            if (event.triggerCount !== undefined)
                lines.push(`triggerCount: ${text(event.triggerCount)}`);
            if (event.triggeredAt !== undefined)
                lines.push(`triggeredAt: ${text(event.triggeredAt)}`);
            if (event.sessionId !== undefined)
                lines.push(`sessionId: ${text(event.sessionId)}`);
            lines.push('prompt:', clip(prompt, 4000));
            break;
        }
        case 'task.complete': {
            const taskId = text(event.taskId, '(unknown)');
            const status = text(event.status, 'unknown');
            const exit = event.exitCode !== undefined && event.exitCode !== null ? ` exitCode=${text(event.exitCode)}` : '';
            const signal = event.signal ? ` signal=${text(event.signal)}` : '';
            const command = text(event.command);
            lines.push(`summary: task ${taskId} ${status}${exit}${signal}: ${oneLine(command) || '(no command)'}`);
            lines.push(`taskId: ${taskId}`);
            lines.push(`status: ${status}`);
            if (event.exitCode !== undefined)
                lines.push(`exitCode: ${text(event.exitCode)}`);
            if (event.signal !== undefined && event.signal !== null)
                lines.push(`signal: ${text(event.signal)}`);
            if (command)
                lines.push(`command: ${clip(command, 500)}`);
            if (event.cwd !== undefined)
                lines.push(`cwd: ${text(event.cwd)}`);
            if (event.sessionId !== undefined)
                lines.push(`sessionId: ${text(event.sessionId)}`);
            if (event.logPath !== undefined)
                lines.push(`logPath: ${text(event.logPath)}`);
            break;
        }
        case 'agent.message': {
            const sender = text(event.senderId ?? event.from, '(unknown)');
            const message = text(event.message ?? event.text);
            lines.push(`summary: message from ${sender}: ${oneLine(message) || '(empty)'}`);
            lines.push(`senderId: ${sender}`);
            if (event.recipient !== undefined)
                lines.push(`recipient: ${text(event.recipient)}`);
            if (event.messageId !== undefined)
                lines.push(`messageId: ${text(event.messageId)}`);
            if (event.sessionId !== undefined)
                lines.push(`sessionId: ${text(event.sessionId)}`);
            if (event.createdAt !== undefined)
                lines.push(`createdAt: ${text(event.createdAt)}`);
            lines.push('message:', clip(message, 4000));
            break;
        }
        default: {
            for (const [key, value] of Object.entries(event)) {
                if (key === 'kind' || value === undefined || value === null)
                    continue;
                lines.push(`${key}: ${clip(text(value), 500)}`);
            }
            break;
        }
    }
    return lines.join('\n');
}
/** Attribution source for the synthetic wake message. */
export function wakeSourceForEvent(event) {
    if (event.kind === 'schedule.trigger')
        return { kind: 'schedule' };
    return { kind: 'omni-agent', eventKind: event.kind };
}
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
export class DshAdapter {
    ctx;
    bus;
    onNotify;
    metrics = {
        attempts: 0,
        nativeFollowups: 0,
        followupFailures: 0,
        fallbacks: 0,
        fallbackReasons: {},
        flushesStarted: 0,
        flushesAcknowledged: 0,
        flushFailures: 0,
    };
    constructor(ctx, bus, options = {}) {
        this.ctx = ctx;
        this.bus = bus;
        this.onNotify = options.onNotify;
    }
    service(name) {
        const fromGet = safeGet(this.ctx, name);
        if (fromGet !== undefined && fromGet !== null)
            return fromGet;
        try {
            // Cordis throws when reading a property for a service that was not injected.
            return this.ctx?.[name];
        }
        catch {
            return undefined;
        }
    }
    detect() {
        const tools = Boolean(this.service('tools'));
        const approval = Boolean(this.service('approval') ?? this.service('userApproval'));
        const sessionsSvc = this.service('sessions');
        const agentsSvc = this.service('agents');
        const workingDirectory = Boolean(this.service('workingDirectory'));
        const sessions = Boolean(sessionsSvc);
        const agents = Boolean(agentsSvc);
        const nativeWake = Boolean(agentsSvc && typeof agentsSvc.get === 'function');
        const eventEmit = typeof this.ctx?.emit === 'function';
        const wakeMode = nativeWake
            ? 'native-agent-followup'
            : eventEmit
                ? 'cordis-event+local'
                : 'local-fallback';
        return {
            tools,
            approval,
            sessions,
            agents,
            workingDirectory,
            eventEmit,
            nativeWake,
            wakeMode,
        };
    }
    /**
     * Resolve the active DSH Session's working directory (when running inside
     * DSH's `workingDirectory` service or carrying session/exec cwd metadata).
     * Returns an absolute normalized path, or undefined when unavailable.
     */
    resolveSessionCwd(exec) {
        const session = exec?.agent?.session;
        const wdSvc = this.service('workingDirectory');
        const candidates = [];
        if (wdSvc && typeof wdSvc.get === 'function' && session) {
            try {
                candidates.push(wdSvc.get(session));
            }
            catch {
                // Ignore host workingDirectory read errors and fall back to static hints.
            }
        }
        candidates.push(session?.header?.cwd, exec?.cwd);
        for (const candidate of candidates) {
            if (typeof candidate === 'string' && candidate.trim() !== '' && path.isAbsolute(candidate.trim())) {
                return path.resolve(candidate.trim());
            }
        }
        return undefined;
    }
    /**
     * Merge an active Session working directory into the effective workspace root
     * and allowed roots for file/shell tools, preserving existing configured roots.
     */
    resolveToolRoots(exec, baseWorkspaceRoot = process.cwd(), baseAllowedRoots = [baseWorkspaceRoot]) {
        const resolvedBase = path.resolve(baseWorkspaceRoot);
        const roots = new Set(baseAllowedRoots.map((root) => path.resolve(root)));
        if (roots.size === 0)
            roots.add(resolvedBase);
        const sessionCwd = this.resolveSessionCwd(exec);
        if (sessionCwd) {
            roots.add(sessionCwd);
            return { workspaceRoot: sessionCwd, allowedRoots: [...roots] };
        }
        return { workspaceRoot: resolvedBase, allowedRoots: [...roots] };
    }
    /** Aggregate wake counters for observability. */
    getStats() {
        return { ...this.metrics, fallbackReasons: { ...this.metrics.fallbackReasons } };
    }
    isEnded(agent) {
        if (agent.disposed === true)
            return true;
        const status = agent.status;
        return typeof status === 'string' && status !== 'idle' && status !== 'running';
    }
    /**
     * Attempt a native DSH wake for `event`, returning whether it succeeded and
     * why it fell back. Never throws.
     */
    tryNativeWake(event) {
        const sessionId = typeof event.sessionId === 'string' && event.sessionId.trim() !== '' ? event.sessionId : undefined;
        if (!sessionId)
            return { native: false, flushStarted: false, fallbackReason: 'no-session-id' };
        const agents = this.service('agents');
        if (!agents || typeof agents.get !== 'function') {
            return { native: false, sessionId, flushStarted: false, fallbackReason: 'no-agents-service' };
        }
        let agent;
        try {
            agent = agents.get(sessionId);
        }
        catch {
            agent = undefined;
        }
        if (!agent)
            return { native: false, sessionId, flushStarted: false, fallbackReason: 'agent-not-loaded' };
        if (this.isEnded(agent))
            return { native: false, sessionId, flushStarted: false, fallbackReason: 'agent-ended' };
        if (typeof agent.followup !== 'function') {
            return { native: false, sessionId, flushStarted: false, fallbackReason: 'followup-unsupported' };
        }
        let message;
        try {
            message = createDshWakeMessage(formatWakeEvent(event), wakeSourceForEvent(event));
            const pending = agent.followup(message);
            if (pending && typeof pending.then === 'function') {
                Promise.resolve(pending).catch(() => { this.metrics.followupFailures++; });
            }
        }
        catch {
            this.metrics.followupFailures++;
            return { native: false, sessionId, flushStarted: false, fallbackReason: 'followup-failed' };
        }
        // followup() wakes the Agent; flush() persists the queued message and is best-effort.
        let flushStarted = false;
        let flushPromise;
        const sessions = this.service('sessions');
        if (sessions && typeof sessions.flush === 'function') {
            try {
                const result = sessions.flush(agent.session);
                flushStarted = true;
                this.metrics.flushesStarted++;
                flushPromise = Promise.resolve(result).then((ok) => {
                    if (ok === false) {
                        this.metrics.flushFailures++;
                        return false;
                    }
                    this.metrics.flushesAcknowledged++;
                    return true;
                }, () => {
                    this.metrics.flushFailures++;
                    return false;
                });
            }
            catch {
                this.metrics.flushFailures++;
                flushStarted = false;
                flushPromise = undefined;
            }
        }
        this.metrics.nativeFollowups++;
        return { native: true, sessionId, messageId: message.id, message, flushStarted, flushPromise };
    }
    /**
     * Wake the Session targeted by `event`: native `agent.followup()` when
     * possible, with `omni/event` + `onNotify` still emitted best-effort.
     */
    wake(event) {
        this.metrics.attempts++;
        let nativeResult;
        try {
            nativeResult = this.tryNativeWake(event);
        }
        catch {
            this.metrics.followupFailures++;
            nativeResult = { native: false, flushStarted: false, fallbackReason: 'followup-failed' };
        }
        if (!nativeResult.native) {
            const reason = nativeResult.fallbackReason ?? 'followup-failed';
            this.metrics.fallbacks++;
            this.metrics.fallbackReasons[reason] = (this.metrics.fallbackReasons[reason] ?? 0) + 1;
        }
        const forwarded = this.forward(event);
        const wakeMode = nativeResult.native
            ? 'native-agent-followup'
            : forwarded.cordisEvent
                ? 'cordis-event+local'
                : 'local-fallback';
        return {
            event,
            wakeMode,
            ...nativeResult,
            ...forwarded,
        };
    }
    /** Forward an already-emitted event to optional Cordis/callback transports. */
    forward(event) {
        let cordisEvent = false;
        if (typeof this.ctx?.emit === 'function') {
            try {
                this.ctx.emit('omni/event', event);
                cordisEvent = true;
            }
            catch {
                cordisEvent = false;
            }
        }
        let callback = false;
        if (this.onNotify) {
            try {
                this.onNotify(event.sessionId, event);
                callback = true;
            }
            catch {
                callback = false;
            }
        }
        return { cordisEvent, callback };
    }
    /** Emit a Session-scoped notification on the local bus and wake/adapt it. */
    notifySession(sessionId, payload) {
        const event = { ...payload, kind: payload.kind ?? 'session.notify', ...(sessionId ? { sessionId } : {}) };
        this.bus.emit(event);
        const woke = this.wake(event);
        return { ...woke, localBus: true };
    }
}
//# sourceMappingURL=dsh-adapter.js.map