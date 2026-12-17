import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { assertWithinRoots } from '../shared/path-guard.js';
import { addCleanup, attachTools, makeTool, objectSchema } from '../shared/tool.js';
export class SkillsError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'SkillsError';
        this.code = code;
    }
}
function normalizeScalar(text) {
    return text.replace(/\s+/g, ' ').trim();
}
function unquoteScalar(value) {
    const trimmed = value.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
        try {
            return JSON.parse(trimmed);
        }
        catch {
            return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n');
        }
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
        return trimmed.slice(1, -1).replace(/''/g, "'");
    }
    return trimmed.replace(/\s+#.*$/, '');
}
function stripIndent(lines, explicitIndent) {
    const nonBlank = lines.filter((line) => line.trim().length > 0);
    const minIndent = explicitIndent ?? Math.min(...nonBlank.map((line) => line.match(/^ */)?.[0].length ?? 0), Number.POSITIVE_INFINITY);
    const cut = Number.isFinite(minIndent) ? minIndent : 0;
    return lines.map((line) => line.slice(Math.min(cut, line.length)));
}
function parseBlockScalar(indicator, rawLines) {
    const folded = indicator.startsWith('>');
    const chomp = indicator.includes('-') ? 'strip' : indicator.includes('+') ? 'keep' : 'clip';
    const explicit = indicator.match(/[1-9]/)?.[0];
    const lines = stripIndent(rawLines, explicit ? Number(explicit) : undefined);
    let result;
    if (folded) {
        let out = '';
        for (const line of lines) {
            if (line.trim() === '') {
                out += '\n';
            }
            else if (out.length > 0 && !out.endsWith('\n')) {
                out += ` ${line}`;
            }
            else {
                out += line;
            }
        }
        result = out;
    }
    else {
        result = lines.join('\n');
    }
    if (chomp === 'strip')
        return result.replace(/\n+$/, '');
    if (chomp === 'clip')
        return `${result.replace(/\n+$/, '')}\n`;
    return result;
}
/**
 * Parse just the YAML frontmatter (name/description) of a SKILL.md document.
 * Supports plain, quoted, folded (`>`) and literal (`|`) scalars without
 * pulling in a YAML dependency.
 */
