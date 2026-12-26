// The machine that the rules look at: home, LumoAuth home, working directory.
//
// The rules never read `process.env` directly; they get an `Env`. The
// runtime builds one from the real process (`currentEnv()`), the tests build
// one from `vectors/environment.json`.

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Env {
    home: string;
    /** Where LumoAuth keeps the agent's key and settings (SPEC §11.2). */
    lumoauthHome: string;
    cwd: string;
    /** The install directories of the SDK itself (SPEC §11.4 `hostConfig`). */
    packageDirs: readonly string[];
    caseInsensitive: boolean;
    /** Paths are Windows paths: drive letters, `\\`, network shares, short names (SPEC §4.4). */
    windows: boolean;
    resolveSymlinks: boolean;
    /** Extra variables that path expansion replaces (`$XDG_CONFIG_HOME` ...). */
    variables: Readonly<Record<string, string>>;
}

/** An `Env` from its required members; the others get their defaults. */
export function makeEnv(values: Pick<Env, 'home' | 'lumoauthHome' | 'cwd'> & Partial<Env>): Env {
    return slashed({
        packageDirs: [],
        caseInsensitive: false,
        windows: false,
        resolveSymlinks: true,
        variables: {},
        ...values,
    });
}

/** On Windows the rules compare paths that are written with `/`. */
function slashed(env: Env): Env {
    if (!env.windows) return env;
    const fix = (path: string): string => path.replace(/\\/g, '/').replace(/(?!^)\/+$/, '');
    const variables = Object.fromEntries(Object.entries(env.variables).map(([name, value]) => [name, fix(value)]));
    return {
        ...env,
        home: fix(env.home),
        lumoauthHome: fix(env.lumoauthHome),
        cwd: fix(env.cwd),
        packageDirs: env.packageDirs.map(fix),
        variables,
    };
}

/** The variables that Windows programs expand, below the home directory. */
const WINDOWS_VARIABLES: Readonly<Record<string, string>> = {
    USERPROFILE: '',
    HOMEPATH: '',
    APPDATA: '/AppData/Roaming',
    LOCALAPPDATA: '/AppData/Local',
};

/** Variable name -> value for `$NAME` / `${NAME}` expansion. */
export function expansions(env: Env): Record<string, string> {
    const values: Record<string, string> = { HOME: env.home, LUMOAUTH_HOME: env.lumoauthHome };
    for (const [name, value] of Object.entries(env.variables)) {
        if (value && !(name in values)) values[name] = value;
    }
    if (env.windows) {
        for (const [name, below] of Object.entries(WINDOWS_VARIABLES)) if (!(name in values)) values[name] = env.home + below;
    }
    return values;
}

/** `$LUMOAUTH_HOME`, else `~/.lumoauth` (sdk-contract `env.json`). */
export function defaultLumoauthHome(home?: string, environ: Record<string, string | undefined> = process.env): string {
    const userHome = home || homedir();
    const override = (environ.LUMOAUTH_HOME ?? '').trim();
    if (override) {
        const expanded = override === '~' ? userHome : override.startsWith('~/') ? userHome + override.slice(1) : override;
        return resolve(expanded);
    }
    return join(userHome, '.lumoauth');
}

/**
 * Where the SDK's code is installed: the `@lumoauth` directory of `node_modules`
 * that holds this package, or the package directory of a source checkout.
 */
export function packageInstallDirs(): string[] {
    let here: string | undefined;
    try {
        // The CommonJS build has __dirname; the ES module build has import.meta.url.
        here = typeof __dirname === 'string' ? __dirname : dirname(fileURLToPath(import.meta.url));
    } catch {
        here = undefined;
    }
    if (!here) return [];
    // The code is at <package>/dist/guard/...: go up to the directory of the package.
    let directory = here;
    for (let depth = 0; depth < 6; depth += 1) {
        if (existsSync(join(directory, 'package.json'))) {
            // In node_modules the scope directory holds @lumoauth/shared too, which the SDK needs.
            const parent = dirname(directory);
            return [basename(parent) === '@lumoauth' ? parent : directory];
        }
        const parent = dirname(directory);
        if (parent === directory) break;
        directory = parent;
    }
    return [here];
}

/** The environment of this process right now. */
export function currentEnv(): Env {
    const home = homedir();
    const variables: Record<string, string> = {};
    for (const name of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) {
        const value = (process.env[name] ?? '').trim();
        if (value) variables[name] = value;
    }
    let cwd: string;
    try {
        cwd = process.cwd();
    } catch {
        cwd = home;
    }
    return slashed({
        home,
        lumoauthHome: defaultLumoauthHome(home),
        cwd,
        packageDirs: packageInstallDirs(),
        caseInsensitive: process.platform === 'darwin' || process.platform === 'win32',
        windows: process.platform === 'win32',
        resolveSymlinks: true,
        variables,
    });
}
