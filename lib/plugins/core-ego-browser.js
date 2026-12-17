import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { spillIfNeeded } from '../shared/output-spill.js';
import { killProcessTree } from '../shared/process-tree.js';
import { addCleanup, attachTools, makeTool, objectSchema } from '../shared/tool.js';
import { stripAnsi } from './core-shell.js';
export class EgoBrowserError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'EgoBrowserError';
        this.code = code;
    }
}
const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;
const SKILL_GUIDE_MAX_BYTES = 40_960;
const SKILL_GUIDE_MAX_LINES = 1_200;
function isExecutableFile(candidate) {
    try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile())
            return false;
        if (process.platform !== 'win32') {
            fs.accessSync(candidate, fs.constants.X_OK);
        }
        return true;
    }
    catch {
        return false;
    }
}
function searchOnPath(command, env) {
    const pathEnv = env.PATH ?? env.Path ?? '';
    if (!pathEnv)
        return undefined;
    const dirs = pathEnv.split(path.delimiter).filter(Boolean);
    const isWin = process.platform === 'win32';
    const hasExt = path.extname(command) !== '';
    const exts = isWin && !hasExt
        ? [...new Set((env.PATHEXT ?? '.exe;.cmd;.bat;.com').split(';').filter(Boolean).map((ext) => ext.toLowerCase()))]
        : [''];
    for (const dir of dirs) {
        for (const ext of exts) {
            const candidate = path.join(dir, `${command}${ext}`);
            if (isExecutableFile(candidate))
                return path.resolve(candidate);
        }
    }
    return undefined;
}
/**
 * Pure filesystem probe for an installed `ego-browser` CLI executable.
 * Checks configured/OMNI_EGO_EXECUTABLE, PATH, and standard user install paths
 * without spawning a subprocess.
 */