export function parseSkillFrontMatter(raw) {
    const text = raw.replace(/^\uFEFF/, '');
    const lines = text.split(/\r?\n/);
    if (lines.length === 0 || lines[0].trimEnd() !== '---')
        return {};
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trimEnd();
        if (line === '---' || line === '...') {
            end = i;
            break;
        }
    }
    if (end === -1)
        return {};
    const front = lines.slice(1, end);
    const attributes = {};
    let i = 0;
    while (i < front.length) {
        const line = front[i];
        const match = line.match(/^([A-Za-z0-9_-]+):(?:[ \t]+(.*)|[ \t]*)$/);
        if (!match) {
            i += 1;
            continue;
        }
        const key = match[1];
        const rest = (match[2] ?? '').trim();
        i += 1;
        const target = key === 'name' || key === 'description';
        if (/^[>|][+-]?[1-9]?$/.test(rest)) {
            const block = [];
            while (i < front.length) {
                const next = front[i];
                if (next.trim() !== '' && !/^[ \t]/.test(next))
                    break;
                block.push(next);
                i += 1;
            }
            // Remove trailing blank separator lines that belong outside the scalar.
            while (block.length > 0 && block[block.length - 1].trim() === '' && i < front.length)
                block.pop();
            if (target)
                attributes[key] = normalizeScalar(parseBlockScalar(rest, block));
            continue;
        }
        if (target) {
            let value = rest;
            if (!/^["']/.test(value)) {
                // Plain multiline scalar continuation.
                const continuation = [];
                while (i < front.length && /^[ \t]+\S/.test(front[i])) {
                    continuation.push(front[i].trim());
                    i += 1;
                }
                if (continuation.length > 0)
                    value = `${value} ${continuation.join(' ')}`;
                value = unquoteScalar(value);
            }
            else {
                value = unquoteScalar(value);
            }
            attributes[key] = normalizeScalar(value);
        }
        else {
            // Skip indented continuation lines of unrelated keys.
            while (i < front.length && (front[i].trim() === '' || /^[ \t]/.test(front[i])))
                i += 1;
        }
    }
    return {
        ...(attributes.name ? { name: attributes.name } : {}),
        ...(attributes.description !== undefined ? { description: attributes.description } : {}),
    };
}
export function isSafeSkillName(name) {
    if (typeof name !== 'string')
        return false;
    const trimmed = name.trim();
    if (trimmed.length === 0 || trimmed.length > 128)
        return false;
    if (trimmed !== name)
        return false;
    if (trimmed.startsWith('.') || trimmed.includes('..'))
        return false;
    if (/[\\/\0-\x1f<>:"|?*]/.test(trimmed))
        return false;
    return true;
}
const MAX_FRONTMATTER_BYTES = 65_536;
const MAX_SCRIPT_FILES = 200;
const MAX_SCAN_DEPTH = 5;
async function readHead(filePath, maxBytes) {
    const handle = await fs.open(filePath, 'r');
    try {
        const stats = await handle.stat();
        const length = Math.min(stats.size, maxBytes);
        const buffer = Buffer.alloc(length);
        if (length > 0)
            await handle.read(buffer, 0, length, 0);
        return buffer.toString('utf8');
    }
    finally {
        await handle.close();
    }
}
export function detectSearchProvider(env = process.env) {
    if (env.TAVILY_API_KEY?.trim())
        return 'tavily';
    if (env.SERPER_API_KEY?.trim())
        return 'serper';
    if (env.BRAVE_API_KEY?.trim())
        return 'brave';
    return 'duckduckgo';
}
function decodeHtmlEntities(value) {
    return value
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'");
}
function stripHtml(value) {
    return decodeHtmlEntities(value.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function decodeDuckDuckGoUrl(href) {
    const raw = decodeHtmlEntities(href).trim();
    let target = raw;
    if (raw.startsWith('//'))
        target = `https:${raw}`;
    try {
        const url = new URL(target, 'https://duckduckgo.com');
        if (url.hostname.endsWith('duckduckgo.com') && url.pathname.startsWith('/l/')) {
            const uddg = url.searchParams.get('uddg');
            if (uddg)
                return decodeURIComponent(uddg);
        }
        return url.toString();
    }
    catch {
        return raw;
    }
}
/** Lightweight parser for DuckDuckGo HTML and Lite result pages. */
export function parseDuckDuckGoHtml(html, maxResults = 5) {
    const cleaned = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
    const anchorRe = /<a\b([^>]*\bclass\s*=\s*["'][^"']*result(?:__a|-link)[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi;
    const matches = [];
    let match;
    while ((match = anchorRe.exec(cleaned)) !== null) {
        const attrs = match[1];
        const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
        if (!hrefMatch)
            continue;
        const href = decodeDuckDuckGoUrl(hrefMatch[1]);
        const title = stripHtml(match[2]);
        if (!title || !href)
            continue;
        matches.push({ index: match.index, end: anchorRe.lastIndex, href, title });
    }
    const results = [];
    const seen = new Set();
    for (let i = 0; i < matches.length && results.length < maxResults; i++) {
        const current = matches[i];
        const nextStart = i + 1 < matches.length ? matches[i + 1].index : cleaned.length;
        const segment = cleaned.slice(current.end, nextStart);
        const snippetMatch = segment.match(/<(?:a|div|td|span)\b[^>]*class\s*=\s*["'][^"']*result(?:__snippet|-snippet)[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|td|span)>/i);
        const snippet = snippetMatch ? stripHtml(snippetMatch[1]) : '';
        if (!/^https?:\/\//i.test(current.href))
            continue;
        if (seen.has(current.href))
            continue;
        seen.add(current.href);
        results.push({ title: current.title, url: current.href, snippet });
    }
    return results;
}
function filterByDomain(results, domain) {
    if (!domain)
        return results;
    const normalized = domain.toLowerCase().replace(/^\.+/, '');
    return results.filter((item) => {
        try {
            const host = new URL(item.url).hostname.toLowerCase();
            return host === normalized || host.endsWith(`.${normalized}`);
        }
        catch {
            return false;
        }
    });
}
function clampMaxResults(value) {
    if (value === undefined)
        return 5;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
        throw new SkillsError('INVALID_ARGS', 'maxResults must be a positive number');
    }
    return Math.min(20, Math.floor(value));
}
function validateDomain(domain) {
    if (domain === undefined)
        return undefined;
    if (typeof domain !== 'string' || !domain.trim())
        throw new SkillsError('INVALID_ARGS', 'domain must be a non-empty hostname');
    const normalized = domain.trim().toLowerCase().replace(/^\.+/, '');
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(normalized)) {
        throw new SkillsError('INVALID_ARGS', 'domain must be a valid hostname such as example.com');
    }
    return normalized;
}
export class SkillsManager {
    workspaceRoot;
    skillsDirs;
    env;
    fetchImpl;
    timeoutMs;
    now;
    constructor(options) {
        this.workspaceRoot = path.resolve(options.workspaceRoot);
        const configured = options.skillsDirs && options.skillsDirs.length > 0
            ? options.skillsDirs.map((dir) => path.isAbsolute(dir) ? path.resolve(dir) : path.resolve(this.workspaceRoot, dir))
            : [path.join(os.homedir(), '.dsh', 'skills'), path.join(this.workspaceRoot, '.dsh', 'skills')];
        this.skillsDirs = [...new Set(configured)];
        this.env = options.env ?? process.env;
        this.fetchImpl = options.fetchImpl;
        this.timeoutMs = Math.max(100, options.timeoutMs ?? 10_000);
        this.now = options.now ?? (() => new Date());
    }
    // -------------------------------------------------------------------------
    // Skills catalog
    // -------------------------------------------------------------------------
    async scanSkills() {
        const found = [];
        const seenNames = new Set();
        for (const dir of this.skillsDirs) {
            let entries;
            try {
                entries = await fs.readdir(dir, { withFileTypes: true });
            }
            catch (error) {
                if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')
                    continue;
                throw error;
            }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                if (!entry.isDirectory() && !entry.isSymbolicLink())
                    continue;
                const skillDir = path.join(dir, entry.name);
                const file = path.join(skillDir, 'SKILL.md');
                try {
                    const stat = await fs.stat(file);
                    if (!stat.isFile())
                        continue;
                    const [realDir, realFile] = await Promise.all([fs.realpath(skillDir), fs.realpath(file)]);
                    assertWithinRoots(realFile, [realDir]);
                }
                catch {
                    continue;
                }
                let head = '';
                try {
                    head = await readHead(file, MAX_FRONTMATTER_BYTES);
                }
                catch {
                    continue;
                }
                const front = parseSkillFrontMatter(head);
                const fallbackName = entry.name.trim();
                const name = (front.name && front.name.trim()) || fallbackName;
                if (!isSafeSkillName(name))
                    continue;
                if (seenNames.has(name))
                    continue;
                seenNames.add(name);
                found.push({ name, description: front.description ?? '', dir: skillDir, file });
            }
        }
        return found;
    }
    async listSkills() {
        const found = await this.scanSkills();
        return found.map(({ name, description, dir }) => ({ name, description, dir }));
    }
    async readSkill(name) {
        if (!isSafeSkillName(name))
            throw new SkillsError('INVALID_NAME', 'invalid skill name');
        const found = (await this.scanSkills()).find((item) => item.name === name);
        if (!found)
            throw new SkillsError('NOT_FOUND', `skill not found: ${name}`);
        let realFile;
        try {
            realFile = await fs.realpath(found.file);
            assertWithinRoots(realFile, [await fs.realpath(found.dir)]);
        }
        catch {
            throw new SkillsError('OUTSIDE_ROOT', 'skill file escapes its skill directory');
        }
        const content = await fs.readFile(found.file, 'utf8');
        const scripts = [];
        const visit = async (current, depth) => {
            if (depth > MAX_SCAN_DEPTH || scripts.length >= MAX_SCRIPT_FILES)
                return;
            let entries;
            try {
                entries = await fs.readdir(current, { withFileTypes: true });
            }
            catch {
                return;
            }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                if (scripts.length >= MAX_SCRIPT_FILES)
                    return;
                const full = path.join(current, entry.name);
                if (entry.name === 'SKILL.md' && current === found.dir)
                    continue;
                if (entry.name === '.git' || entry.name === 'node_modules')
                    continue;
                if (entry.isSymbolicLink())
                    continue;
                if (entry.isDirectory()) {
                    await visit(full, depth + 1);
                }
                else if (entry.isFile()) {
                    scripts.push(path.relative(found.dir, full).split(path.sep).join('/'));
                }
            }
        };
        await visit(found.dir, 0);
        return { name: found.name, description: found.description, dir: found.dir, content, scripts };
    }
    // -------------------------------------------------------------------------
    // Web search
    // -------------------------------------------------------------------------
    get fetchFn() {
        const fn = this.fetchImpl ?? globalThis.fetch;
        if (typeof fn !== 'function')
            throw new SkillsError('SEARCH_FAILED', 'no fetch implementation is available');
        return fn;
    }
    async request(url, init) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        timer.unref?.();
        try {
            return await this.fetchFn(url, { ...init, signal: controller.signal });
        }
        finally {
            clearTimeout(timer);
        }
    }
    async fetchJson(url, init) {
        const response = await this.request(url, init);
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new SkillsError('SEARCH_FAILED', `search request failed with HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
        }
        try {
            return await response.json();
        }
        catch {
            throw new SkillsError('SEARCH_FAILED', 'search provider returned invalid JSON');
        }
    }
    async searchTavily(apiKey, effectiveQuery, maxResults, domain) {
        const payload = {
            api_key: apiKey,
            query: effectiveQuery,
            max_results: maxResults,
            search_depth: 'basic',
        };
        if (domain)
            payload.include_domains = [domain];
        const json = await this.fetchJson('https://api.tavily.com/search', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
        });
        return (Array.isArray(json?.results) ? json.results : []).map((item) => ({
            title: String(item?.title ?? ''),
            url: String(item?.url ?? ''),
            snippet: String(item?.content ?? item?.snippet ?? ''),
        })).filter((item) => item.title && item.url);
    }
    async searchSerper(apiKey, effectiveQuery, maxResults) {
        const json = await this.fetchJson('https://google.serper.dev/search', {
            method: 'POST',
            headers: { 'X-API-KEY': apiKey, 'content-type': 'application/json' },
            body: JSON.stringify({ q: effectiveQuery, num: maxResults }),
        });
        return (Array.isArray(json?.organic) ? json.organic : []).map((item) => ({
            title: String(item?.title ?? ''),
            url: String(item?.link ?? item?.url ?? ''),
            snippet: String(item?.snippet ?? ''),
        })).filter((item) => item.title && item.url);
    }
    async searchBrave(apiKey, effectiveQuery, maxResults) {
        const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(effectiveQuery)}&count=${maxResults}`;
        const json = await this.fetchJson(url, {
            method: 'GET',
            headers: { 'Accept': 'application/json', 'X-Subscription-Token': apiKey },
        });
        const list = Array.isArray(json?.web?.results) ? json.web.results : [];
        return list.map((item) => ({
            title: String(item?.title ?? ''),
            url: String(item?.url ?? ''),
            snippet: String(item?.description ?? item?.snippet ?? ''),
        })).filter((item) => item.title && item.url);
    }
    async fetchDuckDuckGoPage(url) {
        const response = await this.request(url, {
            method: 'GET',
            headers: {
                'Accept': 'text/html,application/xhtml+xml',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
            },
        });
        if (!response.ok)
            return undefined;
        return await response.text();
    }
    async searchDuckDuckGo(effectiveQuery, maxResults) {
        const urls = [
            `https://html.duckduckgo.com/html/?q=${encodeURIComponent(effectiveQuery)}`,
            `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(effectiveQuery)}`,
        ];
        let lastError;
        for (const url of urls) {
            try {
                const html = await this.fetchDuckDuckGoPage(url);
                if (!html)
                    continue;
                const parsed = parseDuckDuckGoHtml(html, maxResults);
                if (parsed.length > 0)
                    return parsed;
            }
            catch (error) {
                lastError = error;
            }
        }
        const detail = lastError instanceof Error ? ` (${lastError.message})` : '';
        throw new SkillsError('SEARCH_FAILED', `DuckDuckGo fallback search failed or returned no parsable results${detail}. Configure TAVILY_API_KEY, SERPER_API_KEY, or BRAVE_API_KEY for reliable web search.`);
    }
    async searchWeb(query, options = {}) {
        if (typeof query !== 'string' || !query.trim())
            throw new SkillsError('INVALID_ARGS', 'query must be a non-empty string');
        const maxResults = clampMaxResults(options.maxResults);
        const domain = validateDomain(options.domain);
        const provider = options.provider ?? detectSearchProvider(this.env);
        const effectiveQuery = domain ? `${query.trim()} site:${domain}` : query.trim();
        try {
            let raw;
            switch (provider) {
                case 'tavily': {
                    const key = this.env.TAVILY_API_KEY?.trim();
                    if (!key)
                        throw new SkillsError('SEARCH_FAILED', 'TAVILY_API_KEY is not configured');
                    raw = await this.searchTavily(key, effectiveQuery, maxResults, domain);
                    break;
                }
                case 'serper': {
                    const key = this.env.SERPER_API_KEY?.trim();
                    if (!key)
                        throw new SkillsError('SEARCH_FAILED', 'SERPER_API_KEY is not configured');
                    raw = await this.searchSerper(key, effectiveQuery, maxResults);
                    break;
                }
                case 'brave': {
                    const key = this.env.BRAVE_API_KEY?.trim();
                    if (!key)
                        throw new SkillsError('SEARCH_FAILED', 'BRAVE_API_KEY is not configured');
                    raw = await this.searchBrave(key, effectiveQuery, maxResults);
                    break;
                }
                case 'duckduckgo':
                default:
                    raw = await this.searchDuckDuckGo(effectiveQuery, maxResults);
                    break;
            }
            const seen = new Set();
            const filtered = filterByDomain(raw, domain).filter((item) => {
                if (seen.has(item.url))
                    return false;
                seen.add(item.url);
                return true;
            }).slice(0, maxResults);
            return { provider, query: query.trim(), results: filtered };
        }
        catch (error) {
            if (error instanceof SkillsError) {
                if (error.code === 'SEARCH_FAILED' && provider !== 'duckduckgo' && !/configure|API_KEY/i.test(error.message)) {
                    throw new SkillsError('SEARCH_FAILED', `${provider} search failed: ${error.message}. Check the API key or configure another search provider.`);
                }
                throw error;
            }
            throw new SkillsError('SEARCH_FAILED', `${provider} search failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
const MEMORY_TYPES = ['issue', 'attempt', 'fix', 'decision', 'note'];
const MEMORY_OUTCOMES = ['worked', 'failed', 'partial'];
export class MemoryStore {
    workspaceRoot;
    memoryDir;
    eventsPath;
    summaryPath;
    now;
    queue = Promise.resolve();
    constructor(options) {
        this.workspaceRoot = path.resolve(options.workspaceRoot);
        this.memoryDir = path.join(this.workspaceRoot, '.agent-mem');
        this.eventsPath = path.join(this.memoryDir, 'events.jsonl');
        this.summaryPath = path.join(this.memoryDir, 'summary.md');
        this.now = options.now ?? (() => new Date());
    }
    sanitizeLine(value) {
        return value.replace(/\s+/g, ' ').trim();
    }
    async readEvents() {
        let raw;
        try {
            raw = await fs.readFile(this.eventsPath, 'utf8');
        }
        catch (error) {
            if (error?.code === 'ENOENT')
                return [];
            throw error;
        }
        const events = [];
        for (const line of raw.split(/\r?\n/)) {
            if (!line.trim())
                continue;
            try {
                const parsed = JSON.parse(line);
                if (!parsed || typeof parsed.id !== 'string' || typeof parsed.type !== 'string' || typeof parsed.summary !== 'string')
                    continue;
                if (!MEMORY_TYPES.includes(parsed.type))
                    continue;
                events.push(parsed);
            }
            catch {
                // Tolerate a torn/corrupt line; keep every valid event.
            }
        }
        return events;
    }
    static buildSummary(events, generatedAt = new Date().toISOString()) {
        const superseded = new Set(events.map((event) => event.supersedes).filter((id) => Boolean(id)));
        const active = events.filter((event) => !superseded.has(event.id));
        const fixes = active.filter((event) => event.type === 'fix');
        const fixedBy = new Map();
        for (const fix of fixes) {
            if (fix.issueId && !fixedBy.has(fix.issueId))
                fixedBy.set(fix.issueId, fix);
        }
        const issues = active.filter((event) => event.type === 'issue');
        const openIssues = issues.filter((issue) => !fixedBy.has(issue.id) && !(issue.issueId && fixedBy.has(issue.issueId)));
        const resolvedIssues = issues.filter((issue) => fixedBy.has(issue.id) || (issue.issueId && fixedBy.has(issue.issueId)));
        const decisions = active.filter((event) => event.type === 'decision');
        const attempts = active.filter((event) => event.type === 'attempt');
        const notes = active.filter((event) => event.type === 'note');
        const line = (event, extra = '') => {
            const meta = [];
            if (event.location)
                meta.push(`@ ${event.location}`);
            if (event.outcome)
                meta.push(`outcome: ${event.outcome}`);
            if (event.issueId && event.type !== 'fix')
                meta.push(`issue: ${event.issueId}`);
            if (extra)
                meta.push(extra);
            return `- [${event.id}] ${event.summary}${meta.length ? ` (${meta.join('; ')})` : ''} — ${event.timestamp}`;
        };
        const lines = [
            '# Agent Memory Summary',
            '',
            `- Generated: ${generatedAt}`,
            `- Events: ${events.length} total, ${active.length} effective, ${events.length - active.length} superseded`,
            '',
            '## Open Issues',
        ];
        if (openIssues.length === 0)
            lines.push('- (none)');
        else
            for (const issue of openIssues)
                lines.push(line(issue));
        lines.push('', '## Resolved Issues');
        if (resolvedIssues.length === 0)
            lines.push('- (none)');
        else {
            for (const issue of resolvedIssues) {
                const fix = fixedBy.get(issue.id) ?? (issue.issueId ? fixedBy.get(issue.issueId) : undefined);
                lines.push(line(issue, fix ? `fixed by ${fix.id}` : undefined));
            }
        }
        const section = (title, list) => {
            lines.push('', `## ${title}`);
            if (list.length === 0)
                lines.push('- (none)');
            else
                for (const event of list)
                    lines.push(line(event, event.type === 'fix' && event.issueId ? `fixes ${event.issueId}` : undefined));
        };
        section('Decisions', decisions);
        section('Fixes', fixes);
        section('Attempts', attempts);
        section('Notes', notes);
        lines.push('');
        return lines.join('\n');
    }
    async writeSummary(summary) {
        await fs.mkdir(this.memoryDir, { recursive: true });
        const temp = `${this.summaryPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        await fs.writeFile(temp, summary, 'utf8');
        try {
            await fs.rename(temp, this.summaryPath);
        }
        catch (error) {
            try {
                await fs.unlink(temp);
            }
            catch { /* ignore */ }
            throw error;
        }
    }
    async rebuildSummary() {
        const events = await this.readEvents();
        const summary = MemoryStore.buildSummary(events, this.now().toISOString());
        await this.writeSummary(summary);
        return summary;
    }
    async log(input) {
        if (!input || typeof input !== 'object')
            throw new SkillsError('INVALID_ARGS', 'memory log input must be an object');
        if (!MEMORY_TYPES.includes(input.type))
            throw new SkillsError('INVALID_ARGS', `type must be one of ${MEMORY_TYPES.join(', ')}`);
        if (typeof input.summary !== 'string' || !input.summary.trim())
            throw new SkillsError('INVALID_ARGS', 'summary must be a non-empty string');
        if (input.outcome !== undefined && !MEMORY_OUTCOMES.includes(input.outcome)) {
            throw new SkillsError('INVALID_ARGS', `outcome must be one of ${MEMORY_OUTCOMES.join(', ')}`);
        }
        for (const field of ['location', 'issueId', 'supersedes']) {
            if (input[field] !== undefined && (typeof input[field] !== 'string' || !input[field].trim())) {
                throw new SkillsError('INVALID_ARGS', `${field} must be a non-empty string when provided`);
            }
        }
        if (input.id !== undefined && (typeof input.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(input.id))) {
            throw new SkillsError('INVALID_ARGS', 'id contains unsupported characters');
        }
        const task = async () => {
            const at = this.now();
            const timestamp = at.toISOString();
            const id = input.id ?? `mem-${at.getTime().toString(36)}-${randomBytes(3).toString('hex')}`;
            const events = await this.readEvents();
            if (events.some((event) => event.id === id))
                throw new SkillsError('DUPLICATE_ID', `memory event id already exists: ${id}`);
            const event = {
                id,
                type: input.type,
                summary: this.sanitizeLine(input.summary),
                timestamp,
                ...(input.location ? { location: this.sanitizeLine(input.location) } : {}),
                ...(input.issueId ? { issueId: input.issueId } : {}),
                ...(input.outcome ? { outcome: input.outcome } : {}),
                ...(input.supersedes ? { supersedes: input.supersedes } : {}),
            };
            await fs.mkdir(this.memoryDir, { recursive: true });
            await fs.appendFile(this.eventsPath, `${JSON.stringify(event)}\n`, 'utf8');
            const all = [...events, event];
            const summary = MemoryStore.buildSummary(all, timestamp);
            await this.writeSummary(summary);
            return { event, eventsPath: this.eventsPath, summaryPath: this.summaryPath };
        };
        const run = this.queue.catch(() => { }).then(task);
        this.queue = run;
        return await run;
    }
    async query(query = {}) {
        if (query.type !== undefined && !MEMORY_TYPES.includes(query.type)) {
            throw new SkillsError('INVALID_ARGS', `type must be one of ${MEMORY_TYPES.join(', ')}`);
        }
        let limit = 20;
        if (query.limit !== undefined) {
            if (!Number.isInteger(query.limit) || query.limit < 1)
                throw new SkillsError('INVALID_ARGS', 'limit must be a positive integer');
            limit = Math.min(100, query.limit);
        }
        if (query.keyword !== undefined && typeof query.keyword !== 'string')
            throw new SkillsError('INVALID_ARGS', 'keyword must be a string');
        const events = await this.readEvents();
        const superseded = new Set(events.map((event) => event.supersedes).filter((id) => Boolean(id)));
        const effective = events.filter((event) => !superseded.has(event.id));
        const keyword = query.keyword?.trim().toLowerCase();
        const matched = effective.filter((event) => {
            if (query.type && event.type !== query.type)
                return false;
            if (!keyword)
                return true;
            const haystack = [event.id, event.type, event.summary, event.location ?? '', event.issueId ?? '', event.outcome ?? '', event.supersedes ?? ''].join('\n').toLowerCase();
            return haystack.includes(keyword);
        });
        const recent = matched.slice(-limit).reverse();
        let summary;
        try {
            summary = await fs.readFile(this.summaryPath, 'utf8');
        }
        catch {
            summary = await this.rebuildSummary();
        }
        return { events: recent, total: matched.length, summary, summaryPath: this.summaryPath };
    }
}
// ---------------------------------------------------------------------------
// Tools and plugin wiring
// ---------------------------------------------------------------------------
export function createSkillsTools(skills, memory) {
    return [
        makeTool({
            name: 'skill_list',
            description: 'List installed SKILL.md skills from configured directories. Parses only frontmatter name/description for a compact catalog.',
            parameters: objectSchema({}, []),
            execute: async () => {
                const list = await skills.listSkills();
                return { skills: list, count: list.length };
            },
            isConcurrencySafe: () => true,
        }),
        makeTool({
            name: 'skill_read',
            description: 'Read a skill by exact name. Validates the name, returns the full SKILL.md body, and lists files/scripts in its directory.',
            parameters: objectSchema({ name: { type: 'string', minLength: 1 } }, ['name']),
            execute: async (args) => skills.readSkill(args.name),
            isConcurrencySafe: () => true,
        }),
        makeTool({
            name: 'search_web',
            description: 'Search the web with pluggable backends chosen from environment keys (TAVILY_API_KEY, SERPER_API_KEY, BRAVE_API_KEY), falling back to DuckDuckGo HTML/Lite parsing. Optionally restrict results to a domain.',
            parameters: objectSchema({
                query: { type: 'string', minLength: 1 },
                maxResults: { type: 'integer', minimum: 1, maximum: 20 },
                domain: { type: 'string', minLength: 1 },
            }, ['query']),
            execute: async (args) => skills.searchWeb(args.query, { maxResults: args.maxResults, domain: args.domain }),
            isConcurrencySafe: () => true,
        }),
        makeTool({
            name: 'memory_log',
            description: 'Append a structured project memory event to <workspaceRoot>/.agent-mem/events.jsonl and rebuild summary.md. A supersedes reference hides the old event; fixes close matching issues.',
            parameters: objectSchema({
                type: { type: 'string', enum: [...MEMORY_TYPES] },
                summary: { type: 'string', minLength: 1 },
                location: { type: 'string', minLength: 1 },
                issueId: { type: 'string', minLength: 1 },
                outcome: { type: 'string', enum: [...MEMORY_OUTCOMES] },
                supersedes: { type: 'string', minLength: 1 },
            }, ['type', 'summary']),
            execute: async (args) => memory.log(args),
            isConcurrencySafe: () => false,
        }),
        makeTool({
            name: 'memory_query',
            description: 'Query recent effective project memory events (superseded events excluded) with optional keyword/type filters, plus the generated summary.',
            parameters: objectSchema({
                keyword: { type: 'string' },
                type: { type: 'string', enum: [...MEMORY_TYPES] },
                limit: { type: 'integer', minimum: 1, maximum: 100 },
            }, []),
            execute: async (args) => memory.query(args),
            isConcurrencySafe: () => true,
        }),
    ];
}
export async function applySkills(ctx, runtime) {
    const skills = runtime.skillsManager ?? new SkillsManager({
        workspaceRoot: runtime.config.workspaceRoot,
        ...(runtime.config.skills?.dirs ? { skillsDirs: runtime.config.skills.dirs } : {}),
    });
    const memory = runtime.memoryStore ?? new MemoryStore({ workspaceRoot: runtime.config.workspaceRoot });
    runtime.skillsManager = skills;
    runtime.memoryStore = memory;
    attachTools(ctx, () => createSkillsTools(skills, memory), runtime.toolDefinitions);
    addCleanup(ctx, () => { runtime.skillsManager = undefined; runtime.memoryStore = undefined; }, 'omni-agent skills cleanup');
    return { skillsManager: skills, memoryStore: memory };
}
//# sourceMappingURL=core-skills.js.map