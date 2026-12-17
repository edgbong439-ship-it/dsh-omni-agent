import type { EventBus } from './event-bus.js';
import type { DshAdapter } from './dsh-adapter.js';
export interface OmniFeatureFlags {
    shell: boolean;
    fsPro: boolean;
    browser: boolean;
    egoBrowser: boolean;
    scheduler: boolean;
    skills: boolean;
    guardrails: boolean;
    orchestrator: boolean;
}
export interface ShellConfigResolved {
    defaultWaitMs: number;
    minWaitMs: number;
    maxWaitMs: number;
    maxRingBufferLines: number;
    env: Record<string, string>;
    persistDroppedOutput: boolean;
    extraSafePatterns: string[];
}
export interface EgoBrowserConfigResolved {
    executable: string;
    defaultTimeoutMs: number;
    maxTimeoutMs: number;
    scriptsDir?: string;
}
export interface BrowserConfigResolved {
    headless: boolean;
    idleTimeoutMs: number;
    maxPages: number;
    userDataDir?: string;
    executablePath?: string;
}
export interface SkillsConfigResolved {
    dirs?: string[];
}
export interface ResolvedOmniConfig {
    workspaceRoot: string;
    dataDir: string;
    allowedRoots: string[];
    maxToolOutputBytes: number;
    maxToolOutputLines: number;
    features: OmniFeatureFlags;
    shell: ShellConfigResolved;
    browser: BrowserConfigResolved;
    egoBrowser: EgoBrowserConfigResolved;
    skills: SkillsConfigResolved;
}
/** Minimal runtime surface consumed by independent feature plugins. */
export interface RuntimeLike {
    config: ResolvedOmniConfig;
    bus: EventBus;
    adapter: DshAdapter;
    [key: string]: any;
}
//# sourceMappingURL=runtime-types.d.ts.map