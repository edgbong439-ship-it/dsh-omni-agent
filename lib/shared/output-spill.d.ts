export interface SpillOptions {
    /** Byte threshold above which output is spilled. Default 8192. */
    maxBytes?: number;
    /** Line threshold above which output is spilled. Default 200. */
    maxLines?: number;
    /** Directory for full-output log files. Defaults to the OS temp directory. */
    tmpDir?: string;
    /** Number of leading/trailing lines preserved in the summary. Default 40 each. */
    headLines?: number;
    tailLines?: number;
}
export interface SpillResult {
    spilled: boolean;
    /** Original output when not spilled; a bounded head+tail summary when spilled. */
    summary: string;
    fullOutputPath?: string;
    bytes: number;
    lines: number;
    omittedLines: number;
}
export declare const DEFAULT_MAX_OUTPUT_BYTES = 8192;
export declare const DEFAULT_MAX_OUTPUT_LINES = 200;
/**
 * Preserve small tool output verbatim. Over-limit output is written in full to
 * a spill file and replaced with a compact head + path + tail summary.
 */
export declare function spillIfNeeded(raw: string, options?: SpillOptions): Promise<SpillResult>;
//# sourceMappingURL=output-spill.d.ts.map