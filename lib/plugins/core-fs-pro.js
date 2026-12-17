import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
// Import the library entry directly: pdf-parse 1.1.1's package root runs a
// debug-only fixture read whenever a bundler makes `module.parent` falsy.
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import { attachTools, makeTool, objectSchema } from '../shared/tool.js';
import { assertSafeForWrite, assertWithinRoots } from '../shared/path-guard.js';
import { spillIfNeeded } from '../shared/output-spill.js';
export class EditError extends Error {
    code;
    details;
    constructor(code, message, details) {
        super(message);
        this.name = 'EditError';
        this.code = code;
        this.details = details;
    }
}
function resolveEditPath(editPath, workspaceRoot, allowedRoots) {
    if (typeof editPath !== 'string' || editPath.trim() === '') {
        throw new EditError('INVALID_PATH', 'Edit path must be a non-empty string');
    }
    const absolute = path.isAbsolute(editPath) ? editPath : path.resolve(workspaceRoot, editPath);
    const canonical = assertWithinRoots(absolute, allowedRoots);
    assertSafeForWrite(canonical, allowedRoots);
    return canonical;
}
function countOccurrences(haystack, needle) {
    const positions = [];
    let from = 0;
    while (from <= haystack.length - needle.length) {
        const idx = haystack.indexOf(needle, from);
        if (idx < 0)
            break;
        positions.push(idx);
        from = idx + Math.max(1, needle.length);
    }
    return positions;
}
function applyOneHunk(file, hunk, hunkIndex) {
    if (typeof hunk.target !== 'string' || hunk.target.length === 0) {
        throw new EditError('HUNK_INVALID_TARGET', `Hunk ${hunkIndex} in ${file.absPath} has an empty target`, { path: file.absPath, hunkIndex });
    }
    if (typeof hunk.replace !== 'string') {
        throw new EditError('HUNK_INVALID_REPLACE', `Hunk ${hunkIndex} in ${file.absPath} has a non-string replace value`, { path: file.absPath, hunkIndex });
    }
    const positions = countOccurrences(file.current, hunk.target);
    if (positions.length === 0) {
        throw new EditError('HUNK_NOT_FOUND', `Target text not found in ${file.absPath} (hunk ${hunkIndex})`, {
            path: file.absPath, hunkIndex, targetPreview: hunk.target.slice(0, 120),
        });
    }
    if (positions.length > 1 && !hunk.replaceAll) {
        throw new EditError('HUNK_AMBIGUOUS', `Target text is ambiguous (${positions.length} matches) in ${file.absPath} (hunk ${hunkIndex}); add context or set replaceAll`, {
            path: file.absPath, hunkIndex, occurrences: positions.length, targetPreview: hunk.target.slice(0, 120),
        });
    }
    const count = hunk.replaceAll ? positions.length : 1;
    if (hunk.replaceAll) {
        file.current = file.current.split(hunk.target).join(hunk.replace);
    }
    else {
        const pos = positions[0];
        file.current = file.current.slice(0, pos) + hunk.replace + file.current.slice(pos + hunk.target.length);
    }
    file.hunksApplied += 1;
    file.replacements += count;
}
async function commitVirtualFiles(files, options) {
    const staged = [];
    const committed = [];
    try {
        for (const file of files) {
            await fsp.mkdir(path.dirname(file.absPath), { recursive: true });
            const tmpPath = path.join(path.dirname(file.absPath), `.omni-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
            await fsp.writeFile(tmpPath, file.current, 'utf8');
            staged.push({ file, tmpPath });
        }
        for (let index = 0; index < staged.length; index++) {
            const item = staged[index];
            try {
                await fsp.rename(item.tmpPath, item.file.absPath);
            }
            catch (error) {
                if (error?.code === 'EEXIST' || error?.code === 'EPERM') {
                    await fsp.copyFile(item.tmpPath, item.file.absPath);
                    await fsp.rm(item.tmpPath, { force: true });
                }
                else {
                    throw error;
                }
            }
            committed.push(item.file);
            if (options.onAfterCommitFile)
                await options.onAfterCommitFile(item.file.absPath, index);
        }
    }
    catch (error) {
        // Best-effort restoration of already committed files.
        let rollbackOk = true;
        for (const file of committed.reverse()) {
            try {
                if (file.existed && file.original !== null) {
                    const rollbackTmp = path.join(path.dirname(file.absPath), `.omni-rollback-${process.pid}-${randomBytes(4).toString('hex')}`);
                    await fsp.writeFile(rollbackTmp, file.original, 'utf8');
                    await fsp.rename(rollbackTmp, file.absPath);
                }
                else {
                    await fsp.rm(file.absPath, { force: true });
                }
            }
            catch {
                rollbackOk = false;
            }
        }
        for (const item of staged) {
            await fsp.rm(item.tmpPath, { force: true }).catch(() => { });
        }
        throw new EditError('APPLY_FAILED', `Failed to apply edits: ${error?.message ?? String(error)}; rollback ${rollbackOk ? 'succeeded' : 'incomplete'}`, {
            cause: error?.message ?? String(error), rollbackOk,
        });
    }
}
/**
 * Validate and apply a batch of file edits. All edits are validated in memory
 * before anything is written; a failure while committing triggers rollback.
 */
export async function applyEdits(edits, options) {
    if (!Array.isArray(edits) || edits.length === 0) {
        throw new EditError('NO_EDITS', 'edits must be a non-empty array');
    }
    const workspaceRoot = path.resolve(options.workspaceRoot);
    const virtual = new Map();
    for (let editIndex = 0; editIndex < edits.length; editIndex++) {
        const edit = edits[editIndex];
        if (!edit || typeof edit.path !== 'string')
            throw new EditError('INVALID_EDIT', `Edit ${editIndex} is missing a path`);
        const absPath = resolveEditPath(edit.path, workspaceRoot, options.allowedRoots);
        let file = virtual.get(absPath);
        if (!file) {
            let existed = false;
            let original = null;
            try {
                const stat = await fsp.stat(absPath);
                if (stat.isDirectory())
                    throw new EditError('IS_DIRECTORY', `Edit target is a directory: ${absPath}`);
                existed = true;
                original = await fsp.readFile(absPath, 'utf8');
            }
            catch (error) {
                if (error instanceof EditError)
                    throw error;
                if (error?.code !== 'ENOENT')
                    throw error;
            }
            file = {
                absPath,
                existed,
                original,
                current: original ?? '',
                bytesBefore: original === null ? 0 : Buffer.byteLength(original, 'utf8'),
                hunksApplied: 0,
                replacements: 0,
            };
            virtual.set(absPath, file);
        }
        const hasCreate = typeof edit.createContent === 'string';
        const hasHunks = Array.isArray(edit.hunks) && edit.hunks.length > 0;
        if (hasCreate && hasHunks)
            throw new EditError('INVALID_EDIT', `Edit ${editIndex} for ${absPath} specifies both createContent and hunks`, { path: absPath });
        if (!hasCreate && !hasHunks)
            throw new EditError('INVALID_EDIT', `Edit ${editIndex} for ${absPath} specifies neither createContent nor hunks`, { path: absPath });
        if (hasCreate) {
            if (file.existed && edit.overwrite !== true) {
                throw new EditError('FILE_EXISTS', `File already exists (set overwrite:true to replace): ${absPath}`, { path: absPath });
            }
            // An overwrite replaces whatever earlier edits in this same batch produced.
            file.current = edit.createContent;
        }
        else {
            if (!file.existed && file.original === null && file.current === '') {
                throw new EditError('FILE_NOT_FOUND', `Cannot apply hunks to a missing file: ${absPath}`, { path: absPath });
            }
            const hunks = edit.hunks;
            for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex++) {
                applyOneHunk(file, hunks[hunkIndex], hunkIndex);
            }
        }
    }
    const files = [...virtual.values()];
    const diffSummary = files.map((file) => ({
        path: file.absPath,
        hunksApplied: file.hunksApplied,
        replacements: file.replacements,
        bytesBefore: file.bytesBefore,
        bytesAfter: Buffer.byteLength(file.current, 'utf8'),
    }));
    if (options.dryRun) {
        return {
            dryRun: true,
            appliedFiles: [],
            wouldApplyFiles: files.map((file) => file.absPath),
            diffSummary,
        };
    }
    await commitVirtualFiles(files, options);
    return {
        dryRun: false,
        appliedFiles: files.map((file) => file.absPath),
        diffSummary,
    };
}
/** Remove comments and string contents while preserving line count and braces. */
function cleanLines(lines, ext) {
    const state = { blockComment: false, template: false };
    return lines.map((line) => cleanLine(line, ext, state));
}
function cleanLine(line, ext, state) {
    const hashComment = ext === 'py';
    let out = '';
    let quote = state.template ? '`' : null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        const next = line[i + 1];
        if (state.blockComment) {
            if (ch === '*' && next === '/') {
                state.blockComment = false;
                i++;
                out += '  ';
            }
            else {
                out += ' ';
            }
            continue;
        }
        if (quote) {
            if (ch === '\\') {
                out += '  ';
                i++;
                continue;
            }
            if (ch === quote) {
                quote = null;
                if (quote === '`')
                    state.template = false;
                out += ch;
                continue;
            }
            out += ' ';
            continue;
        }
        if (ch === '/' && next === '/')
            break;
        if (hashComment && ch === '#')
            break;
        if (ch === '/' && next === '*') {
            state.blockComment = true;
            out += '  ';
            i++;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            if (ch === '`')
                state.template = true;
            out += ch;
            continue;
        }
        out += ch;
    }
    return out;
}
function countBraces(text) {
    let opens = 0;
    let closes = 0;
    for (const ch of text) {
        if (ch === '{')
            opens++;
        else if (ch === '}')
            closes++;
    }
    return { opens, closes };
}
const CONTROL_WORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'else', 'do', 'try', 'finally']);
function pushSymbol(active, symbols, partial, depthBefore, openedThisLine, startIndex) {
    const record = { ...partial, endLine: partial.startLine, targetDepth: depthBefore, awaitingBrace: !openedThisLine, startIndex };
    active.push(record);
    symbols.push(record);
}
function braceLanguageOutline(lines, ext) {
    const cleaned = cleanLines(lines, ext);
    const symbols = [];
    const active = [];
    let depth = 0;
    const isGo = ext === 'go';
    const closeResolved = (lineNo) => {
        for (let i = active.length - 1; i >= 0; i--) {
            const sym = active[i];
            if (!sym.awaitingBrace && depth === sym.targetDepth) {
                sym.endLine = lineNo;
                active.splice(i, 1);
            }
        }
    };
    for (let idx = 0; idx < cleaned.length; idx++) {
        const lineNo = idx + 1;
        const text = cleaned[idx];
        const depthBefore = depth;
        // Pending declarations that never opened a block are single-line declarations.
        for (let i = active.length - 1; i >= 0; i--) {
            const sym = active[i];
            if (sym.awaitingBrace && (lineNo - sym.startLine > 4 || /;\s*$/.test(text))) {
                sym.endLine = sym.startLine;
                active.splice(i, 1);
            }
        }
        const directParent = [...active].reverse().find((sym) => !sym.awaitingBrace && (sym.kind === 'class' || sym.kind === 'interface') && depthBefore === sym.targetDepth + 1);
        let matchedClass = false;
        let classBody = '';
        let classMatch = null;
        if (isGo) {
            classMatch = text.match(/^\s*type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/);
            if (classMatch) {
                matchedClass = true;
                classBody = classMatch[2];
            }
        }
        else {
            classMatch = text.match(/^\s*(?:(?:export|default|abstract|public|private|protected|static|final|sealed|declare|internal)\s+)*(class|interface)\s+([A-Za-z_$][\w$]*)/);
            if (classMatch) {
                matchedClass = true;
                classBody = classMatch[1];
            }
        }
        if (matchedClass && classMatch) {
            const kind = classBody === 'interface' ? 'interface' : 'class';
            const name = isGo ? classMatch[1] : classMatch[2];
            if (depthBefore === 0) {
                const opened = text.includes('{');
                pushSymbol(active, symbols, { name, kind, startLine: lineNo }, depthBefore, opened, idx);
            }
        }
        else if (isGo) {
            if (depthBefore === 0) {
                const fn = text.match(/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/);
                if (fn) {
                    const kind = /^\s*func\s+\(/.test(text) ? 'method' : 'function';
                    pushSymbol(active, symbols, { name: fn[1], kind, startLine: lineNo }, depthBefore, text.includes('{'), idx);
                }
            }
        }
        else if (depthBefore === 0) {
            const fn = text.match(/^\s*(?:(?:export|default|declare|async)\s+)*function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/);
            if (fn) {
                pushSymbol(active, symbols, { name: fn[1], kind: 'function', startLine: lineNo }, depthBefore, text.includes('{'), idx);
            }
            else {
                const arrowBlock = text.match(/^\s*(?:(?:export|declare)\s+)*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>\s*\{/);
                const arrowExpr = text.match(/^\s*(?:(?:export|declare)\s+)*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>\s*(?!\{)/);
                const fnExpr = text.match(/^\s*(?:(?:export|declare)\s+)*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?function\b/);
                if (arrowBlock || fnExpr) {
                    const name = (arrowBlock?.[1] ?? fnExpr?.[1]);
                    pushSymbol(active, symbols, { name, kind: 'function', startLine: lineNo }, depthBefore, text.includes('{'), idx);
                }
                else if (arrowExpr) {
                    symbols.push({ name: arrowExpr[1], kind: 'function', startLine: lineNo, endLine: lineNo });
                }
            }
        }
        else if (directParent) {
            // Methods / arrow fields directly inside a class body.
            const method = text.match(/^\s*(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set|declare|final|synchronized|native)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::[^{;]+)?\{/);
            const fieldArrow = text.match(/^\s*(?:(?:public|private|protected|static|readonly|override|declare)\s+)*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/);
            let name = method && !CONTROL_WORDS.has(method[1]) ? method[1] : fieldArrow?.[1];
            if (name) {
                pushSymbol(active, symbols, { name, kind: 'method', startLine: lineNo }, depthBefore, text.includes('{'), idx);
            }
            else if (ext === 'java') {
                const ctor = text.match(/^\s*(?:(?:public|private|protected)\s+)*([A-Z][A-Za-z0-9_$]*)\s*\([^;]*\)\s*(?:throws\s+[^{]+)?\{/);
                const javaMethod = text.match(/^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default|strictfp)\s+)*(?:<[^>]+>\s*)?(?:[A-Za-z_$][\w$<>\[\],.?]*\s+)+([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?:throws\s+[^{]+)?\{/);
                name = javaMethod?.[1] ?? ctor?.[1];
                if (name)
                    pushSymbol(active, symbols, { name, kind: 'method', startLine: lineNo }, depthBefore, true, idx);
            }
        }
        const { opens, closes } = countBraces(text);
        depth = Math.max(0, depth + opens - closes);
        // Activate pending declarations once their opening brace appears.
        for (const sym of active) {
            if (sym.awaitingBrace && text.includes('{') && lineNo > sym.startLine) {
                sym.awaitingBrace = false;
                sym.targetDepth = depthBefore;
            }
            else if (sym.awaitingBrace && lineNo === sym.startLine && text.includes('{')) {
                sym.awaitingBrace = false;
            }
        }
        closeResolved(lineNo);
    }
    for (const sym of active) {
        if (sym.awaitingBrace)
            sym.endLine = sym.startLine;
    }
    return symbols.map(({ name, kind, startLine, endLine }) => ({ name, kind, startLine, endLine }));
}
function pythonOutline(lines) {
    const defs = [];
    const indentOf = (line) => {
        let width = 0;
        for (const ch of line) {
            if (ch === ' ')
                width++;
            else if (ch === '\t')
                width += 4;
            else
                break;
        }
        return width;
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const indent = indentOf(line);
        const cls = line.match(/^\s*class\s+([A-Za-z_]\w*)/);
        const fn = line.match(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
        if (cls)
            defs.push({ name: cls[1], kind: 'class', indent, startLine: i + 1, endLine: i + 1 });
        else if (fn)
            defs.push({ name: fn[1], kind: 'function', indent, startLine: i + 1, endLine: i + 1 });
    }
    for (const def of defs) {
        let lastContent = def.startLine;
        for (let j = def.startLine; j < lines.length; j++) {
            const line = lines[j];
            if (line.trim() === '' || line.trim().startsWith('#'))
                continue;
            const indent = indentOf(line);
            if (indent <= def.indent)
                break;
            lastContent = j + 1;
            // A one-line body on the declaration itself is covered by startLine.
            void indent;
        }
        def.endLine = Math.max(def.startLine, lastContent);
    }
    const classes = defs.filter((d) => d.kind === 'class');
    return defs.map((def) => {
        let kind = def.kind;
        if (def.kind === 'function') {
            const enclosing = classes.filter((c) => c.startLine < def.startLine && c.endLine >= def.endLine && def.indent > c.indent)
                .sort((a, b) => b.indent - a.indent)[0];
            if (enclosing) {
                const nestedDefs = defs.filter((d) => d.kind === 'function' && d.startLine > enclosing.startLine && d.endLine <= enclosing.endLine && d.indent > enclosing.indent);
                const minIndent = Math.min(...nestedDefs.map((d) => d.indent));
                if (def.indent === minIndent)
                    kind = 'method';
            }
        }
        return { name: def.name, kind, startLine: def.startLine, endLine: def.endLine };
    });
}
function markdownOutline(lines) {
    const headings = [];
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
        if (m)
            headings.push({ name: m[2].trim(), level: m[1].length, startLine: i + 1, endLine: i + 1 });
    }
    for (let i = 0; i < headings.length; i++) {
        const h = headings[i];
        let end = lines.length;
        for (let j = i + 1; j < headings.length; j++) {
            if (headings[j].level <= h.level) {
                end = headings[j].startLine - 1;
                break;
            }
        }
        h.endLine = end;
    }
    return headings.map(({ name, startLine, endLine }) => ({ name, kind: 'heading', startLine, endLine }));
}
function jsonOutline(content) {
    let parsed;
    try {
        parsed = JSON.parse(content);
    }
    catch {
        return [];
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
        return [];
    let inString = false;
    let escape = false;
    let depth = 0;
    let line = 1;
    const keys = [];
    for (let i = 0; i < content.length; i++) {
        const ch = content[i];
        if (ch === '\n') {
            if (!inString)
                line++;
            continue;
        }
        if (inString) {
            if (escape) {
                escape = false;
                continue;
            }
            if (ch === '\\') {
                escape = true;
                continue;
            }
            if (ch === '"') {
                inString = false;
                // Determine whether this string was a top-level key.
                if (depth === 1) {
                    let j = i + 1;
                    while (j < content.length && /\s/.test(content[j]))
                        j++;
                    if (content[j] === ':') {
                        // Re-scan backwards from the opening quote is awkward; capture at opening below.
                    }
                }
            }
            continue;
        }
        if (ch === '"') {
            // Parse full string token.
            let j = i + 1;
            let esc = false;
            let closed = false;
            for (; j < content.length; j++) {
                if (esc) {
                    esc = false;
                    continue;
                }
                if (content[j] === '\\') {
                    esc = true;
                    continue;
                }
                if (content[j] === '"') {
                    closed = true;
                    break;
                }
            }
            if (closed) {
                let k = j + 1;
                while (k < content.length && /\s/.test(content[k])) {
                    if (content[k] === '\n')
                        line++;
                    k++;
                }
                const isKey = depth === 1 && content[k] === ':';
                if (isKey) {
                    try {
                        const raw = content.slice(i, j + 1);
                        keys.push({ name: String(JSON.parse(raw)), line });
                    }
                    catch { /* ignore malformed */ }
                }
                // Advance main loop past the string; newlines inside string literal still count if pretty (rare).
                line += (content.slice(i, j + 1).match(/\n/g) ?? []).length;
                i = j;
                continue;
            }
        }
        if (ch === '{' || ch === '[')
            depth++;
        else if (ch === '}' || ch === ']')
            depth--;
    }
    if (keys.length === 0)
        return [];
    const lastContentLine = content.split(/\r?\n/).length;
    return keys.map((key, i) => ({
        name: key.name,
        kind: 'property',
        startLine: key.line,
        endLine: i + 1 < keys.length ? Math.max(key.line, keys[i + 1].line - 1) : lastContentLine,
    }));
}
export function outlineContent(content, filePath) {
    const ext = path.extname(filePath).toLowerCase().replace(/^\./, '');
    const lines = content.split(/\r?\n/);
    if (ext === 'py')
        return pythonOutline(lines);
    if (ext === 'md' || ext === 'markdown')
        return markdownOutline(lines);
    if (ext === 'json')
        return jsonOutline(content);
    if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'java', 'cs', 'go'].includes(ext))
        return braceLanguageOutline(lines, ext);
    return [];
}
export async function outlinePaths(paths, options) {
    if (!Array.isArray(paths) || paths.length === 0)
        throw new Error('paths must be a non-empty array');
    const maxFiles = options.maxFiles ?? 100;
    if (paths.length > maxFiles)
        throw new Error(`Too many files requested (${paths.length}); maximum is ${maxFiles}`);
    const maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024;
    const results = [];
    for (const input of paths) {
        const candidate = path.isAbsolute(input) ? input : path.resolve(options.workspaceRoot, input);
        const real = assertWithinRoots(candidate, options.allowedRoots);
        const stat = await fsp.stat(real);
        if (!stat.isFile())
            throw new Error(`Not a file: ${input}`);
        if (stat.size > maxFileBytes)
            throw new Error(`File too large for outline (${stat.size} bytes, limit ${maxFileBytes}): ${input}`);
        const content = await fsp.readFile(real, 'utf8');
        results.push({ path: real, symbols: outlineContent(content, real) });
    }
    return results;
}
function readUInt24LE(buf, offset) {
    return buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16);
}
export function parseImageDimensions(buf) {
    if (buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf.length >= 10 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) {
        return { format: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (buf.length >= 16 && buf.subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))) {
        let pos = 2;
        while (pos + 4 <= buf.length) {
            if (buf[pos] !== 0xff) {
                pos++;
                continue;
            }
            while (pos < buf.length && buf[pos] === 0xff)
                pos++;
            const marker = buf[pos];
            pos++;
            if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7))
                continue;
            if (marker === 0xd9 || marker === 0xda)
                break;
            if (pos + 2 > buf.length)
                break;
            const length = buf.readUInt16BE(pos);
            if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
                if (pos + 7 <= buf.length) {
                    const height = buf.readUInt16BE(pos + 3);
                    const width = buf.readUInt16BE(pos + 5);
                    return { format: 'jpeg', width, height };
                }
                break;
            }
            if (length < 2)
                break;
            pos += length;
        }
        return null;
    }
    if (buf.length >= 30 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
        const fourcc = buf.subarray(12, 16).toString('ascii');
        if (fourcc === 'VP8X') {
            return { format: 'webp', width: 1 + readUInt24LE(buf, 24), height: 1 + readUInt24LE(buf, 27) };
        }
        if (fourcc === 'VP8 ' && buf.length >= 30) {
            return { format: 'webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
        }
        if (fourcc === 'VP8L' && buf.length >= 25) {
            return { format: 'webp', width: 1 + ((((buf[22] & 0x3f) << 8) | buf[21])), height: 1 + ((((buf[24] & 0x0f) << 10) | (buf[23] << 2) | ((buf[22] & 0xc0) >> 6))) };
        }
    }
    return null;
}
async function readPdfInfo(filePath, sizeBytes, options) {
    const maxChars = Math.max(100, Math.min(200000, Math.floor(options.maxChars ?? 6000)));
    const requestedStart = options.pageStart ?? 1;
    const requestedEnd = options.pageEnd;
    if (!Number.isInteger(requestedStart) || requestedStart < 1)
        throw new Error('pageStart must be a positive integer');
    if (requestedEnd !== undefined && (!Number.isInteger(requestedEnd) || requestedEnd < requestedStart))
        throw new Error('pageEnd must be an integer greater than or equal to pageStart');
    const buffer = await fsp.readFile(filePath);
    const pages = [];
    let result;
    try {
        // pdf.js v1.10 mishandles pooled Node Buffers; pass a standalone Uint8Array copy.
        result = await pdfParse(new Uint8Array(buffer), {
            max: requestedEnd,
            pagerender: async (pageData) => {
                const textContent = await pageData.getTextContent();
                const pageText = (textContent.items ?? []).map((item) => item.str ?? '').join(' ').replace(/\s+/g, ' ').trim();
                pages.push(pageText);
                return pageText;
            },
        });
    }
    catch (error) {
        throw new Error(`Failed to parse PDF ${filePath}: ${error?.message ?? String(error)}`);
    }
    const totalPages = Math.max(result.numpages || pages.length, pages.length);
    const startPage = requestedStart;
    const endPage = Math.min(requestedEnd ?? totalPages, totalPages);
    const selected = startPage <= endPage ? pages.slice(startPage - 1, endPage) : [];
    const fullText = selected.join('\n');
    let text = fullText;
    let truncated = false;
    let fullTextPath = null;
    if (fullText.length > maxChars) {
        truncated = true;
        const tmpDir = path.resolve(options.tmpDir ?? path.join(path.dirname(filePath), '.dsh-omni-spill'));
        await fsp.mkdir(tmpDir, { recursive: true });
        fullTextPath = path.join(tmpDir, `media-${Date.now()}-${randomBytes(4).toString('hex')}.txt`);
        await fsp.writeFile(fullTextPath, fullText, 'utf8');
        text = `${fullText.slice(0, maxChars)}\n... [PDF text truncated at ${maxChars} chars of ${fullText.length}; full text: ${fullTextPath}] ...`;
    }
    return {
        type: 'pdf', format: 'pdf', path: filePath, sizeBytes, totalPages, startPage,
        endPage: Math.max(endPage, 0), pagesReturned: selected.length, text, truncated, maxChars, fullTextPath,
    };
}
export async function readMediaInfo(filePath, options) {
    const candidate = path.isAbsolute(filePath) ? filePath : path.resolve(options.workspaceRoot, filePath);
    const real = assertWithinRoots(candidate, options.allowedRoots);
    const stat = await fsp.stat(real);
    if (!stat.isFile())
        throw new Error(`Not a file: ${filePath}`);
    const ext = path.extname(real).toLowerCase();
    if (ext === '.pdf')
        return await readPdfInfo(real, stat.size, options);
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) {
        const buffer = await fsp.readFile(real);
        const dims = parseImageDimensions(buffer);
        if (!dims)
            throw new Error(`Unsupported or corrupt image file: ${filePath}`);
        const info = { type: 'image', format: dims.format, path: real, sizeBytes: stat.size, width: dims.width, height: dims.height };
        const previewLimit = options.maxPreviewBytes ?? 64 * 1024;
        if (options.includePreview && stat.size <= previewLimit) {
            const mime = dims.format === 'jpeg' ? 'image/jpeg' : dims.format === 'png' ? 'image/png' : dims.format === 'gif' ? 'image/gif' : 'image/webp';
            info.previewMime = mime;
            info.previewBase64 = `data:${mime};base64,${buffer.toString('base64')}`;
        }
        return info;
    }
    throw new Error(`UNSUPPORTED_MEDIA_TYPE: ${ext || '(no extension)'} is not a supported media file`);
}
function fsDepsFromRuntime(runtime) {
    return {
        workspaceRoot: runtime.config.workspaceRoot,
        allowedRoots: runtime.config.allowedRoots,
        spillDir: path.join(runtime.config.dataDir, 'spill'),
        maxToolOutputBytes: runtime.config.maxToolOutputBytes,
        maxToolOutputLines: runtime.config.maxToolOutputLines,
        resolveRoots: (exec) => runtime.adapter.resolveToolRoots(exec, runtime.config.workspaceRoot, runtime.config.allowedRoots),
    };
}
export function createFsProTools(deps) {
    const applyEditsTool = makeTool({
        name: 'apply_edits',
        description: 'Apply a batch of file edits atomically: each edit creates/overwrites a file (createContent) or applies exact target/replace hunks. All edits are validated before writing; dryRun previews changes; ambiguity or missing targets fail without partial writes; commit failures roll back.',
        parameters: objectSchema({
            edits: {
                type: 'array', minItems: 1,
                items: objectSchema({
                    path: { type: 'string', minLength: 1 },
                    createContent: { type: 'string' },
                    overwrite: { type: 'boolean' },
                    hunks: {
                        type: 'array', minItems: 1,
                        items: objectSchema({
                            target: { type: 'string', minLength: 1 },
                            replace: { type: 'string' },
                            replaceAll: { type: 'boolean' },
                        }, ['target', 'replace']),
                    },
                }, ['path']),
            },
            dryRun: { type: 'boolean' },
        }, ['edits']),
        execute: async (args, exec) => {
            const roots = deps.resolveRoots?.(exec) ?? deps;
            return await applyEdits(args.edits, {
                workspaceRoot: roots.workspaceRoot,
                allowedRoots: roots.allowedRoots,
                dryRun: args.dryRun === true,
            });
        },
    });
    const outlineTool = makeTool({
        name: 'quick_outline',
        description: 'Return symbol outlines (classes, functions, methods, interfaces, headings, JSON top-level keys) with line ranges for source files, without reading whole files into context. Supports TS/JS, Python, Java, C#, Go, Markdown and JSON. Oversized results spill to a file.',
        parameters: objectSchema({
            paths: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', minLength: 1 } },
        }, ['paths']),
        execute: async (args, exec) => {
            const roots = deps.resolveRoots?.(exec) ?? deps;
            const files = await outlinePaths(args.paths, { workspaceRoot: roots.workspaceRoot, allowedRoots: roots.allowedRoots });
            const payload = { spilled: false, files };
            const raw = JSON.stringify(payload, null, 2);
            const spill = await spillIfNeeded(raw, { tmpDir: deps.spillDir, maxBytes: deps.maxToolOutputBytes, maxLines: deps.maxToolOutputLines });
            if (!spill.spilled)
                return payload;
            return {
                spilled: true,
                fileCount: files.length,
                output: spill.summary,
                spilledPath: spill.fullOutputPath,
                bytes: spill.bytes,
                lines: spill.lines,
            };
        },
    });
    const mediaTool = makeTool({
        name: 'read_media_info',
        description: 'Read media metadata without returning raw binary: PDF page count and text for a 1-based page range (truncated at maxChars with full text spilled to a .txt file), or PNG/JPEG/GIF/WebP dimensions and byte size. Optional base64 preview for small images when includePreview is true.',
        parameters: objectSchema({
            path: { type: 'string', minLength: 1 },
            pageStart: { type: 'integer', minimum: 1 },
            pageEnd: { type: 'integer', minimum: 1 },
            maxChars: { type: 'integer', minimum: 100, maximum: 200000 },
            includePreview: { type: 'boolean' },
        }, ['path']),
        execute: async (args, exec) => {
            const roots = deps.resolveRoots?.(exec) ?? deps;
            const info = await readMediaInfo(args.path, {
                workspaceRoot: roots.workspaceRoot,
                allowedRoots: roots.allowedRoots,
                pageStart: args.pageStart,
                pageEnd: args.pageEnd,
                maxChars: args.maxChars,
                includePreview: args.includePreview,
                tmpDir: deps.spillDir,
            });
            const payload = { spilled: false, ...info };
            const raw = JSON.stringify(payload);
            const spill = await spillIfNeeded(raw, { tmpDir: deps.spillDir, maxBytes: deps.maxToolOutputBytes, maxLines: deps.maxToolOutputLines });
            if (!spill.spilled)
                return payload;
            return {
                spilled: true,
                type: info.type,
                format: info.format,
                path: info.path,
                output: spill.summary,
                spilledPath: spill.fullOutputPath,
                bytes: spill.bytes,
                lines: spill.lines,
            };
        },
    });
    return [applyEditsTool, outlineTool, mediaTool];
}
export function applyFsPro(ctx, runtime) {
    const tools = createFsProTools(fsDepsFromRuntime(runtime));
    attachTools(ctx, () => tools, runtime.toolDefinitions);
    return tools;
}
//# sourceMappingURL=core-fs-pro.js.map