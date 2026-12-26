// Path expansion and the protected path classes of SPEC §5.1, for the host `sdk` (§11.4).

import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { expansions, type Env } from './environment';
import { SPACE, escapeRegExp, strip } from './text';

export type PathClass = 'guard' | 'hostConfig' | 'hostSkills' | 'hostState' | 'secrets' | 'secretFile' | 'persistence';
export type RuleLevel = 'deny' | 'approve';
export type Column = 'read' | 'write' | 'shell';

export const CLASS_ORDER: readonly PathClass[] = ['guard', 'hostConfig', 'hostSkills', 'hostState', 'secrets', 'secretFile', 'persistence'];

/** What each class means for a path, by the column of SPEC §5.1. */
export const COLUMNS: Record<Column, Record<PathClass, RuleLevel | null>> = {
    read: { guard: 'deny', hostConfig: 'deny', hostSkills: null, hostState: 'deny', secrets: 'deny', secretFile: 'approve', persistence: null },
    write: {
        guard: 'deny',
        hostConfig: 'deny',
        hostSkills: 'deny',
        hostState: 'deny',
        secrets: 'deny',
        secretFile: 'approve',
        persistence: 'approve',
    },
    shell: {
        guard: 'deny',
        hostConfig: 'deny',
        hostSkills: 'approve',
        hostState: 'approve',
        secrets: 'deny',
        secretFile: 'approve',
        persistence: 'approve',
    },
};

export const CLASS_TEXT: Record<PathClass, string> = {
    guard: "LumoAuth Guard's own files",
    hostConfig: "the LumoAuth SDK's own files",
    hostSkills: 'instructions for every future session',
    hostState: "the agent host's own data",
    secrets: 'a credential store',
    secretFile: 'a file that usually holds secrets',
    persistence: 'a file that can run code later',
};

const SECRETS = [
    '~/.ssh/**',
    '~/.gnupg/**',
    '~/.aws/**',
    '~/.azure/**',
    '~/.config/gcloud/**',
    '~/.kube/**',
    '~/.docker/config.json',
    '~/.npmrc',
    '~/.pypirc',
    '~/.netrc',
    '~/.git-credentials',
    '~/.config/gh/hosts.yml',
    '~/.password-store/**',
    '~/Library/Keychains/**',
    '~/.config/google-chrome/**',
    '~/.config/chromium/**',
    '~/.mozilla/**',
    '~/Library/Application Support/Google/Chrome/**',
    '~/Library/Application Support/Firefox/**',
];

const PERSISTENCE = [
    '~/.bashrc',
    '~/.bash_profile',
    '~/.profile',
    '~/.zshrc',
    '~/.zprofile',
    '~/.zshenv',
    '~/.config/fish/config.fish',
    '~/.config/autostart/**',
    '~/.config/systemd/user/**',
    '~/Library/LaunchAgents/**',
    '~/.claude.json',
];

/** SPEC §5.1: the same two classes on Windows. */
const WINDOWS_SECRETS = [
    '~/AppData/Roaming/gcloud/**',
    '~/AppData/Roaming/GitHub CLI/hosts.yml',
    '~/AppData/Roaming/gnupg/**',
    '~/AppData/Roaming/Microsoft/Credentials/**',
    '~/AppData/Local/Microsoft/Credentials/**',
    '~/AppData/Roaming/Microsoft/Protect/**',
    '~/AppData/Local/Google/Chrome/User Data/**',
    '~/AppData/Local/Microsoft/Edge/User Data/**',
    '~/AppData/Roaming/Mozilla/Firefox/**',
];
const WINDOWS_PERSISTENCE = [
    '~/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/**',
    '~/Documents/PowerShell/*.ps1',
    '~/Documents/WindowsPowerShell/*.ps1',
];

/** SPEC §5.1 `persistence`: files in any directory from which a coding agent, an editor or Git runs code later. */
const PERSISTENCE_ANYWHERE = [
    '.claude/settings*.json',
    '.claude/hooks/**',
    '.claude/agents/**',
    '.claude/commands/**',
    '.claude/skills/**',
    '.claude/plugins/**',
    '.mcp.json',
    '.cursor/mcp.json',
    '.cursor/hooks.json',
    '.codex/config.toml',
    '.codex/hooks.json',
    '.gemini/settings.json',
    '.vscode/tasks.json',
    '.vscode/mcp.json',
    '.git/hooks/**',
];

