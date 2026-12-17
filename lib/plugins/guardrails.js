const PS_REMOVE_VALUE_PARAMS = new Set([
    'path', 'literalpath', 'lp', 'pspath', 'filter', 'include', 'exclude', 'credential', 'stream',
    'erroraction', 'ea', 'warningaction', 'wa', 'informationaction', 'infa', 'progressaction',
]);
function tokenizeSegment(segment) {
    const tokens = [];
    const re = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
    let match;
    while ((match = re.exec(segment)) !== null) {
        const value = match[1] ?? match[2] ?? match[3];
        if (value !== undefined && value !== '')
            tokens.push(value);
    }
    return tokens;
}
function addPathList(targets, value) {
    for (const part of value.split(',')) {
        const trimmed = part.trim();
        if (trimmed)
            targets.push(trimmed);
    }
}
/**
 * True only for Windows paths whose recursive deletion is catastrophic:
 * drive roots (`C:\`, `C:\*`), system directories (`C:\Windows`, `C:\Windows\...`,
 * `C:\Program Files`, `C:\ProgramData`, ...) and user roots (`C:\Users`,
 * `C:\Users\*`, `C:\Users\<name>`, `$HOME`, `$env:USERPROFILE`, `~`).
 * Plain workspace subdirectories (e.g. `D:\workspace\demo-app\tmp`) stay at approval level.
 */
