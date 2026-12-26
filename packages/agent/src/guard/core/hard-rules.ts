// Hard rules (SPEC §5, and §11.4 for the host `sdk`): what no setting, capability or approval can lift.
//
// Two outcomes: `deny` (the call is blocked) and `approve` (a person must
// approve this call even when the capability is granted). The shell and code
// scan (§5.3) is a tripwire, not a sandbox.

import { existsSync } from 'node:fs';
import type { Classification } from './classify';
import { sdkCatalog } from './contract';
import type { Env } from './environment';
import {
    CLASS_TEXT,
    COLUMNS,
    baseName,
    expandVariables,
    isProcessSecret,
    isSecretFileName,
    pathRules,
    resolvePath,
    type Column,
    type PathRules,
    type RuleLevel,
} from './paths';
import { BOUNDARY, SPACE, WORD, escapeRegExp, strip } from './text';

const MAX_TOKENS = 20000;
const MAX_PATH_TOKENS = 4000;
const LIMIT = 'the call holds more than the Guard can check';

export interface HardRule {
    /** "deny", "approve" or null. */
    rule: RuleLevel | null;
    /** A path class, "command", "tool", "tree" or "limit". */
    cls: string | null;
    detail: string;
}

export const NO_RULE: HardRule = Object.freeze({ rule: null, cls: null, detail: '' });

function rule(level: RuleLevel, cls: string, detail: string): HardRule {
    return { rule: level, cls, detail };
}

/** Deny over approve over nothing; the first result of the strongest kind wins. */
export function strictest(results: Iterable<HardRule>): HardRule {
    let firstApprove: HardRule | null = null;
    for (const result of results) {
        if (result.rule === 'deny') return result;
        if (result.rule === 'approve' && firstApprove === null) firstApprove = result;
    }
    return firstApprove ?? NO_RULE;
}

// ── Shell text ───────────────────────────────────────────────────────────────

const S = SPACE;
const NOT_SPACE = `[^${S}]`;
const TOKEN_SPLIT = new RegExp(`[${S};|&<>()'"\`=]+`, 'u');
// `~name/` counts as the owner's home too, whatever the name is (SPEC §4.4).
const TILDE = new RegExp(`(^|[${S};|&<>()'"\`=:,\\[{])~(?:(?=[/\\\\${S};|&<>()'"\`,\\]}]|$)|[A-Za-z0-9._+-]+(?=[/\\\\]))`, 'gu');

/** Expand `$HOME`, `${HOME}` (and the other known variables) and `~` at word starts. */
export function expandShellText(text: string, env: Env): string {
    const expanded = expandVariables(text, env);
    return expanded.replace(TILDE, (_match, lead: string) => lead + env.home);
}

function pathLike(token: string, env: Env): boolean {
    if (token.includes('/') || (env.windows && token.includes('\\')) || token.startsWith('~') || token.startsWith('.')) return true;
    return isSecretFileName(baseName(token), env.caseInsensitive);
}

function pathResults(forms: Iterable<string>, rules: PathRules, column: Column): HardRule[] {
    const out: HardRule[] = [];
    for (const form of forms) {
        const cls = rules.classify(form);
        if (column === 'shell' && cls === 'secretFile' && isProcessSecret(form)) {
            out.push(rule('approve', 'command', "reads a process's environment or open files"));
            continue;
        }
        if (cls === null) {
            // A wildcard that can match a protected path: a person looks at it.
            const reached = rules.reaches(form, false);
            if (reached !== null) out.push(rule('approve', 'tree', `can match ${CLASS_TEXT[reached]} (${form})`));
            continue;
        }
        const level = COLUMNS[column][cls];
        if (level !== null) out.push(rule(level, cls, `${CLASS_TEXT[cls]} (${form})`));
    }
    return out;
}

