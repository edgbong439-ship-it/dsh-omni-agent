import { type SpillOptions } from '../shared/output-spill.js';
import { type ToolDefinitionLike } from '../shared/tool.js';
export type BrowserAction = 'click' | 'fill' | 'press' | 'select' | 'scroll' | 'wait';
export type BrowserWaitUntil = 'load' | 'domcontentloaded' | 'networkidle';
export declare class BrowserError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export interface BrowserPageLike {
    goto(url: string, options?: {
        timeout?: number;
        waitUntil?: BrowserWaitUntil;
    }): Promise<{
        status(): number | null;
    } | null>;
    title(): Promise<string>;
    url(): string;
    content(): Promise<string>;
    evaluate<R, A = undefined>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R>;
    screenshot(options: {
        path: string;
        fullPage: boolean;
        type?: 'png';
    }): Promise<Buffer | void>;
    click(selector: string, options?: {
        timeout?: number;
    }): Promise<void>;
    fill(selector: string, value: string, options?: {
        timeout?: number;
    }): Promise<void>;
    press(selector: string, key: string, options?: {
        timeout?: number;
    }): Promise<void>;
    keyboardPress?(key: string): Promise<void>;
    selectOption(selector: string, value: string, options?: {
        timeout?: number;
    }): Promise<unknown>;
    bringToFront?(): Promise<void>;
    close(): Promise<void>;
}
export interface BrowserSessionLike {
    newPage(): Promise<BrowserPageLike>;
    close(): Promise<void>;
}
export interface BrowserLaunchOptions {
    headless: boolean;
    executablePath?: string;
    downloadsPath?: string;
}
export interface BrowserDriver {
    launch(options: BrowserLaunchOptions): Promise<BrowserSessionLike>;
}
export interface BrowserManagerOptions {
    dataDir?: string;
    sandboxDir?: string;
    headless?: boolean;
    idleTimeoutMs?: number;
    maxPages?: number;
    navigationTimeoutMs?: number;
    actionTimeoutMs?: number;
    snapshotMaxChars?: number;
    executablePath?: string;
    driver?: BrowserDriver;
    onEvent?: (event: {
        type: string;
        [key: string]: unknown;
    }) => void;
}
export interface SnapshotElement {
    ref: string;
    tag: string;
    role: string;
    label: string;
    description: string;
}
export interface HumanDetection {
    kind: 'captcha' | 'payment' | 'login';
    reason: string;
}
export interface BrowserSnapshot {
    pageId: string;
    url: string;
    title: string;
    text: string;
    elements: SnapshotElement[];
    needHumanReason?: string;
    humanKind?: HumanDetection['kind'];
}
export interface BrowserOpenResult extends BrowserSnapshot {
    status: 'ok' | 'NEED_HUMAN';
    httpStatus: number;
}
export interface BrowserActResult extends Partial<BrowserSnapshot> {
    status: 'ok' | 'NEED_HUMAN';
    pageId: string;
    executed: boolean;
    action?: BrowserAction;
    currentUrl?: string;
    reason?: string;
    humanKind?: HumanDetection['kind'];
}
export interface BrowserScreenshotResult {
    pageId: string;
    path: string;
    bytes: number;
    fullPage: boolean;
    url: string;
}
export interface BrowserState {
    open: boolean;
    pageCount: number;
    pageIds: string[];
    sandboxDir: string;
    idleTimeoutMs: number;
}
interface ResolvedBrowserOptions {
    dataDir: string;
    sandboxDir: string;
    headless: boolean;
    idleTimeoutMs: number;
    maxPages: number;
    navigationTimeoutMs: number;
    actionTimeoutMs: number;
    snapshotMaxChars: number;
    executablePath?: string;
    driver: BrowserDriver;
    onEvent?: (event: {
        type: string;
        [key: string]: unknown;
    }) => void;
}
declare function resolveOptions(options: BrowserManagerOptions): ResolvedBrowserOptions;
export declare function findBrowserExecutable(explicitPath?: string): string | undefined;
/** Real Playwright driver: headless local Chromium with a fresh isolated context. */
export declare class PlaywrightBrowserDriver implements BrowserDriver {
    private readonly configuredExecutable?;
    constructor(configuredExecutable?: string | undefined);
    launch(options: BrowserLaunchOptions): Promise<BrowserSessionLike>;
}
export declare function detectHumanIntervention(input: {
    url: string;
    title: string;
    html: string;
    text?: string;
}): HumanDetection | null;
export declare class BrowserManager {
    readonly options: ResolvedBrowserOptions;
    private session;
    private launching;
    private pages;
    private nextPageNumber;
    private nextScreenshotNumber;
    private lastActivity;
    private idleTimer;
    private activeOps;
    private disposed;
    constructor(options?: BrowserManagerOptions);
    private assertUsable;
    private ensureDirs;
    private ensureSession;
    private touch;
    private armIdleTimer;
    private closeForIdle;
    private beginOp;
    private endOp;
    private withOp;
    private getPageState;
    private buildSnapshot;
    private detectOnPage;
    openPage(input: {
        url: string;
        waitUntil?: BrowserWaitUntil;
        timeoutMs?: number;
    }): Promise<BrowserOpenResult>;
    snapshot(pageId: string, maxChars?: number): Promise<BrowserSnapshot & {
        status: 'ok' | 'NEED_HUMAN';
    }>;
    private performAction;
    act(input: {
        pageId: string;
        action: BrowserAction;
        ref?: string;
        value?: string;
        key?: string;
        deltaY?: number;
        ms?: number;
        maxChars?: number;
    }): Promise<BrowserActResult>;
    screenshot(pageId: string, fullPage?: boolean): Promise<BrowserScreenshotResult>;
    private closePageInternal;
    close(pageId?: string): Promise<{
        closed: boolean;
        pageId?: string;
        pagesClosed: number;
        remainingPages: number;
    }>;
    private closeAllUnsafe;
    closeAll(): Promise<{
        closed: boolean;
        pagesClosed: number;
        remainingPages: number;
    }>;
    getState(): BrowserState;
    dispose(): Promise<void>;
}
export interface BrowserToolDeps {
    manager: BrowserManager;
    spillOptions?: SpillOptions;
}
export declare function createBrowserTools(deps: BrowserToolDeps): ToolDefinitionLike[];
export interface BrowserPluginRuntime {
    config: {
        dataDir?: string;
        workspaceRoot?: string;
        toolOutput?: {
            tmpDir?: string;
            maxBytes?: number;
            maxLines?: number;
        };
        browser?: BrowserManagerOptions;
    };
    registerTools?: (tools: ToolDefinitionLike[]) => void;
    addDisposer?: (fn: () => void | Promise<void>) => void;
}
export declare function applyBrowser(ctx: any, runtime: BrowserPluginRuntime): BrowserManager;
export declare const __private: {
    REF_PATTERN: RegExp;
    resolveOptions: typeof resolveOptions;
};
export {};
//# sourceMappingURL=core-browser.d.ts.map