export function isDangerousWindowsDeleteTarget(rawTarget) {
    let target = rawTarget.trim().toLowerCase();
    if (!target)
        return false;
    target = target.replace(/\//g, '\\').replace(/\\{2,}/g, '\\');
    // Drop trailing separators and wildcard-only tails ("\", "\*", "**") to classify the root being deleted.
    const core = target.replace(/[\\*]+$/, '');
    if (!core)
        return false;
    if (/^[a-z]:$/.test(core))
        return true;
    if (/^(?:[a-z]:)?\\(?:windows(?:\.old)?|program files(?: \(x86\))?|programdata|system volume information|recovery)(?:\\|$)/.test(core))
        return true;
    if (/^(?:[a-z]:)?\\users(?:\\[^\\]+)?$/.test(core))
        return true;
    if (/^(?:\$env:userprofile|\$env:home|\$home|\$\{home\}|\$\{env:userprofile\}|%userprofile%|%home%|~)$/.test(core))
        return true;
    return false;
}
function extractPowerShellRemoveTargets(segment) {
    const tokens = tokenizeSegment(segment);
    const commandIndex = tokens.findIndex((token) => /(?:^|\\)remove-item$/i.test(token));
    if (commandIndex < 0)
        return [];
    const targets = [];
    for (let i = commandIndex + 1; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.startsWith('-')) {
            const body = token.replace(/^-+/, '');
            const colon = body.indexOf(':');
            const name = (colon >= 0 ? body.slice(0, colon) : body).toLowerCase();
            if (colon >= 0 && ['path', 'literalpath', 'lp', 'pspath'].includes(name)) {
                const value = body.slice(colon + 1);
                if (value && !/^\$(?:true|false)$/i.test(value))
                    addPathList(targets, value);
            }
            else if (colon < 0 && PS_REMOVE_VALUE_PARAMS.has(name)) {
                const next = tokens[i + 1];
                if (next !== undefined && !next.startsWith('-')) {
                    addPathList(targets, next);
                    i++;
                }
            }
            continue;
        }
        addPathList(targets, token);
    }
    return targets;
}
function parseCmdDeleteInvocation(segment) {
    const tokens = tokenizeSegment(segment);
    if (tokens.length < 2)
        return undefined;
    const command = tokens[0].toLowerCase();
    if (!['del', 'erase', 'rd', 'rmdir'].includes(command))
        return undefined;
    const targets = [];
    const flags = [];
    for (const token of tokens.slice(1)) {
        if (/^\/[a-z0-9]+$/i.test(token))
            flags.push(token.toLowerCase());
        else
            addPathList(targets, token);
    }
    return { targets, flags };
}
function isDangerousUnixRecursiveDelete(segment) {
    const tokens = tokenizeSegment(segment);
    const rmIndex = tokens.findIndex((token) => token.toLowerCase() === 'rm');
    if (rmIndex < 0)
        return false;
    let recursiveOrForce = false;
    const targets = [];
    for (const token of tokens.slice(rmIndex + 1)) {
        if (token === '--')
            continue;
        if (token.startsWith('-') && token.length > 1) {
            if (token === '--recursive' || token === '--force' || /^-[a-z]*[rf][a-z]*$/i.test(token))
                recursiveOrForce = true;
            continue;
        }
        targets.push(token);
    }
    if (!recursiveOrForce)
        return false;
    const dangerousTarget = /^(?:\/|\/\*|~|~\/|~\/\*|\*|\$home|\$home\/|\$home\/\*|\$\{home\}|\$\{home\}\/|\$\{home\}\/\*|\/(?:home|users)(?:\/[^/]+)?\/?\*?|\/root\/?\*?|\/(?:bin|boot|dev|etc|lib|lib64|opt|proc|sbin|sys|usr|var)\/?\*?)$/i;
    return targets.some((target) => dangerousTarget.test(target));
}
const BLOCKED_RULES = [
    {
        rule: 'unix-recursive-delete-root',
        reason: 'recursive root/home deletion',
        test: (s) => isDangerousUnixRecursiveDelete(s),
    },
    {
        rule: 'windows-delete-system-drive',
        reason: 'recursive deletion of a drive or system directory',
        test: (s) => {
            const invocation = parseCmdDeleteInvocation(s);
            if (!invocation)
                return false;
            const recursive = invocation.flags.some((flag) => /^\/[a-z]*[sq][a-z]*$/.test(flag));
            return recursive && invocation.targets.some(isDangerousWindowsDeleteTarget);
        },
    },
    {
        rule: 'powershell-destructive-remove',
        reason: 'PowerShell recursive removal of a drive/profile/system path',
        test: (s) => {
            if (!/\bremove-item\b/i.test(s))
                return false;
            const recurse = /(?:^|\s)-(?:recurse|r)(?::\$true)?(?=\s|$)/i.test(s);
            const force = /(?:^|\s)-(?:force|f|fo)(?::\$true)?(?=\s|$)/i.test(s);
            if (!recurse || !force)
                return false;
            if (extractPowerShellRemoveTargets(s).some(isDangerousWindowsDeleteTarget))
                return true;
            // Unquoted paths containing spaces (e.g. C:\Program Files) are split by the tokenizer.
            return /(?:^|[\s"'])(?:[a-z]:)?\\(?:windows(?:\.old)?|program files(?: \(x86\))?|programdata)(?=\\|\s|$|["'])/i.test(s);
        },
    },
    {
        rule: 'disk-format',
        reason: 'disk formatting or partitioning',
        test: (s) => /^\s*(?:format(?:\.com)?\s+[a-z]:|diskpart\b|mkfs(?:\.\w+)?\b)/i.test(s),
    },
    {
        rule: 'raw-device-write',
        reason: 'raw block-device overwrite',
        test: (s) => /\bdd\s+[^\n]*\bof=\/dev\/(?:sd|hd|nvme|disk|mmcblk)/i.test(s),
    },
    {
        rule: 'system-power',
        reason: 'system shutdown/restart',
        test: (s) => /^\s*(?:shutdown\b|restart-computer\b|stop-computer\b)/i.test(s),
    },
    {
        rule: 'boot-or-registry-destruction',
        reason: 'boot configuration or machine registry modification',
        test: (s) => /^\s*(?:bcdedit\b|reg(?:\.exe)?\s+delete\s+(?:hklm|hkey_local_machine)\b)/i.test(s),
    },
    {
        rule: 'fork-bomb',
        reason: 'fork bomb',
        test: (s) => /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(s) || /%0\s*\|\s*%0/.test(s),
    },
];
const SAFE_PATTERNS = [
    { rule: 'read-git', test: (s) => /^\s*git\s+(?:status|log|diff|show|rev-parse|branch(?:\s+(?:-a|-r|-v|--list))?|remote\s+-v)\b/.test(s) },
    { rule: 'list-dir', test: (s) => /^\s*(?:ls|dir|get-childitem|gci)\b/i.test(s) },
    { rule: 'read-file', test: (s) => /^\s*(?:cat|type|get-content|head|tail|less|rg|grep|findstr|select-string)\b/i.test(s) },
    { rule: 'echo', test: (s) => /^\s*(?:echo|write-output|printf|pwd|get-location|where|which|node\s+--version|npm\s+--version|pnpm\s+--version)\b/i.test(s) },
    { rule: 'test-build', test: (s) => /^\s*(?:npm\s+(?:test|run\s+(?:test|build|typecheck|lint)|ls)|pnpm\s+(?:test|run\s+(?:test|build|typecheck|lint)|build|typecheck|lint|list)|yarn\s+(?:test|build)|npx\s+(?:vitest|tsc|eslint)|vitest|jest|tsc|mocha|pytest|node\s+--test)\b/i.test(s) },
];
const APPROVAL_RULES = [
    { rule: 'git-push-commit-write', reason: 'remote push or repository state mutation', test: (s) => /^\s*git\s+(?:push|commit|reset|clean|rebase|merge|checkout\s+--|restore|cherry-pick|tag\s+-d|branch\s+-[dDmM])\b/.test(s) },
    { rule: 'package-publish-install', reason: 'package publication or dependency installation', test: (s) => /^\s*(?:npm\s+(?:publish|install|i|ci|uninstall|update)|pnpm\s+(?:publish|add|install|i|remove|update)|yarn\s+(?:publish|add|install|remove)|npx\s+)/.test(s) },
    { rule: 'filesystem-mutation', reason: 'filesystem write/delete operation', test: (s) => /^\s*(?:rm|del|erase|rd|rmdir|remove-item|ri|mv|move|move-item|cp|copy|copy-item|touch|mkdir|md|new-item|set-content|add-content|out-file|tee|chmod|chown|ln|mklink)\b/.test(s) },
    { rule: 'network-write', reason: 'network request that may change remote state', test: (s) => /\b(?:curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm)\b/i.test(s) && /(?:-x\s*(?:post|put|delete|patch)\b|-method\s+(?:post|put|delete|patch)\b|--data\b|\s-d\b|\s-X\s*(?:POST|PUT|DELETE|PATCH))/i.test(s) },
    { rule: 'shell-redirection', reason: 'output redirection writes a file', test: (s) => /(?:^|[^>])>{1,2}(?!&)\s*\S/.test(s) },
];
/** Split a compound shell line into independently checked segments. */
export function splitCommandSegments(command) {
    return command.split(/&&|\|\||[;\n|]/).map((part) => part.trim()).filter(Boolean);
}
function compileExtraSafePatterns(patterns) {
    if (!patterns || patterns.length === 0)
        return [];
    const compiled = [];
    for (const item of patterns) {
        if (item instanceof RegExp) {
            compiled.push(new RegExp(item.source, item.flags.replace(/g/g, '')));
        }
        else if (typeof item === 'string' && item.trim() !== '') {
            try {
                compiled.push(new RegExp(item, 'i'));
            }
            catch {
                // Ignore invalid user-configured patterns instead of breaking command guards.
            }
        }
    }
    return compiled;
}
export function classifyCommandDetailed(command, extraSafePatterns) {
    const raw = String(command ?? '');
    const segments = splitCommandSegments(raw);
    if (!raw.trim() || segments.length === 0)
        return { level: 'approval', reason: 'empty or unrecognized command', rule: 'unknown' };
    for (const rule of BLOCKED_RULES) {
        if (rule.test(raw.toLowerCase(), raw.toLowerCase())) {
            return { level: 'blocked', reason: rule.reason, rule: rule.rule };
        }
    }
    for (const segment of segments) {
        for (const rule of BLOCKED_RULES) {
            if (rule.test(segment.toLowerCase(), raw.toLowerCase())) {
                return { level: 'blocked', reason: rule.reason, rule: rule.rule };
            }
        }
    }
    const extraSafe = compileExtraSafePatterns(extraSafePatterns);
    let usedExtraSafe = false;
    for (const segment of segments) {
        if (extraSafe.some((re) => re.test(segment))) {
            usedExtraSafe = true;
            continue;
        }
        for (const rule of APPROVAL_RULES) {
            if (rule.test(segment.toLowerCase()))
                return { level: 'approval', reason: rule.reason, rule: rule.rule };
        }
        if (!SAFE_PATTERNS.some((rule) => rule.test(segment))) {
            return { level: 'approval', reason: 'unrecognized command requires approval', rule: 'unknown-command' };
        }
    }
    if (usedExtraSafe) {
        return { level: 'safe', reason: 'matched safe allowlist or configured extraSafePatterns', rule: 'extra-safe-allowlist' };
    }
    return { level: 'safe', reason: 'read-only or standard build/test command', rule: 'safe-allowlist' };
}
/** Three-level command classifier: `safe`, `approval`, or `blocked`. */
export function classifyCommand(command, extraSafePatterns) {
    return classifyCommandDetailed(command, extraSafePatterns).level;
}
const BUILTIN_COMMAND_TOOL_NAMES = new Set(['bash', 'pwsh', 'shell', 'exec', 'terminal_exec', 'run_command']);
export function commandFromExecution(exec) {
    const name = typeof exec?.name === 'string' ? exec.name : '';
    const args = exec?.arguments ?? exec?.args;
    if (!args || typeof args !== 'object')
        return undefined;
    if (name === 'run_silent_command' || BUILTIN_COMMAND_TOOL_NAMES.has(name)) {
        return typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : undefined;
    }
    return undefined;
}
/**
 * Register a DSH tool guard that blocks clearly destructive commands for both
 * this plugin's silent shell and host shell tools. Approval-level commands are
 * left to the host's native approval pipeline (or our structured NEED_APPROVAL).
 */
export function installGlobalGuard(tools, options = {}) {
    if (typeof tools.guard !== 'function')
        return undefined;
    const enabled = options.enabled ?? true;
    const blockDangerous = options.blockDangerousCommands ?? true;
    const disposer = tools.guard((exec) => {
        if (!enabled || !blockDangerous)
            return undefined;
        const command = commandFromExecution(exec);
        if (!command)
            return undefined;
        const risk = classifyCommandDetailed(command);
        if (risk.level !== 'blocked')
            return undefined;
        return { reason: `Blocked by omni-agent guardrails (${risk.rule}): ${risk.reason}` };
    });
    return typeof disposer === 'function' ? disposer : undefined;
}
export function applyGuardrails(ctx, config = {}, runtime) {
    const install = (scope) => {
        const tools = scope.tools ?? (typeof scope.get === 'function' ? scope.get('tools') : undefined);
        if (!tools)
            return;
        const disposer = installGlobalGuard(tools, config);
        if (disposer) {
            runtime?.guardDisposers?.push(disposer);
        }
    };
    const tools = ctx.tools ?? (typeof ctx.get === 'function' ? ctx.get('tools') : undefined);
    if (tools)
        install(ctx);
    else if (typeof ctx.inject === 'function')
        ctx.inject(['tools'], (scope) => install(scope));
}
//# sourceMappingURL=guardrails.js.map