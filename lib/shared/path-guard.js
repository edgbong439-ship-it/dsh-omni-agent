import fs from 'node:fs';
import path from 'node:path';
/** Thrown when a resolved target escapes every allowed root. */
export class PathEscapeError extends Error {
    code = 'PATH_ESCAPE';
    target;
    roots;
    constructor(target, roots) {
        super(`Path "${target}" is outside allowed roots: ${roots.join(', ')}`);
        this.name = 'PathEscapeError';
        this.target = target;
        this.roots = roots;
    }
}
function readLinkSafe(current) {
    try {
        const stat = fs.lstatSync(current);
        if (!stat.isSymbolicLink())
            return undefined;
        const link = fs.readlinkSync(current);
        return path.resolve(path.dirname(current), link);
    }
    catch {
        return undefined;
    }
}
/**
 * Resolve a path to its physical location, walking up to the nearest existing
 * ancestor when the final components do not exist. Broken symlinks are
 * followed link-by-link so writes cannot escape through them.
 */
export function canonicalPath(targetPath) {
    const absolute = path.resolve(targetPath);
    const tail = [];
    let current = absolute;
    for (let depth = 0; depth < 128; depth++) {
        try {
            const real = fs.realpathSync.native(current);
            return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
        }
        catch (error) {
            if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR')
                throw error;
            const linkTarget = readLinkSafe(current);
            if (linkTarget !== undefined) {
                const joined = tail.length > 0 ? path.join(linkTarget, ...tail.reverse()) : linkTarget;
                return canonicalPath(joined);
            }
            const parent = path.dirname(current);
            if (parent === current)
                return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
            tail.push(path.basename(current));
            current = parent;
        }
    }
    throw new Error(`Too many symbolic-link levels while resolving ${targetPath}`);
}
export function isWithin(child, root) {
    const relative = path.relative(root, child);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
/** Assert that a target (existing or not) resolves inside at least one allowed root. */
export function assertWithinRoots(targetPath, allowedRoots) {
    if (typeof targetPath !== 'string' || targetPath.trim() === '')
        throw new TypeError('targetPath must be a non-empty string');
    if (!Array.isArray(allowedRoots) || allowedRoots.length === 0)
        throw new TypeError('allowedRoots must contain at least one root');
    const target = canonicalPath(targetPath);
    const roots = allowedRoots.map((root) => canonicalPath(root));
    if (!roots.some((root) => isWithin(target, root)))
        throw new PathEscapeError(targetPath, allowedRoots);
    return target;
}
const SENSITIVE_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker']);
const SENSITIVE_FILES = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', '.netrc', '.npmrc', '.pypirc']);
/** Extra write guard for credential material, `.git/config`, and OS system trees. */
export function assertSafeForWrite(targetPath, allowedRoots) {
    const target = assertWithinRoots(targetPath, allowedRoots);
    const normalized = target.replace(/\\/g, '/').toLowerCase();
    const segments = normalized.split('/').filter(Boolean);
    if (segments.some((segment) => SENSITIVE_SEGMENTS.has(segment))) {
        throw new PathEscapeError(`${target} (sensitive credential directory)`, allowedRoots);
    }
    const base = segments[segments.length - 1] ?? '';
    if (SENSITIVE_FILES.has(base))
        throw new PathEscapeError(`${target} (sensitive credential file)`, allowedRoots);
    for (let i = 0; i < segments.length - 1; i++) {
        if (segments[i] === '.git' && segments[i + 1] === 'config') {
            throw new PathEscapeError(`${target} (.git/config is protected)`, allowedRoots);
        }
    }
    const systemPrefixes = process.platform === 'win32'
        ? ['/windows/system32/', '/windows/syswow64/', '/windows/system/', '/program files/', '/program files (x86)/', '/boot/']
        : ['/etc/', '/usr/bin/', '/usr/sbin/', '/bin/', '/sbin/', '/boot/', '/dev/', '/proc/', '/sys/'];
    if (process.platform !== 'win32' && ['/etc', '/usr', '/bin', '/sbin', '/boot', '/dev', '/proc', '/sys'].includes(normalized)) {
        throw new PathEscapeError(`${target} (OS system location)`, allowedRoots);
    }
    if (systemPrefixes.some((prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix) || normalized.includes(prefix))) {
        throw new PathEscapeError(`${target} (OS system location)`, allowedRoots);
    }
    return target;
}
//# sourceMappingURL=path-guard.js.map