export function findEgoExecutable(configured, env = process.env) {
    const raw = configured?.trim() || env.OMNI_EGO_EXECUTABLE?.trim();
    if (raw) {
        if (raw.includes('/') || raw.includes('\\') || path.isAbsolute(raw)) {
            const resolved = path.resolve(raw);
            return isExecutableFile(resolved) ? resolved : undefined;
        }
        return searchOnPath(raw, env);
    }
    const onPath = searchOnPath('ego-browser', env);
    if (onPath)
        return onPath;
    const binName = process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser';
    const home = os.homedir();
    const fallbacks = [
        path.join(home, '.local', 'share', 'ego', 'active_version_dir', binName),
        path.join(home, '.local', 'bin', binName),
    ];
    for (const candidate of fallbacks) {
        if (isExecutableFile(candidate))
            return path.resolve(candidate);
    }
    return undefined;
}
function sanitizeGoalName(goalName) {
    const cleaned = String(goalName ?? '')
        .trim()
        .replace(/[^A-Za-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
    return cleaned || 'round';
}
function clampTimeout(requested, fallback, max) {
    const raw = typeof requested === 'number' && Number.isFinite(requested) ? Math.floor(requested) : fallback;
    return Math.max(MIN_TIMEOUT_MS, Math.min(max, raw));
}
export class EgoBrowserManager {
    executable;
    argsPrefix;
    defaultTimeoutMs;
    maxTimeoutMs;
    scriptsDir;
    spillDir;
    spillMaxBytes;
    spillMaxLines;
    envOverrides;
    activeProcesses = new Set();
    disposed = false;
    constructor(options) {
        const dataDir = path.resolve(options.dataDir);
        const configuredExec = options.executable?.trim() || process.env.OMNI_EGO_EXECUTABLE?.trim();
        this.executable = configuredExec || 'ego-browser';
        this.argsPrefix = options.argsPrefix ? [...options.argsPrefix] : [];
        this.maxTimeoutMs = Math.max(MIN_TIMEOUT_MS, Math.floor(options.maxTimeoutMs ?? MAX_TIMEOUT_MS));
        this.defaultTimeoutMs = clampTimeout(options.defaultTimeoutMs, DEFAULT_TIMEOUT_MS, this.maxTimeoutMs);
        this.scriptsDir = path.resolve(options.scriptsDir ?? path.join(dataDir, 'ego-scripts'));
        this.spillDir = path.join(dataDir, 'spill');
        this.spillMaxBytes = options.spillMaxBytes;
        this.spillMaxLines = options.spillMaxLines;
        this.envOverrides = options.env;
    }
    get isDisposed() {
        return this.disposed;
    }
    assertActive() {
        if (this.disposed) {
            throw new EgoBrowserError('DISPOSED', 'EgoBrowserManager has been disposed');
        }
    }
    buildEnv() {
        return {
            ...process.env,
            ...(this.envOverrides ?? {}),
            NO_COLOR: '1',
        };
    }
    execCli(subArgs, timeoutMs) {
        const startedAt = Date.now();
        const fullArgs = [...this.argsPrefix, ...subArgs];
        return new Promise((resolve) => {
            let settled = false;
            let timedOut = false;
            let spawnErrorCode;
            let spawnErrorMessage;
            const stdoutChunks = [];
            const stderrChunks = [];
            const child = spawn(this.executable, fullArgs, {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: this.buildEnv(),
                detached: process.platform !== 'win32',
            });
            this.activeProcesses.add(child);
            const timer = setTimeout(() => {
                if (settled)
                    return;
                timedOut = true;
                if (child.pid) {
                    void killProcessTree(child.pid).catch(() => { });
                }
            }, timeoutMs);
            timer.unref?.();
            const finish = (exitCode) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                this.activeProcesses.delete(child);
                resolve({
                    exitCode,
                    timedOut,
                    stdout: stripAnsi(Buffer.concat(stdoutChunks).toString('utf8')),
                    stderr: stripAnsi(Buffer.concat(stderrChunks).toString('utf8')),
                    durationMs: Date.now() - startedAt,
                    ...(spawnErrorCode ? { spawnErrorCode, spawnErrorMessage } : {}),
                });
            };
            child.stdout?.on('data', (chunk) => stdoutChunks.push(chunk));
            child.stderr?.on('data', (chunk) => stderrChunks.push(chunk));
            child.once('error', (error) => {
                spawnErrorCode = error.code ?? 'SPAWN_ERROR';
                spawnErrorMessage = error.message;
                finish(null);
            });
            child.once('close', (code) => {
                finish(code);
            });
        });
    }
    /** Fetch the installed ego-browser usage guide via `ego-browser skill`. */
    async getSkillGuide(timeoutMs) {
        this.assertActive();
        const effectiveTimeout = clampTimeout(timeoutMs, this.defaultTimeoutMs, this.maxTimeoutMs);
        const outcome = await this.execCli(['skill'], effectiveTimeout);
        if (outcome.spawnErrorCode === 'ENOENT') {
            return {
                ok: false,
                exitCode: null,
                timedOut: false,
                guide: '',
                stderr: '',
                durationMs: outcome.durationMs,
                truncated: false,
                spilledPath: null,
                error: 'EGO_NOT_FOUND',
                message: `ego-browser executable "${this.executable}" was not found. Install ego-browser or set OMNI_EGO_EXECUTABLE / egoBrowser.executable.`,
            };
        }
        if (outcome.spawnErrorCode) {
            return {
                ok: false,
                exitCode: outcome.exitCode,
                timedOut: outcome.timedOut,
                guide: outcome.stdout,
                stderr: outcome.stderr,
                durationMs: outcome.durationMs,
                truncated: false,
                spilledPath: null,
                error: outcome.spawnErrorCode,
                message: outcome.spawnErrorMessage ?? 'Failed to execute ego-browser skill',
            };
        }
        const spill = await spillIfNeeded(outcome.stdout, {
            maxBytes: SKILL_GUIDE_MAX_BYTES,
            maxLines: SKILL_GUIDE_MAX_LINES,
            tmpDir: this.spillDir,
        });
        return {
            ok: !outcome.timedOut && outcome.exitCode === 0,
            exitCode: outcome.exitCode,
            timedOut: outcome.timedOut,
            guide: spill.summary,
            stderr: outcome.stderr,
            durationMs: outcome.durationMs,
            truncated: spill.spilled,
            spilledPath: spill.fullOutputPath ?? null,
            ...(outcome.timedOut ? { error: 'TIMEOUT', message: `ego-browser skill timed out after ${effectiveTimeout}ms` } : {}),
        };
    }
    /**
     * Persist a JS/ESM round script as UTF-8 `.mjs` and execute it silently
     * via `ego-browser nodejs -e "await import('file:///...')"`.
     */
    async runScript(input) {
        this.assertActive();
        if (typeof input?.script !== 'string' || input.script.trim() === '') {
            throw new EgoBrowserError('INVALID_ARGS', 'script must be a non-empty string');
        }
        await fsp.mkdir(this.scriptsDir, { recursive: true });
        const safeGoal = sanitizeGoalName(input.goalName);
        const filename = `${safeGoal}-${Date.now()}-${randomBytes(3).toString('hex')}.mjs`;
        const scriptPath = path.join(this.scriptsDir, filename);
        await fsp.writeFile(scriptPath, input.script, 'utf8');
        const fileUrl = pathToFileURL(scriptPath).href;
        const effectiveTimeout = clampTimeout(input.timeoutMs, this.defaultTimeoutMs, this.maxTimeoutMs);
        const outcome = await this.execCli(['nodejs', '-e', `await import(${JSON.stringify(fileUrl)})`], effectiveTimeout);
        if (outcome.spawnErrorCode === 'ENOENT') {
            return {
                ok: false,
                exitCode: null,
                timedOut: false,
                stdout: '',
                stderr: '',
                scriptPath,
                durationMs: outcome.durationMs,
                truncated: false,
                spilledPath: null,
                error: 'EGO_NOT_FOUND',
                message: `ego-browser executable "${this.executable}" was not found. Install ego-browser or set OMNI_EGO_EXECUTABLE / egoBrowser.executable.`,
            };
        }
        if (outcome.spawnErrorCode) {
            return {
                ok: false,
                exitCode: outcome.exitCode,
                timedOut: outcome.timedOut,
                stdout: outcome.stdout,
                stderr: outcome.stderr,
                scriptPath,
                durationMs: outcome.durationMs,
                truncated: false,
                spilledPath: null,
                error: outcome.spawnErrorCode,
                message: outcome.spawnErrorMessage ?? 'Failed to execute ego-browser nodejs',
            };
        }
        const outSpill = await spillIfNeeded(outcome.stdout, {
            ...(this.spillMaxBytes !== undefined ? { maxBytes: this.spillMaxBytes } : {}),
            ...(this.spillMaxLines !== undefined ? { maxLines: this.spillMaxLines } : {}),
            tmpDir: this.spillDir,
        });
        const errSpill = await spillIfNeeded(outcome.stderr, {
            ...(this.spillMaxBytes !== undefined ? { maxBytes: this.spillMaxBytes } : {}),
            ...(this.spillMaxLines !== undefined ? { maxLines: this.spillMaxLines } : {}),
            tmpDir: this.spillDir,
        });
        return {
            ok: !outcome.timedOut && outcome.exitCode === 0,
            exitCode: outcome.exitCode,
            timedOut: outcome.timedOut,
            stdout: outSpill.summary,
            stderr: errSpill.summary,
            scriptPath,
            durationMs: outcome.durationMs,
            truncated: outSpill.spilled || errSpill.spilled,
            spilledPath: outSpill.fullOutputPath ?? errSpill.fullOutputPath ?? null,
            ...(outcome.timedOut ? { error: 'TIMEOUT', message: `ego-browser script timed out after ${effectiveTimeout}ms` } : {}),
        };
    }
    /** Terminate any running ego-browser CLI processes. Idempotent. */
    async dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        const running = [...this.activeProcesses];
        await Promise.allSettled(running.map((child) => (child.pid ? killProcessTree(child.pid) : Promise.resolve())));
        this.activeProcesses.clear();
    }
}
export function createEgoBrowserTools(manager) {
    const skillTool = makeTool({
        name: 'ego_skill',
        description: 'Fetch the official usage guide from the installed ego-browser CLI (`ego-browser skill`). ' +
            'Run this once before your first ego_run call (and after compaction) to get exact TaskSpace, Page, snapshot, and human-handoff APIs.',
        parameters: objectSchema({
            timeoutMs: { type: 'integer', minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS, description: 'Optional timeout in milliseconds.' },
        }),
        isConcurrencySafe: () => true,
        execute: async (args) => await manager.getSkillGuide(args?.timeoutMs),
    });
    const runTool = makeTool({
        name: 'ego_run',
        description: 'Execute one ego-browser Node.js round cleanly via a UTF-8 .mjs file and `ego-browser nodejs` (hidden window, preserves user logins and TaskSpaces without grabbing the physical mouse). ' +
            'Call ego_skill first (ego-browser is NOT Playwright). Combine multiple actions + waits + `await page.snapshot()` into one round, stop when human login/verification/takeover is needed, and call `task.finish({ keep: [] })` in a new round when the goal is complete.',
        parameters: objectSchema({
            script: {
                type: 'string',
                minLength: 1,
                description: 'Complete ES module JavaScript round body using ego-browser globals (createTaskSpace, useTaskSpace, etc.). Use absolute forward-slash paths for files.',
            },
            goalName: {
                type: 'string',
                description: 'Optional short label for naming the persisted round .mjs file.',
            },
            timeoutMs: {
                type: 'integer',
                minimum: MIN_TIMEOUT_MS,
                maximum: MAX_TIMEOUT_MS,
                description: 'Execution timeout in milliseconds (default 60000).',
            },
        }, ['script']),
        isConcurrencySafe: () => false,
        execute: async (args) => await manager.runScript({
            script: args.script,
            goalName: args.goalName,
            timeoutMs: args.timeoutMs,
        }),
    });
    return [skillTool, runTool];
}
export function createEgoBrowserManager(runtime) {
    const config = runtime.config;
    return new EgoBrowserManager({
        dataDir: config.dataDir,
        executable: config.egoBrowser.executable,
        defaultTimeoutMs: config.egoBrowser.defaultTimeoutMs,
        maxTimeoutMs: config.egoBrowser.maxTimeoutMs,
        ...(config.egoBrowser.scriptsDir ? { scriptsDir: config.egoBrowser.scriptsDir } : {}),
        spillMaxBytes: config.maxToolOutputBytes,
        spillMaxLines: config.maxToolOutputLines,
        env: config.shell.env,
    });
}
export function applyEgoBrowser(ctx, runtime) {
    const manager = runtime.egoBrowserManager ?? createEgoBrowserManager(runtime);
    runtime.egoBrowserManager = manager;
    attachTools(ctx, () => createEgoBrowserTools(manager), runtime.toolDefinitions);
    addCleanup(ctx, () => manager.dispose(), 'omni-ego-browser');
    return manager;
}
//# sourceMappingURL=core-ego-browser.js.map