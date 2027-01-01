// How the starter of the examples repository becomes the template of this
// package. The starter is the one source: a runnable project at
// examples/starters/nextjs-agent. `sync-template.mjs` copies it with these
// rules, and tests/template-sync.test.mjs fails when the two differ.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The template folder of this package. */
export const TEMPLATE_DIR = join(PACKAGE, 'templates', 'nextjs-agent');
/** The hashes of the template's files, as the last sync wrote them. */
export const LOCK_FILE = join(PACKAGE, 'templates', 'nextjs-agent.lock.json');
/** Where the starter is inside the examples repository. */
export const STARTER_PATH = 'starters/nextjs-agent';

/** Files of a starter folder that are no part of the project, or that a tool makes. */
const SKIPPED = new Set(['node_modules', '.next', '.lumoauth', '.env', '.env.local', 'package-lock.json', 'next-env.d.ts', 'tsconfig.tsbuildinfo', 'starter.json', 'AGENTS.md', '.DS_Store']);

/**
 * The starter folder: LUMO_EXAMPLES_DIR, else the examples checkout next to
 * the checkout of this repository. Null when there is none.
 */
export function findStarter(env = process.env) {
    const candidates = [env.LUMO_EXAMPLES_DIR, resolve(PACKAGE, '..', '..', '..', 'examples')];
    for (const candidate of candidates) {
        if (candidate && existsSync(join(candidate, STARTER_PATH, 'package.json'))) return join(candidate, STARTER_PATH);
    }
    return null;
}

/** Every file below `dir`, as a sorted list of paths with `/`. */
export function listFiles(dir, prefix = '') {
    const files = [];
    for (const entry of readdirSync(dir).sort()) {
        if (prefix === '' && SKIPPED.has(entry)) continue;
        const path = prefix === '' ? entry : `${prefix}/${entry}`;
        if (statSync(join(dir, entry)).isDirectory()) files.push(...listFiles(join(dir, entry), path));
        else files.push(path);
    }
    return files;
}

/**
 * One file of the starter as the template holds it: its path and its text.
 *
 * - `.gitignore` is stored as `gitignore`, because npm leaves a `.gitignore`
 *   out of a published package. The scaffolder gives the name back.
 * - In `package.json` the name becomes `{{projectName}}`, and the range of
 *   every `@lumoauth/*` package becomes `{{sdkVersion}}`: the scaffolder
 *   writes the project name and the version of its own release there.
 */
export function templateFile(path, text) {
    if (path === '.gitignore') return ['gitignore', text];
    if (path === 'package.json') {
        const manifest = JSON.parse(text);
        manifest.name = '{{projectName}}';
        for (const group of ['dependencies', 'devDependencies']) {
            for (const name of Object.keys(manifest[group] ?? {})) {
                if (name.startsWith('@lumoauth/')) manifest[group][name] = '{{sdkVersion}}';
            }
        }
        return [path, `${JSON.stringify(manifest, null, 2)}\n`];
    }
    return [path, text];
}

/** The whole template that the starter at `starterDir` gives: path → text. */
export function templateFrom(starterDir) {
    const files = new Map();
    for (const path of listFiles(starterDir)) {
        const [name, text] = templateFile(path, readFileSync(join(starterDir, path), 'utf8'));
        files.set(name, text);
    }
    return files;
}

/** The template on disk: path → text. */
export function templateOnDisk(dir = TEMPLATE_DIR) {
    const files = new Map();
    if (!existsSync(dir)) return files;
    for (const path of listFiles(dir)) files.set(path, readFileSync(join(dir, path), 'utf8'));
    return files;
}

/** What differs between two sets of files, as sentences. Empty when they are equal. */
export function differences(wanted, have) {
    const found = [];
    for (const [path, text] of wanted) {
        if (!have.has(path)) found.push(`${path}: missing in the template`);
        else if (have.get(path) !== text) found.push(`${path}: differs from the starter`);
    }
    for (const path of have.keys()) {
        if (!wanted.has(path)) found.push(`${path}: in the template, and not in the starter`);
    }
    return found;
}

/** The lock of a set of files: the SHA-256 of each text, by path. */
export function lockOf(files) {
    const hashes = {};
    for (const path of [...files.keys()].sort()) hashes[path] = createHash('sha256').update(files.get(path)).digest('hex');
    return { source: `examples/${STARTER_PATH}`, files: hashes };
}
