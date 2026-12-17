/**
 * Minimal structural bridge to DSH / Cordis. No runtime dependency on
 * `@deepseek-ai/*` packages is required; tools are plain JSON-Schema
 * `ToolDefinition` objects accepted by the native DSH tool registry.
 */
export type JsonSchema = Record<string, unknown>;
export type ToolArgs = Record<string, unknown>;
export interface ContentBlock {
    type: 'text';
    text: string;
}
export interface ToolExecutionLike {
    callId?: string;
    name?: string;
    arguments?: unknown;
    agent?: {
        id?: string;
        session?: {
            id?: string;
        };
    };
    sessionId?: string;
    signal?: AbortSignal;
    [key: string]: unknown;
}
export interface ToolDefinitionLike {
    name: string;
    description: string;
    parameters: JsonSchema;
    output: {
        schema: JsonSchema;
        render(args: unknown, value: unknown): ContentBlock[];
    };
    execute(args: unknown, exec?: ToolExecutionLike): Promise<unknown>;
    isConcurrencySafe?(args: unknown): boolean;
}
export interface ToolsServiceLike {
    register(tool: ToolDefinitionLike): (() => void) | void;
    guard?(guard: (exec: Readonly<Record<string, any>>) => string | {
        reason: string;
    } | undefined): (() => void) | void;
    postExecute?(fn: (exec: any, result: any) => any): (() => void) | void;
}
export interface ContextLike {
    get?(name: string, strict?: boolean): any;
    inject?(names: string[], callback: (scope: any) => any): any;
    effect?(execute: () => any, label?: string): any;
    on?(event: string, listener: (...args: any[]) => any): any;
    emit?(event: string, ...args: any[]): any;
    provide?(name: string, value: any): any;
    logger?(name: string): any;
    tools?: ToolsServiceLike;
    [key: string]: any;
}
export declare class ToolArgumentError extends TypeError {
    constructor(message: string);
}
/** Small JSON-Schema subset validator used to reject malformed tool arguments early. */
export declare function validateSchema(schema: JsonSchema, value: unknown, path?: string): string[];
export declare function objectSchema(properties: Record<string, JsonSchema>, required?: string[], additionalProperties?: boolean): JsonSchema;
export declare function makeTool(options: {
    name: string;
    description: string;
    parameters: JsonSchema;
    outputSchema?: JsonSchema;
    execute: (args: any, exec?: ToolExecutionLike) => Promise<unknown> | unknown;
    isConcurrencySafe?: (args: any) => boolean;
}): ToolDefinitionLike;
export declare function registerNow(ctx: ContextLike, tools: readonly ToolDefinitionLike[]): boolean;
/**
 * Registers tools now when `ctx.tools` is active, otherwise waits for the
 * optional service through `ctx.inject`. Tool registration is effect-scoped in
 * DSH, so unloading the plugin removes every tool automatically.
 */
export declare function attachTools(ctx: ContextLike, factory: () => readonly ToolDefinitionLike[], sink?: ToolDefinitionLike[]): void;
export declare function addCleanup(ctx: ContextLike, cleanup: () => void | Promise<void>, label?: string): void;
export declare function serializeError(error: unknown): {
    error: string;
    message: string;
};
//# sourceMappingURL=tool.d.ts.map