// Words and separators of a command or code text. Quotes, commas and brackets
// are dropped so that `execFile("npm", ["uninstall", "@lumoauth/agent"])` reads as words.
const LEX = new RegExp(`\\$\\(|[;|&()\`\\n{}]|[^${S};|&()\`'",\\[\\]{}]+`, 'gu');
const SEPARATORS = new Set(['$(', ';', '|', '&', '(', ')', '`', '\n', '{', '}']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPERS = new Set([
    'sudo',
    'doas',
    'env',
    'nohup',
    'exec',
    'command',
    'builtin',
    'time',
    'nice',
    'ionice',
    'timeout',
    'stdbuf',
    'setsid',
    'xargs',
    'watch',
    'strace',
    'chrt',
    'taskset',
    'unbuffer',
]);
const WRAPPER_VALUE_OPTIONS = new Set(['-u', '-g', '-U', '-C', '-h', '-p', '-r', '-t', '-D', '-n', '-c', '-s', '-k']);
const PYTHON = /^python[0-9.]*$/;
const PIP = /^pip[0-9.]*$/;
const DIGITS = /^\p{Nd}+$/u;

const PIP_VERBS = new Set(['install', 'uninstall', 'upgrade', 'reinstall', 'remove', 'add', 'inject', 'sync']);
const NPM = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const NPM_VERBS = new Set(['install', 'i', 'add', 'uninstall', 'remove', 'rm', 'update', 'upgrade', 'link']);
const SPECIFIER = /[[<>=!~;@ ]/;

interface HostRules {
    pythonPackages: Set<string>;
    npmPackages: Set<string>;
    adminCommands: Set<string>;
    adminModules: Set<string>;
    envSet: RegExp;
}

let hostRules: HostRules | undefined;

function host(): HostRules {
    if (hostRules === undefined) {
        const data = sdkCatalog();
        const names = data.protectedVariables.map(escapeRegExp).join('|');
        const b = BOUNDARY;
        const envSet = new RegExp(
            `(?<![A-Za-z0-9_$])(?:${names})(?:['"][${S}]*\\]|\\])?[${S}]*=(?!=)` +
                `|${b}(?:export|setenv|declare[${S}]+-x|typeset[${S}]+-x)[${S}]+(?:-[${WORD}]+[${S}]+)*(?:${names})${b}` +
                `|${b}(?:putenv|setdefault|setenv|SetEnvironmentVariable)[${S}]*\\([${S}]*['"](?:${names})['"]` +
                `|['"](?:${names})['"][${S}]*:`,
            'u',
        );
        hostRules = {
            pythonPackages: new Set(data.packages.python),
            npmPackages: new Set(data.packages.npm),
            adminCommands: new Set(data.adminCommands),
            adminModules: new Set(data.adminModules),
            envSet,
        };
    }
    return hostRules;
}

const PROC_ENVIRON = new RegExp(`/proc/[^/${S}'"]+/(?:task/[^/${S}'"]+/)?(?:environ|fd/)`, 'u');
const PIPE_TO_SHELL = new RegExp(
    `\\|[${S}]*(?:sudo[${S}]+(?:-${NOT_SPACE}+[${S}]+)*)?(?:env[${S}]+(?:${NOT_SPACE}+=${NOT_SPACE}*[${S}]+)*)?(?:${NOT_SPACE}*/)?` +
        `(?:sh|bash|zsh|dash|ksh|fish|python[0-9.]*|node|perl|ruby|php|pwsh)(?![${WORD}.\\-])`,
    'u',
);
const DECODE = new RegExp(
    `${BOUNDARY}base64[${S}]+(?:-[${WORD}]+[${S}]+)*(?:-[${WORD}]*[dD][${WORD}]*|--decode)${BOUNDARY}` +
        `|${BOUNDARY}xxd[${S}]+(?:-[${WORD}]+[${S}]+)*-r${BOUNDARY}` +
        `|${BOUNDARY}openssl[${S}]+[^\\n]*-d${BOUNDARY}`,
    'u',
);
const RUN_WORD = new RegExp(`${BOUNDARY}(?:sh|bash|eval|exec)${BOUNDARY}`, 'u');

/** The simple commands of a text, and whether that is all of them. */
function simpleCommands(text: string): [string[][], boolean] {
    const commands: string[][] = [];
    let current: string[] = [];
    let index = 0;
    for (const match of text.matchAll(LEX)) {
        if (index >= 2 * MAX_TOKENS) return [commands, false];
        index += 1;
        const word = match[0];
        if (SEPARATORS.has(word)) {
            if (current.length > 0) commands.push(current);
            current = [];
        } else {
            current.push(word);
        }
    }
    if (current.length > 0) commands.push(current);
    return [commands, true];
}

function base(word: string): string {
    return baseName(word.replace(/\/+$/, '')).toLowerCase();
}

/** The program of a simple command and its arguments, past assignments and wrappers. */
function program(words: string[]): [string, string[]] {
    let i = 0;
    while (i < words.length) {
        const word = words[i];
        if (ASSIGNMENT.test(word)) {
            i += 1;
            continue;
        }
        if (WRAPPERS.has(base(word))) {
            i += 1;
            while (i < words.length && (words[i].startsWith('-') || DIGITS.test(words[i]) || ASSIGNMENT.test(words[i]))) {
                if (WRAPPER_VALUE_OPTIONS.has(words[i]) && i + 1 < words.length) i += 1;
                i += 1;
            }
            continue;
        }
        break;
    }
    if (i >= words.length) return ['', []];
    let name = base(words[i]);
    const args = words.slice(i + 1);
    if (PYTHON.test(name) && args.includes('-m')) {
        const moduleIndex = args.indexOf('-m') + 1;
        if (moduleIndex < args.length) {
            const module = args[moduleIndex].toLowerCase();
            const rest = args.slice(moduleIndex + 1);
            if (host().adminModules.has(module)) return ['lumoauth-guard', rest];
            if (module === 'pip' || module === 'pip3') return ['pip', rest];
        }
    }
    const runner = name === 'npx' || name === 'bunx';
    if (runner || (NPM.has(name) && args.length > 0 && ['exec', 'dlx', 'x'].includes(args[0]))) {
        const rest = (runner ? args : args.slice(1)).filter((a) => !a.startsWith('-'));
        if (rest.length > 0 && host().adminCommands.has(base(rest[0]))) return ['lumoauth-guard', rest.slice(1)];
    }
    if (name === 'uv' && args.length > 0 && (args[0] === 'pip' || args[0] === 'tool')) return ['pip', args.slice(1)];
    if (name.endsWith('.exe')) name = name.slice(0, -4);
    return [name, args];
}

/** The package of `packages` that an argument names, with or without extras or a version. */
function namesPackage(args: string[], packages: Set<string>): string | null {
    for (const arg of args) {
        if (arg.startsWith('-')) continue;
        const normalized = arg.toLowerCase().replace(/_/g, '-').split(SPECIFIER)[0];
        if (packages.has(normalized)) return normalized;
    }
    return null;
}

function count(text: string, mark: string): number {
    return text.split(mark).length - 1;
}

const SHORT_RECURSIVE = /^-[A-Za-z]*[rRa]/;
const ALWAYS_TREE = new Set(['mv', 'shred', 'tar', 'zip', '7z', 'rsync', 'rg', 'ag', 'ack']);
const INTO_LAST = new Set(['mv', 'cp', 'scp', 'rsync']);
const RECURSIVE_TREE = new Set(['rm', 'cp', 'scp', 'chmod', 'chown', 'chgrp', 'grep', 'egrep', 'fgrep', 'zgrep']);
const FIND_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-x', '-X', '--exec', '--exec-batch']);

/** SPEC §5.4: whether a command reads, copies, moves or deletes everything below its paths. */
function worksOnTree(name: string, args: string[]): boolean {
    if (ALWAYS_TREE.has(name)) return true;
    if (name === 'find' || name === 'fd') return args.some((arg) => FIND_ACTIONS.has(arg));
    if (!RECURSIVE_TREE.has(name)) return false;
    return args.some((arg) => SHORT_RECURSIVE.test(arg) || arg === '--recursive' || arg === '--archive');
}

function treeResults(paths: Iterable<string>, rules: PathRules): HardRule[] {
    const out: HardRule[] = [];
    for (const path of paths) {
        const reached = rules.reaches(path, true);
        if (reached !== null) out.push(rule('approve', 'tree', `works on a folder that holds ${CLASS_TEXT[reached]} (${path})`));
    }
    return out;
}

/** SPEC §5.3 command patterns, on the expanded text. */
export function commandPatterns(text: string, tainted: boolean): HardRule[] {
    const results: HardRule[] = [];
    const rules = host();
    for (const words of simpleCommands(text)[0]) {
        const [name, args] = program(words);
        if (!name) continue;
        const lowered = args.map((a) => a.toLowerCase());
        if (rules.adminCommands.has(name)) {
            results.push(rule('deny', 'command', "runs the LumoAuth Guard's own command"));
        } else if (PIP.test(name) || ['pipx', 'poetry', 'pdm', 'conda'].includes(name)) {
            if (lowered.some((a) => PIP_VERBS.has(a))) {
                const found = namesPackage(args, rules.pythonPackages);
                if (found) results.push(rule('deny', 'command', `installs, removes or updates ${found}`));
            }
        } else if (NPM.has(name)) {
            if (lowered.some((a) => NPM_VERBS.has(a))) {
                for (const arg of lowered) {
                    const versioned = count(arg, '@') > (arg.startsWith('@') ? 1 : 0);
                    const packageName = versioned ? arg.slice(0, arg.lastIndexOf('@')) : arg;
                    if (rules.npmPackages.has(packageName)) {
                        results.push(rule('deny', 'command', `installs, removes or updates ${packageName}`));
                        break;
                    }
                }
            }
        } else if (name === 'crontab') {
            const remaining = [...args];
            const user = remaining.indexOf('-u');
            if (user !== -1) remaining.splice(user, 2);
            if (remaining.some((a) => ['-e', '-r', '-i', '-'].includes(a)) || remaining.some((a) => !a.startsWith('-'))) {
                results.push(rule('approve', 'command', 'changes the crontab'));
            }
        } else if (name === 'at' || name === 'batch') {
            results.push(rule('approve', 'command', 'schedules a command with `at`'));
        }
    }
    if (PROC_ENVIRON.test(text)) results.push(rule('approve', 'command', "reads a process's environment or open files"));
    if (tainted) {
        if (PIPE_TO_SHELL.test(text)) {
            results.push(rule('approve', 'command', 'pipes text into a shell or interpreter after untrusted input'));
        } else if (DECODE.test(text) && RUN_WORD.test(text)) {
            results.push(rule('approve', 'command', 'decodes and runs text after untrusted input'));
        }
    }
    return results;
}

/** SPEC §5.3 for one command or code text: tokens, substrings and command patterns. */
export function scanCommand(text: string, env: Env, cwd: string, tainted: boolean, rules: PathRules): HardRule[] {
    const results: HardRule[] = [];
    if (host().envSet.test(text)) {
        results.push(rule('deny', 'command', 'changes an environment variable that controls the Guard'));
    }
    const expanded = expandShellText(text, env);
    let checked = 0;
    for (const [index, token] of expanded.split(TOKEN_SPLIT).entries()) {
        if (index >= MAX_TOKENS || checked >= MAX_PATH_TOKENS) {
            results.push(rule('approve', 'limit', LIMIT));
            break;
        }
        if (!token || !pathLike(token, env)) continue;
        checked += 1;
        results.push(...pathResults(resolvePath(token, env, cwd), rules, 'shell'));
    }
    // On Windows a path in code can have `\\` twice for each separator.
    const searched = env.windows ? expanded.replace(/[\\/]+/g, '/') : expanded;
    for (const root of rules.substringRoots) {
        const found = root.regex.exec(searched);
        if (found) results.push(rule('deny', root.cls, `${CLASS_TEXT[root.cls]} (${found[0]})`));
    }
    results.push(...commandPatterns(expanded, tainted));
    const [commands, complete] = simpleCommands(expanded);
    if (!complete) results.push(rule('approve', 'limit', LIMIT));
    for (const words of commands) {
        const [name, args] = program(words);
        if (!worksOnTree(name, args)) continue;
        const operands = args.filter((arg) => !arg.startsWith('-'));
        // The last operand of a copy or a move is the folder that gets the files.
        if (INTO_LAST.has(name) && operands.length > 1) operands.pop();
        for (const operand of operands) results.push(...treeResults(resolvePath(operand, env, cwd), rules));
    }
    return results;
}

// ── Entry point ─────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The working directory of a command: the `workdir`/`cwd` argument, else the process's. */
function workdir(args: Record<string, unknown>, env: Env): string {
    for (const name of ['workdir', 'cwd']) {
        const value = Object.prototype.hasOwnProperty.call(args, name) ? args[name] : undefined;
        if (typeof value === 'string' && strip(value)) {
            const forms = resolvePath(value, env);
            if (forms.length > 0) return forms[0];
        }
    }
    return env.cwd;
}

/** The hard rule for one call: the strictest of the path and command rules (SPEC §5, §11.4). */
export function evaluate(
    classification: Classification,
    rawArgs: unknown,
    env: Env,
    options: { tainted?: boolean; extraProtected?: readonly string[] } = {},
): HardRule {
    const args = isRecord(rawArgs) ? rawArgs : {};
    const rules = pathRules(env, options.extraProtected ?? []);
    const results: HardRule[] = [];
    let column: Column;
    if (classification.commandNames.length > 0) column = 'shell';
    else if (classification.risk === 'read') column = 'read';
    else column = 'write';
    results.push(...pathResults(classification.pathForms, rules, column));
    // §4.4: a text that does not look like a path counts when it names a protected one below the working directory.
    const found = new Map<string, boolean>();
    /** Whether the first part of a relative text exists: only then can its real path differ. */
    const exists = (text: string): boolean => {
        const first = text.split(/[\\/]/, 1)[0];
        let known = found.get(first);
        if (known === undefined) {
            known = first !== '' && existsSync(`${env.cwd}/${first}`);
            found.set(first, known);
        }
        return known;
    };
    const lexical = { ...env, resolveSymlinks: false };
    const here = rules.classify(env.cwd);
    for (const text of classification.otherTexts) {
        const forms = resolvePath(text, env.resolveSymlinks && exists(strip(text)) ? env : lexical);
        const strict = pathResults(forms, rules, column).filter((item) => item.cls === 'guard' || item.cls === 'hostConfig' || item.cls === 'secrets');
        // In a working directory that is protected itself, every such text would be below a protected path.
        results.push(...strict.filter((item) => item.cls !== here));
    }
    results.push(...treeResults(classification.treePaths, rules));
    if (classification.incomplete) results.push(rule('approve', 'limit', LIMIT));
    if (classification.commandTexts.length > 0) {
        const cwd = workdir(args, env);
        for (const text of classification.commandTexts) results.push(...scanCommand(text, env, cwd, options.tainted === true, rules));
    }
    return strictest(results);
}