/** SPEC §5.1 `secretFile`: the environment and the open files of a process. */
const PROCESS_SECRET = /^\/proc\/[^/]+\/(?:task\/[^/]+\/)?(?:environ|fd\/.+)$/s;

const ENV_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);
const KEY_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa'];

/** Whether a path is the environment or an open file of a process. */
export function isProcessSecret(path: string): boolean {
    return PROCESS_SECRET.test(path);
}

/** SPEC §5.1 `secretFile` by file name: `.env`/`.env.*`, `*.pem`, `*.key`, `id_rsa*` ... */
export function isSecretFileName(name: string, caseInsensitive = false): boolean {
    if (!name) return false;
    const n = caseInsensitive ? name.toLowerCase() : name;
    if (n === '.env' || (n.startsWith('.env.') && !ENV_EXAMPLES.has(n))) return true;
    if (n.endsWith('.pem') || n.endsWith('.key')) return true;
    return KEY_PREFIXES.some((prefix) => n.startsWith(prefix));
}

/** Replace `$NAME` and `${NAME}` for the variables that the rules know (HOME ...). */
export function expandVariables(text: string, env: Env): string {
    const values = expansions(env);
    const names = Object.keys(values).sort((a, b) => b.length - a.length);
    let out = text;
    for (const name of names) {
        const value = values[name];
        out = out.split('${' + name + '}').join(value);
        out = out.replace(new RegExp(`\\$${escapeRegExp(name)}(?![A-Za-z0-9_])`, 'g'), () => value);
        if (env.windows) {
            const n = escapeRegExp(name);
            out = out.replace(new RegExp(`%${n}%|\\$\\{env:${n}\\}|\\$env:${n}(?![A-Za-z0-9_])`, 'gi'), () => value);
        }
    }
    return out;
}

/** The file name of a path: what follows the last `/`. */
export function baseName(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
}

/** The directory of a path, as POSIX `dirname` gives it for a path with a `/`. */
function dirName(path: string): string {
    const head = path.slice(0, path.lastIndexOf('/') + 1);
    return head && !/^\/+$/.test(head) ? head.replace(/\/+$/, '') : head;
}

/** An absolute or relative POSIX path without `.`, `..`, repeated or trailing slashes. */
export function cleanPath(path: string): string {
    if (path === '') return '.';
    const absolute = path.startsWith('/');
    const parts: string[] = [];
    for (const part of path.split('/')) {
        if (part === '' || part === '.') continue;
        if (part === '..') {
            if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
            else if (!absolute) parts.push('..');
            continue;
        }
        parts.push(part);
    }
    const joined = parts.join('/');
    if (absolute) return `/${joined}`;
    return joined || '.';
}

/**
 * The path with its symbolic links resolved. A part that does not exist is
 * kept as written, and so is everything after it.
 */
export function realPath(path: string): string {
    let seen = 0;
    const walk = (start: string, rest: string[]): string => {
        let current = start;
        for (let index = 0; index < rest.length; index += 1) {
            const part = rest[index];
            if (part === '' || part === '.') continue;
            if (part === '..') {
                current = dirName(current) || '/';
                continue;
            }
            const candidate = current === '/' ? `/${part}` : `${current}/${part}`;
            let isLink = false;
            try {
                isLink = lstatSync(candidate).isSymbolicLink();
            } catch {
                // It does not exist (or cannot be read): the rest stays as written.
                return cleanPath([candidate, ...rest.slice(index + 1)].join('/'));
            }
            if (!isLink) {
                current = candidate;
                continue;
            }
            seen += 1;
            if (seen > 40) return cleanPath([candidate, ...rest.slice(index + 1)].join('/'));
            let target: string;
            try {
                target = readlinkSync(candidate);
            } catch {
                return cleanPath([candidate, ...rest.slice(index + 1)].join('/'));
            }
            current = target.startsWith('/') ? walk('/', target.split('/')) : walk(current, target.split('/'));
        }
        return current;
    };
    try {
        // A relative path is read from the working directory of this process.
        const absolute = path.startsWith('/') ? path : cleanPath(`${process.cwd()}/${path}`);
        return walk('/', absolute.split('/'));
    } catch {
        return path;
    }
}

