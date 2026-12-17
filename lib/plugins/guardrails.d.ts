import type { ContextLike, ToolsServiceLike } from '../shared/tool.js';
export type CommandRiskLevel = 'safe' | 'approval' | 'blocked';
export interface CommandRisk {
    level: CommandRiskLevel;
    reason: string;
    rule: string;
}
/**
 * True only for Windows paths whose recursive deletion is catastrophic:
 * drive roots (`C:\`, `C:\*`), system directories (`C:\Windows`, `C:\Windows\...`,
 * `C:\Program Files`, `C:\ProgramData`, ...) and user roots (`C:\Users`,
 * `C:\Users\*`, `C:\Users\<name>`, `$HOME`, `$env:USERPROFILE`, `~`).
 * Plain workspace subdirectories (e.g. `D:\workspace\demo-app\tmp`) stay at approval level.
 */
export declare function isDangerousWindowsDeleteTarget(rawTarget: string): boolean;
/** Split a compound shell line into independently checked segments. */
export declare function splitCommandSegments(command: string): string[];
export declare function classifyCommandDetailed(command: string, extraSafePatterns?: readonly (string | RegExp)[]): CommandRisk;
/** Three-level command classifier: `safe`, `approval`, or `blocked`. */
export declare function classifyCommand(command: string, extraSafePatterns?: readonly (string | RegExp)[]): CommandRiskLevel;
export interface GuardrailsOptions {
    enabled?: boolean;
    blockDangerousCommands?: boolean;
}
export declare function commandFromExecution(exec: Readonly<Record<string, any>>): string | undefined;
/**
 * Register a DSH tool guard that blocks clearly destructive commands for both
 * this plugin's silent shell and host shell tools. Approval-level commands are
 * left to the host's native approval pipeline (or our structured NEED_APPROVAL).
 */
export declare function installGlobalGuard(tools: ToolsServiceLike, options?: GuardrailsOptions): (() => void) | undefined;
export declare function applyGuardrails(ctx: ContextLike, config?: GuardrailsOptions, runtime?: {
    guardDisposers?: Array<() => void>;
}): void;
//# sourceMappingURL=guardrails.d.ts.map