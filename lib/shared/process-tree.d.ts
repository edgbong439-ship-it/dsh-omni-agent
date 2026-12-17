/**
 * Kill a process and its descendants. On Windows this uses `taskkill /T /F`
 * (no console window); on POSIX it signals the detached process group and
 * falls back to the single PID.
 */
export declare function killProcessTree(pid: number): Promise<void>;
//# sourceMappingURL=process-tree.d.ts.map