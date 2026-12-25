// Path expansion and the protected path classes of SPEC §5.1, for the host `sdk` (§11.4).

import { lstatSync, readlinkSync } from 'node:fs';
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
    persistence: 'a file that runs at login or start-up',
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
];

const ENV_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);
const KEY_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa'];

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

/**
 * Absolute forms of a path argument: the lexical form, plus the real path when it differs.
 *
 * `~`, `$HOME` and `${HOME}` are expanded, a relative path is joined to
 * `cwd` (default: the host's working directory), `..` is resolved lexically
 * and, when the path exists on this machine, symlinks too.
 */
export function resolvePath(raw: unknown, env: Env, cwd?: string | null): string[] {
    if (typeof raw !== 'string') return [];
    let text = strip(raw);
    if (!text) return [];
    if (text.toLowerCase().startsWith('file://')) {
        text = unquote(text.slice(7));
        if (text.toLowerCase().startsWith('localhost/')) text = text.slice(9);
    }
    text = expandVariables(text, env);
    if (text === '~' || text.startsWith('~/')) text = env.home + text.slice(1);
    const base = cwd || env.cwd;
    if (!text.startsWith('/')) text = base === '' ? text : base.endsWith('/') ? base + text : `${base}/${text}`;
    const lexical = cleanPath(text);
    const forms = [lexical];
    if (env.resolveSymlinks) {
        const real = realPath(lexical);
        if (real !== lexical) forms.push(cleanPath(real));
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
function compile(pattern: string, caseInsensitive: boolean): RegExp {
    let base = pattern;
    let tail = '';
    if (pattern.endsWith('/**')) {
        base = pattern.slice(0, -3);
        tail = '(?:/.*)?';
    }
    const body = Array.from(base, (ch) => (ch === '*' ? '[^/]*' : escapeRegExp(ch))).join('');
    // `\n?$`: the end, or the place before a last line feed (the `$` of the Python twin).
    return new RegExp(`^${body}${tail}\\n?$`, caseInsensitive ? 'isu' : 'su');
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
    /** Roots that a command or code text must not mention (SPEC §5.3 "Substrings"). */
    readonly substringRoots: Array<{ cls: PathClass; regex: RegExp }> = [];

    constructor(env: Env, extraProtected: Iterable<string> = []) {
        this.env = env;
        const ci = env.caseInsensitive;
        // SPEC §11.4: the whole LumoAuth home is the Guard's (the agent's key lives there).
        const guard = [`${env.home}/.lumoauth/**`, `${env.lumoauthHome}/**`];
        const hostConfig = env.packageDirs.map((d) => `${d}/**`);
        const secrets = SECRETS.map((p) => homePattern(p, env));
        for (const raw of extraProtected) {
            const path = configPath(raw, env);
            if (path) secrets.push(`${path}/**`);
        }
        const persistence = PERSISTENCE.map((p) => homePattern(p, env));
        const groups: Array<[PathClass, string[]]> = [
            ['guard', guard],
            ['hostConfig', hostConfig],
            ['secrets', secrets],
            ['persistence', persistence],
        ];
        for (const [cls, patterns] of groups) {
            const unique = new Set(withRealPaths(patterns.map(cleanPattern), env));
            for (const pattern of unique) this.rules.push({ cls, pattern, regex: compile(pattern, ci) });
        }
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
    classify(path: string): PathClass | null {
        for (const cls of CLASS_ORDER) {
            if (cls === 'secretFile') {
                if (isSecretFileName(baseName(path), this.env.caseInsensitive)) return 'secretFile';
                continue;
            }
            for (const rule of this.rules) {
                if (rule.cls === cls && rule.regex.test(path)) return cls;
            }
        }
        return null;
    }
}

/**
 * Each pattern, plus its form with symlinks resolved in the fixed part (`/var` -> `/private/var`).
 *
 * A path argument is checked in its real form too, so the patterns need it as well.
 */
function withRealPaths(patterns: string[], env: Env): string[] {
    if (!env.resolveSymlinks) return patterns;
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

function cleanPattern(pattern: string): string {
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
