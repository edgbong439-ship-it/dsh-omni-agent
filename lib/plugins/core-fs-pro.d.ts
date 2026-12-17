import type { ContextLike, ToolDefinitionLike, ToolExecutionLike } from '../shared/tool.js';
import type { RuntimeLike } from '../shared/runtime-types.js';
export interface EditHunk {
    target: string;
    replace: string;
    replaceAll?: boolean;
}
export interface FileEdit {
    path: string;
    createContent?: string;
    overwrite?: boolean;
    hunks?: EditHunk[];
}
export interface EditDiffSummary {
    path: string;
    hunksApplied: number;
    replacements: number;
    bytesBefore: number;
    bytesAfter: number;
}
export interface ApplyEditsResult {
    dryRun: boolean;
    appliedFiles: string[];
    diffSummary: EditDiffSummary[];
    wouldApplyFiles?: string[];
}
export interface ApplyEditsOptions {
    workspaceRoot: string;
    allowedRoots: string[];
    dryRun?: boolean;
    /** Test seam invoked after each file rename; throwing triggers rollback. */
    onAfterCommitFile?: (targetPath: string, index: number) => void | Promise<void>;
}
export declare class EditError extends Error {
    readonly code: string;
    readonly details?: Record<string, unknown>;
    constructor(code: string, message: string, details?: Record<string, unknown>);
}
/**
 * Validate and apply a batch of file edits. All edits are validated in memory
 * before anything is written; a failure while committing triggers rollback.
 */
export declare function applyEdits(edits: FileEdit[], options: ApplyEditsOptions): Promise<ApplyEditsResult>;
export type OutlineSymbolKind = 'class' | 'function' | 'method' | 'interface' | 'heading' | 'property';
export interface OutlineSymbol {
    name: string;
    kind: OutlineSymbolKind;
    startLine: number;
    endLine: number;
}
export interface FileOutline {
    path: string;
    symbols: OutlineSymbol[];
}
export declare function outlineContent(content: string, filePath: string): OutlineSymbol[];
export interface QuickOutlineOptions {
    workspaceRoot: string;
    allowedRoots: string[];
    maxFiles?: number;
    maxFileBytes?: number;
}
export declare function outlinePaths(paths: string[], options: QuickOutlineOptions): Promise<FileOutline[]>;
export interface MediaInfoOptions {
    workspaceRoot: string;
    allowedRoots: string[];
    pageStart?: number;
    pageEnd?: number;
    maxChars?: number;
    includePreview?: boolean;
    tmpDir?: string;
    maxPreviewBytes?: number;
}
export interface PdfMediaInfo {
    type: 'pdf';
    format: 'pdf';
    path: string;
    sizeBytes: number;
    totalPages: number;
    startPage: number;
    endPage: number;
    pagesReturned: number;
    text: string;
    truncated: boolean;
    maxChars: number;
    fullTextPath: string | null;
}
export interface ImageMediaInfo {
    type: 'image';
    format: 'png' | 'jpeg' | 'gif' | 'webp';
    path: string;
    sizeBytes: number;
    width: number;
    height: number;
    previewMime?: string;
    previewBase64?: string;
}
export type MediaInfo = PdfMediaInfo | ImageMediaInfo;
export declare function parseImageDimensions(buf: Buffer): {
    format: ImageMediaInfo['format'];
    width: number;
    height: number;
} | null;
export declare function readMediaInfo(filePath: string, options: MediaInfoOptions): Promise<MediaInfo>;
export interface FsProToolDeps {
    workspaceRoot: string;
    allowedRoots: string[];
    spillDir: string;
    maxToolOutputBytes: number;
    maxToolOutputLines: number;
    resolveRoots?: (exec?: ToolExecutionLike) => {
        workspaceRoot: string;
        allowedRoots: string[];
    };
}
export declare function createFsProTools(deps: FsProToolDeps): ToolDefinitionLike[];
export declare function applyFsPro(ctx: ContextLike, runtime: RuntimeLike): ToolDefinitionLike[];
//# sourceMappingURL=core-fs-pro.d.ts.map