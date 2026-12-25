// Runs the suites of guard-tests/: each adapter of the LumoAuth Guard against
// the real agent framework.
//
//   npm run test:guard                       every suite
//   npm run test:guard -- langchain mastra   the suites that you name
//
// Each suite has its own lock file and is no workspace, so `npm test` and
// `npm ci` at the root install no framework. No install script of a framework
// runs. The suites open no connection outside this machine.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'guard-tests');
const suites = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const chosen = process.argv.slice(2);
const unknown = chosen.filter((name) => !suites.includes(name));
if (unknown.length > 0) {
    console.error(`No such suite: ${unknown.join(', ')}. The suites are: ${suites.join(', ')}.`);
    process.exit(2);
}

const numbers = (version) => version.split('.').map(Number);
function nodeIsAtLeast(minimum) {
    const [have, want] = [numbers(process.versions.node), numbers(minimum)];
    for (let i = 0; i < 3; i++) {
        if (have[i] !== want[i]) return have[i] > want[i];
    }
    return true;
}

const failed = [];
for (const name of chosen.length > 0 ? chosen : suites) {
    const cwd = join(root, name);
    console.log(`\n== ${name}`);
    const minimum = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).engines.node.replace('>=', '');
    if (!nodeIsAtLeast(minimum)) {
        // A suite that did not run is not a suite that passed.
        console.error(`This suite needs Node ${minimum} or newer; this is Node ${process.versions.node}.`);
        failed.push(`${name} (Node ${minimum} needed)`);
        continue;
    }
    for (const args of [['ci', '--ignore-scripts', '--no-audit', '--no-fund'], ['test'], ['run', 'typecheck']]) {
        const { status } = spawnSync('npm', args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
        if (status !== 0) {
            failed.push(`${name} (npm ${args.join(' ')})`);
            break;
        }
    }
}
if (failed.length > 0) {
    console.error(`\nFailed: ${failed.join('; ')}`);
    process.exit(1);
}
console.log('\nEvery suite passed.');
