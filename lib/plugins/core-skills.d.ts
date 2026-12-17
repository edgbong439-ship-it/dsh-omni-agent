import type { RuntimeLike } from '../shared/runtime-types.js';
export declare class SkillsError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export interface SkillFrontMatter {
    name?: string;
    description?: string;
}
export interface SkillSummary {
    name: string;
    description: string;
    dir: string;
}
export interface SkillDetail extends SkillSummary {
    content: string;
    scripts: string[];
}
/**
 * Parse just the YAML frontmatter (name/description) of a SKILL.md document.
 * Supports plain, quoted, folded (`>`) and literal (`|`) scalars without
 * pulling in a YAML dependency.
 */
export declare function parseSkillFrontMatter(raw: string): SkillFrontMatter;
export declare function isSafeSkillName(name: string): boolean;
export interface SkillsManagerOptions {
    workspaceRoot: string;
    skillsDirs?: string[];
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    now?: () => Date;
}
export type SearchProviderName = 'tavily' | 'serper' | 'brave' | 'duckduckgo';
export interface SearchResultItem {
    title: string;
    url: string;
    snippet: string;
}
export interface WebSearchResponse {
    provider: SearchProviderName;
    query: string;
    results: SearchResultItem[];
}
export interface WebSearchOptions {
    maxResults?: number;
    domain?: string;
    provider?: SearchProviderName;
}
export interface SearchManagerOptions {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
}
export declare function detectSearchProvider(env?: Record<string, string | undefined>): SearchProviderName;
/** Lightweight parser for DuckDuckGo HTML and Lite result pages. */
export declare function parseDuckDuckGoHtml(html: string, maxResults?: number): SearchResultItem[];
export declare class SkillsManager {
    readonly workspaceRoot: string;
    readonly skillsDirs: string[];
    private readonly env;
    private readonly fetchImpl?;
    private readonly timeoutMs;
    private readonly now;
    constructor(options: SkillsManagerOptions);
    private scanSkills;
    listSkills(): Promise<SkillSummary[]>;
    readSkill(name: string): Promise<SkillDetail>;
    private get fetchFn();
    private request;
    private fetchJson;
    private searchTavily;
    private searchSerper;
    private searchBrave;
    private fetchDuckDuckGoPage;
    private searchDuckDuckGo;
    searchWeb(query: string, options?: WebSearchOptions): Promise<WebSearchResponse>;
}
export type MemoryEventType = 'issue' | 'attempt' | 'fix' | 'decision' | 'note';
export type MemoryOutcome = 'worked' | 'failed' | 'partial';
export interface MemoryEventInput {
    id?: string;
    type: MemoryEventType;
    summary: string;
    location?: string;
    issueId?: string;
    outcome?: MemoryOutcome;
    supersedes?: string;
}
export interface MemoryEvent {
    id: string;
    type: MemoryEventType;
    summary: string;
    timestamp: string;
    location?: string;
    issueId?: string;
    outcome?: MemoryOutcome;
    supersedes?: string;
}
export interface MemoryQuery {
    keyword?: string;
    type?: MemoryEventType;
    limit?: number;
}
export interface MemoryQueryResult {
    events: MemoryEvent[];
    total: number;
    summary: string;
    summaryPath: string;
}
export interface MemoryLogResult {
    event: MemoryEvent;
    eventsPath: string;
    summaryPath: string;
}
export declare class MemoryStore {
    readonly workspaceRoot: string;
    readonly memoryDir: string;
    readonly eventsPath: string;
    readonly summaryPath: string;
    private readonly now;
    private queue;
    constructor(options: {
        workspaceRoot: string;
        now?: () => Date;
    });
    private sanitizeLine;
    readEvents(): Promise<MemoryEvent[]>;
    static buildSummary(events: MemoryEvent[], generatedAt?: string): string;
    private writeSummary;
    rebuildSummary(): Promise<string>;
    log(input: MemoryEventInput): Promise<MemoryLogResult>;
    query(query?: MemoryQuery): Promise<MemoryQueryResult>;
}
export declare function createSkillsTools(skills: SkillsManager, memory: MemoryStore): import("../shared/tool.js").ToolDefinitionLike[];
export declare function applySkills(ctx: any, runtime: RuntimeLike): Promise<{
    skillsManager: SkillsManager;
    memoryStore: MemoryStore;
}>;
//# sourceMappingURL=core-skills.d.ts.map