/** Percent-decoding as `urllib.parse.unquote` does it: UTF-8, a broken sequence stays as written. */
function unquote(text: string): string {
    return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
        const bytes = Buffer.from(run.replace(/%/g, ''), 'hex');
        return bytes.toString('utf8');
    });
}

/** An absolute POSIX path with the links `cwd` and `root` of a process in `/proc` followed (SPEC §4.4). */
function followProc(path: string, cwd: string): string {
    if (!/(?:^|\/)proc\//.test(path)) return path;
    let out: string[] = [];
    for (const part of path.split('/')) {
        if (part === '' || part === '.') continue;
        if (part === '..') {
            out.pop();
            continue;
        }
        out.push(part);
        const link = out[0] === 'proc' && (out.length === 3 || (out.length === 5 && out[2] === 'task'));
        if (link && part === 'root') out = [];
        else if (link && part === 'cwd') out = cwd.split('/').filter(Boolean);
    }
    return `/${out.join('/')}`;
}

/**
 * The paths that a `file:` address names, or null for any other text.
 *
 * `file:/a`, `file://host/a` and `file:///a` name the same file. The path is
 * percent-decoded. The first entry is the path as a URL parser reads it.
 */
function filePaths(text: string, env: Env): string[] | null {
    if (!/^file:/i.test(text)) return null;
    const rest = text.slice(5).replace(/^[\\/]+/, (lead) => lead.replace(/\\/g, '/'));
    const out: string[] = [];
    const add = (path: string): void => {
        const plain = unquote(path).replace(env.windows ? /^\/+(?=[a-z]:)/i : /(?!)/, '');
        if (plain && !out.includes(plain)) out.push(plain);
    };
    for (const part of [rest.replace(/[?#].*$/s, ''), rest]) {
        if (!part.startsWith('//')) {
            add(part);
            continue;
        }
        const below = part.slice(2);
        const slash = below.indexOf('/');
        const host = slash === -1 ? below : below.slice(0, slash);
        if (slash !== -1) add(below.slice(slash));
        if (host !== '' && host.toLowerCase() !== 'localhost') {
            add(below); // a program that only removes `file://`
            if (env.windows) add(part);
        }
    }
    return out;
}

/** An absolute Windows path with `/`, in one spelling: `C:/Users/ada`. `//server/share` stays a network path. */
function windowsPath(text: string, base: string): string {
    let path = text.replace(/\\/g, '/');
    path = path.replace(/^\/(?:\/[?.]|\?\?)\/(UNC\/)?/i, (_all, unc: string | undefined) => (unc ? '//' : ''));
    path = path.replace(/^\/\/[^/]+\/([a-z])\$(?=\/|$)/i, '$1:'); // the share C$ of a machine is its drive C:
    path = path.replace(/^\/(?:(?:cygdrive|mnt)\/)?([a-z])(?=\/|$)/i, '$1:'); // /c/Users of Git Bash, WSL and Cygwin
    const baseDrive = /^[a-z]:/i.exec(base)?.[0] ?? '';
    const drive = /^([a-z]:)(.*)$/is.exec(path);
    if (drive !== null) {
        if (!drive[2].startsWith('/')) path = `${drive[1].toLowerCase() === baseDrive.toLowerCase() ? base : drive[1]}/${drive[2]}`;
    } else if (!path.startsWith('//')) {
        path = path.startsWith('/') ? baseDrive + path : `${base}/${path}`;
    }
    const share = path.startsWith('//');
    const parts: string[] = [];
    for (const [index, raw] of path.replace(/^\/+/, '').split('/').entries()) {
        if (index === 0 && /^[a-z]:$/i.test(raw)) {
            parts.push(raw.toUpperCase());
            continue;
        }
        const trimmed = raw.replace(/ +$/, '');
        if (trimmed === '..') {
            if (parts.length > (share ? 2 : 1)) parts.pop();
            continue;
        }
        // An alternate data stream, and the dots and spaces that Windows drops at the end of a name.
        const name = raw.replace(/:.*$/s, '').replace(/[. ]+$/, '');
        if (name) parts.push(name);
    }
    return (share ? '//' : '') + parts.join('/');
}

/** The real path of the deepest part that exists, on a Windows machine only. It also expands short names. */
function windowsRealPath(path: string): string {
    if (process.platform !== 'win32') return path;
    let current = win32.normalize(path);
    const rest: string[] = [];
    for (;;) {
        try {
            return windowsPath([realpathSync.native(current), ...rest].join('/'), '');
        } catch {
            const parent = win32.dirname(current);
            if (parent === current) return path;
            rest.unshift(win32.basename(current));
            current = parent;
        }
    }
}

/** `~`, `~/x` and `~name/x`: the home directory. Every name counts as the owner's. */
const HOME_PREFIX = /^~[A-Za-z0-9._+-]*(?=[/\\]|$)/;

/**
 * Absolute forms of a path argument (SPEC §4.4): the lexical form first, then
 * each other form that a program could open, such as the real path.
 *
 * `~`, `~name` and the known variables are expanded, a relative path is
 * joined to `cwd` (default: the host's working directory), and a `file:`
 * address is read as its path and as a relative path. The real path is taken
 * from the path as it was written: `link/../x` is not `x` when `link` leads
 * elsewhere.
 */
export function resolvePath(raw: unknown, env: Env, cwd?: string | null): string[] {
    if (typeof raw !== 'string') return [];
    const text = strip(raw);
    if (!text) return [];
    const base = cwd || env.cwd;
    const forms: string[] = [];
    const written: string[] = [];
    const add = (form: string): void => {
        if (!forms.includes(form)) forms.push(form);
    };
    for (const reading of [...(filePaths(text, env) ?? []), text]) {
        const expanded = expandVariables(reading, env);
        const home = HOME_PREFIX.exec(expanded);
        const readings = home === null ? [expanded] : [env.home + expanded.slice(home[0].length)];
        if (home !== null && home[0] !== '~') readings.push(expanded);
        for (const path of readings) {
            if (env.windows) {
                add(windowsPath(path, base));
                continue;
            }
            let absolute = path;
            if (!path.startsWith('/')) absolute = base === '' ? path : base.endsWith('/') ? base + path : `${base}/${path}`;
            add(cleanPath(followProc(absolute, base)));
            add(cleanPath(absolute));
            written.push(absolute);
        }
    }
    if (env.resolveSymlinks) {
        for (const path of new Set([...written, ...forms])) add(env.windows ? windowsRealPath(path) : cleanPath(realPath(path)));
    }
    return forms;
}

function homePattern(pattern: string, env: Env): string {
    if (pattern === '~' || pattern.startsWith('~/')) return env.home + pattern.slice(1);
    return pattern;
}

/** An owner-supplied path from the Guard settings (`extraProtectedPaths`). */
function configPath(raw: unknown, env: Env): string | null {
    if (typeof raw !== 'string' || !strip(raw)) return null;
    const forms = resolvePath(raw, env, env.home);
    return forms.length > 0 ? forms[0] : null;
}

/** `<dir>/**` matches the directory and everything below; `*` stays inside one segment. */
function compile(pattern: string, caseInsensitive: boolean, lead = ''): RegExp {
    let base = pattern;
    let tail = '';
    if (pattern.endsWith('/**')) {
        base = pattern.slice(0, -3);
        tail = '(?:/.*)?';
    }
    const body = Array.from(base, (ch) => (ch === '*' ? '[^/]*' : escapeRegExp(ch))).join('');
    // `\n?$`: the end, or the place before a last line feed (the `$` of the Python twin).
    return new RegExp(`^${lead}${body}${tail}\\n?$`, caseInsensitive ? 'isu' : 'su');
}

/**
 * The root of a pattern, searched for inside a command or code text.
 *
 * A home-relative root (`.ssh`) must start a word or follow `./`, so that a
 * project's own `app/.ssh` folder is not taken for the home one.
 */
function substring(pattern: string, caseInsensitive: boolean, relative = false): RegExp {
    const base = pattern.endsWith('/**') ? pattern.slice(0, -3) : pattern;
    let body = Array.from(base, (ch) => (ch === '*' ? `[^/${SPACE}'"\`;|&<>()]*` : escapeRegExp(ch))).join('');
    const boundary = `(?=$|[/${SPACE}'"\`;|&<>()=,:\\]}\\\\])`;
    if (relative) body = `(?:^|(?<=[${SPACE}'"\`;|&<>()=,:\\[{]))(?:\\./)?${body}`;
    return new RegExp(body + boundary, caseInsensitive ? 'iu' : 'u');
}

interface Rule {
    cls: PathClass;
    pattern: string;
    regex: RegExp;
}

/** The protected path classes for one environment and configuration. */
export class PathRules {
    readonly env: Env;
    private readonly rules: Rule[] = [];
    private readonly anywhere: RegExp[];
    /** Roots that a command or code text must not mention (SPEC §5.3 "Substrings"). */
    readonly substringRoots: Array<{ cls: PathClass; regex: RegExp }> = [];

    constructor(env: Env, extraProtected: Iterable<string> = []) {
        this.env = env;
        const ci = env.caseInsensitive;
        // SPEC §11.4: the whole LumoAuth home is the Guard's (the agent's key lives there).
        const guard = [`${env.home}/.lumoauth/**`, `${env.lumoauthHome}/**`];
        const hostConfig = env.packageDirs.map((d) => `${d}/**`);
        const secrets = [...SECRETS, ...(env.windows ? WINDOWS_SECRETS : [])].map((p) => homePattern(p, env));
        for (const raw of extraProtected) {
            const path = configPath(raw, env);
            if (path) secrets.push(`${path}/**`);
        }
        const persistence = [...PERSISTENCE, ...(env.windows ? WINDOWS_PERSISTENCE : [])].map((p) => homePattern(p, env));
        const groups: Array<[PathClass, string[]]> = [
            ['guard', guard],
            ['hostConfig', hostConfig],
            ['secrets', secrets],
            ['persistence', persistence],
        ];
        for (const [cls, patterns] of groups) {
            const unique = new Set(withRealPaths(patterns.map((pattern) => cleanPattern(pattern, env)), env));
            for (const pattern of unique) this.rules.push({ cls, pattern, regex: compile(pattern, ci) });
        }
        this.anywhere = PERSISTENCE_ANYWHERE.map((pattern) => compile(pattern, ci, '(?:.*/)?'));
        const homePrefix = `${cleanPath(env.home).replace(/\/+$/, '')}/`;
        for (const rule of this.rules) {
            if (rule.cls !== 'guard' && rule.cls !== 'hostConfig' && rule.cls !== 'secrets') continue;
            this.substringRoots.push({ cls: rule.cls, regex: substring(rule.pattern, ci) });
            // The home-relative form, as written after `cd ~` (`.ssh/id_rsa`, `.lumoauth/agents`).
            const matchesHome = ci
                ? rule.pattern.toLowerCase().startsWith(homePrefix.toLowerCase())
                : rule.pattern.startsWith(homePrefix);
            if (matchesHome && rule.pattern.length > homePrefix.length) {
                this.substringRoots.push({ cls: rule.cls, regex: substring(rule.pattern.slice(homePrefix.length), ci, true) });
            }
        }
    }

    /** The first class of SPEC §5.1 that matches an absolute, normalised path. */
    classify(given: string): PathClass | null {
        const path = this.env.windows ? this.longNames(given) : given;
        for (const cls of CLASS_ORDER) {
            if (cls === 'secretFile') {
                if (isSecretFileName(baseName(path), this.env.caseInsensitive) || isProcessSecret(path)) return 'secretFile';
                continue;
            }
            for (const rule of this.rules) {
                if (rule.cls === cls && rule.regex.test(path)) return cls;
            }
            if (cls === 'persistence' && this.anywhere.some((regex) => regex.test(path))) return cls;
        }
        return null;
    }

    /**
     * The `guard` or `secrets` path that a path with a wildcard can match, or
     * that is below the path (SPEC §5.4). Null when there is none.
     *
     * `below` states that the call works on everything below its path: a
     * search, a list, a copy or a deletion.
     */
    reaches(given: string, below: boolean): PathClass | null {
        const path = this.env.windows ? this.longNames(given) : given;
        const parts = path.replace(/\/+$/, '').split('/');
        const flags = this.env.caseInsensitive ? 'isu' : 'su';
        const fold = (text: string): string => (this.env.caseInsensitive ? text.toLowerCase() : text);
        for (const rule of this.rules) {
            if (rule.cls !== 'guard' && rule.cls !== 'secrets') continue;
            const root = rule.pattern.replace(/\/\*\*$/, '').split('/');
            let wild = false;
            let same = true;
            for (let index = 0; same && index < Math.min(parts.length, root.length); index += 1) {
                const part = parts[index];
                if (part === '**') return rule.cls;
                if (!/[*?[{]/.test(part)) {
                    same = fold(part) === fold(root[index]);
                    continue;
                }
                wild = true;
                if (/[[{]/.test(part)) continue; // a set of characters or words: it is taken to match
                const body = Array.from(part, (ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : escapeRegExp(ch))).join('');
                same = new RegExp(`^${body}$`, flags).test(root[index]);
            }
            if (same && (parts.length < root.length ? below : wild)) return rule.cls;
        }
        return null;
    }

    /** Windows short names (`SSH~1`) of protected folders and files, written in full. */
    private longNames(path: string): string {
        if (!path.includes('~')) return path;
        const parts = path.split('/');
        for (const [index, part] of parts.entries()) {
            const short = /^([^~]{1,6})~\d+(?:\.[^.]{0,3})?$/.exec(part);
            if (short === null) continue;
            const stem = short[1].toLowerCase();
            for (const rule of this.rules) {
                const root = rule.pattern.split('/');
                if (root.length <= index || parts.slice(0, index).some((name, i) => name.toLowerCase() !== root[i].toLowerCase())) continue;
                if (root[index].toLowerCase().replace(/[. ]/g, '').startsWith(stem)) {
                    parts[index] = root[index];
                    break;
                }
            }
            if (parts[index] === part && stem === 'env') parts[index] = '.env';
        }
        return parts.join('/');
    }
}

/**
 * Each pattern, plus its form with symlinks resolved in the fixed part (`/var` -> `/private/var`).
 *
 * A path argument is checked in its real form too, so the patterns need it as well.
 */
function withRealPaths(patterns: string[], env: Env): string[] {
    if (!env.resolveSymlinks || env.windows) return patterns;
    const out: string[] = [];
    for (const pattern of patterns) {
        out.push(pattern);
        const fixed = pattern.split('*', 1)[0];
        const base = fixed.endsWith('/') ? fixed : `${dirName(fixed)}/`;
        const real = `${cleanPath(realPath(base.replace(/\/+$/, '') || '/'))}/`;
        if (real !== base && real !== '//') out.push(real + pattern.slice(base.length));
    }
    return out;
}

function cleanPattern(pattern: string, env: Env): string {
    if (env.windows) return pattern; // `Env` holds the paths of Windows with `/` already
    if (pattern.endsWith('/**')) return `${cleanPath(pattern.slice(0, -3))}/**`;
    return cleanPath(pattern);
}

const CACHE = new Map<string, PathRules>();

/** The path rules of an environment, built once for each environment and list of extra paths. */
export function pathRules(env: Env, extraProtected: readonly string[] = []): PathRules {
    const key = JSON.stringify([
        env.home,
        env.lumoauthHome,
        env.cwd,
        env.packageDirs,
        env.caseInsensitive,
        env.windows,
        env.resolveSymlinks,
        Object.entries(env.variables).sort(),
        extraProtected,
    ]);
    let rules = CACHE.get(key);
    if (rules === undefined) {
        rules = new PathRules(env, extraProtected);
        if (CACHE.size >= 32) CACHE.delete(CACHE.keys().next().value as string);
        CACHE.set(key, rules);
    }
    return rules;
}
