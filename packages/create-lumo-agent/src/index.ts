import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import prompts from 'prompts';
import kleur from 'kleur';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = resolve(__dirname, '..', 'templates');

/**
 * The range of the @lumoauth packages that a new project depends on: the
 * version of this package. All LumoAuth JavaScript packages share one version
 * number, so the scaffold of a release always asks for the SDK of that release.
 */
function sdkVersionRange(): string {
  const manifest = JSON.parse(readFileSync(resolve(__dirname, '..', 'package.json'), 'utf8')) as { version?: unknown };
  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+/.test(manifest.version)) {
    throw new Error('create-lumo-agent cannot read its own version');
  }
  return `^${manifest.version}`;
}

const PROJECT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

interface Args {
  projectName?: string;
  template?: string;
  install: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { install: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-install') args.install = false;
    else if (a === '--template' || a === '-t') args.template = argv[++i];
    else if (!a.startsWith('-') && !args.projectName) args.projectName = a;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // The name becomes the package name, and `npx lumoauth init` proposes it as
  // the name of the agent, so a name from the command line follows the same rule.
  if (args.projectName !== undefined && !PROJECT_NAME.test(args.projectName)) {
    console.error(kleur.red('error: the project name may have lowercase letters, digits and dashes only (at most 64)'));
    process.exit(1);
  }

  console.log();
  console.log(kleur.bold().cyan('LumoAuth') + kleur.gray(' · agent starter'));
  console.log();

  const availableTemplates = readdirSync(TEMPLATES_DIR).filter((d) =>
    statSync(join(TEMPLATES_DIR, d)).isDirectory(),
  );

  const responses = await prompts(
    [
      {
        type: args.projectName ? null : 'text',
        name: 'projectName',
        message: 'Project name',
        initial: 'my-agent',
        validate: (v: string) => (PROJECT_NAME.test(v) ? true : 'lowercase letters, digits, and dashes only (at most 64)'),
      },
      {
        type: args.template || availableTemplates.length === 1 ? null : 'select',
        name: 'template',
        message: 'Template',
        choices: availableTemplates.map((t) => ({ title: t, value: t })),
        initial: 0,
      },
    ],
    { onCancel: () => process.exit(1) },
  );

  const projectName = args.projectName ?? responses.projectName;
  const template = args.template ?? responses.template ?? availableTemplates[0];

  const projectDir = resolve(process.cwd(), projectName);
  if (existsSync(projectDir) && readdirSync(projectDir).length > 0) {
    console.error(kleur.red(`error: ${projectName}/ already exists and is not empty`));
    process.exit(1);
  }

  const templateDir = join(TEMPLATES_DIR, template);
  if (!existsSync(templateDir)) {
    console.error(kleur.red(`error: template "${template}" not found in ${TEMPLATES_DIR}`));
    process.exit(1);
  }

  console.log();
  console.log(kleur.gray(`scaffolding ${projectName}/ from ${template}…`));
  copyDir(templateDir, projectDir, { projectName, sdkVersion: sdkVersionRange() });
  console.log(kleur.green('✓') + ' files written');

  if (args.install) {
    console.log(kleur.gray('installing dependencies (this can take a minute)…'));
    const r = spawnSync('npm', ['install'], { cwd: projectDir, stdio: 'inherit' });
    if (r.status !== 0) {
      console.warn(kleur.yellow('npm install failed; you can run it manually'));
    } else {
      console.log(kleur.green('✓') + ' dependencies installed');
    }
  }

  console.log();
  console.log(kleur.bold('Next steps:'));
  console.log();
  console.log(`  ${kleur.cyan('cd')} ${projectName}`);
  if (!args.install) console.log(`  ${kleur.cyan('npm install')}`);
  console.log(`  ${kleur.cyan('npx lumoauth init')}`);
  console.log(`  ${kleur.cyan('npm run dev')}`);
  console.log();
  console.log(kleur.gray('`npx lumoauth init` registers the agent of this project in your LumoAuth organization. It prints'));
  console.log(kleur.gray('a code and a key fingerprint: compare them with the page in your browser, and approve the agent.'));
  console.log(kleur.gray('It writes .env.local and keeps the private key of the agent in .lumoauth/, outside version control.'));
  console.log(kleur.gray('Then visit ') + kleur.cyan('http://localhost:3000') + kleur.gray(' and run the three tool calls.'));
  console.log();
  console.log(kleur.gray('Docs: ') + kleur.cyan('https://docs.lumoauth.dev/quickstarts/create-lumo-agent'));
  console.log();
}

interface Vars {
  projectName: string;
  /** The range of the @lumoauth packages: a caret range of this package's version. */
  sdkVersion: string;
}

function copyDir(src: string, dst: string, vars: Vars) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src)) {
    const sp = join(src, entry);
    const dp = join(dst, entry === 'gitignore' ? '.gitignore' : entry);
    const stat = statSync(sp);
    if (stat.isDirectory()) {
      copyDir(sp, dp, vars);
    } else {
      let body = readFileSync(sp, 'utf8');
      if (/\.(json|ts|tsx|js|jsx|mjs|md|mdx|env|html)$/.test(entry) || entry === 'package.json' || entry === '.env.example') {
        body = body
          .replace(/\{\{projectName\}\}/g, vars.projectName)
          .replace(/\{\{sdkVersion\}\}/g, vars.sdkVersion);
      }
      writeFileSync(dp, body);
    }
  }
}

main().catch((e) => {
  console.error(kleur.red('failed:'), e);
  process.exit(1);
});
