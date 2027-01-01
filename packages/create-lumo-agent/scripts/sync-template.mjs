#!/usr/bin/env node
// Copies the starter of the examples repository into templates/nextjs-agent.
//
//   node scripts/sync-template.mjs            write the template and its lock
//   node scripts/sync-template.mjs --check    change nothing; exit 1 when the template differs
//
// The starter is found in LUMO_EXAMPLES_DIR, else in the examples checkout
// next to the checkout of this repository.
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LOCK_FILE, TEMPLATE_DIR, differences, findStarter, lockOf, templateFrom, templateOnDisk } from './template-rules.mjs';

const check = process.argv.includes('--check');
const starter = findStarter();
if (starter === null) {
    console.error('The starter was not found. Set LUMO_EXAMPLES_DIR to a checkout of the examples repository.');
    process.exit(2);
}

const wanted = templateFrom(starter);
const lock = `${JSON.stringify(lockOf(wanted), null, 2)}\n`;

if (check) {
    const found = differences(wanted, templateOnDisk());
    if (!existsSync(LOCK_FILE) || readFileSync(LOCK_FILE, 'utf8') !== lock) found.push('templates/nextjs-agent.lock.json: not the lock of the starter');
    if (found.length > 0) {
        console.error(`The template is not the starter (${starter}):`);
        for (const line of found) console.error(`  ${line}`);
        console.error('Run: npm run sync-template');
        process.exit(1);
    }
    console.log(`The template is the starter: ${wanted.size} files.`);
} else {
    rmSync(TEMPLATE_DIR, { recursive: true, force: true });
    for (const [path, text] of wanted) {
        mkdirSync(dirname(join(TEMPLATE_DIR, path)), { recursive: true });
        writeFileSync(join(TEMPLATE_DIR, path), text);
    }
    writeFileSync(LOCK_FILE, lock);
    console.log(`Wrote ${wanted.size} files to templates/nextjs-agent from ${starter}.`);
}
