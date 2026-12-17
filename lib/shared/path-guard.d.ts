/** Thrown when a resolved target escapes every allowed root. */
export declare class PathEscapeError extends Error {
    readonly code = "PATH_ESCAPE";
    readonly target: string;
    readonly roots: readonly string[];
    constructor(target: string, roots: readonly string[]);
}
/**
 * Resolve a path to its physical location, walking up to the nearest existing
 * ancestor when the final components do not exist. Broken symlinks are
 * followed link-by-link so writes cannot escape through them.
 */
export declare function canonicalPath(targetPath: string): string;
export declare function isWithin(child: string, root: string): boolean;
/** Assert that a target (existing or not) resolves inside at least one allowed root. */
export declare function assertWithinRoots(targetPath: string, allowedRoots: readonly string[]): string;
/** Extra write guard for credential material, `.git/config`, and OS system trees. */
export declare function assertSafeForWrite(targetPath: string, allowedRoots: readonly string[]): string;
//# sourceMappingURL=path-guard.d.ts.map