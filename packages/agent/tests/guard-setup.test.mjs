// Set-up, the self-test with its three proofs, status, lock and unlock.
import './guard/no-network.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    closeSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { enrollmentPaths, newEnrollmentKey, writeStoredEnrollment } from '../dist/index.mjs';
import {
    ApprovalPending,
    ApprovedCallChanged,
    Guard,
    ToolBlocked,
    approve,
    loadSettings,
    lockPath,
    sealsPath,
    settingsPath,
} from '../dist/guard/index.mjs';
import {
    Console,
    RECORD_SENTENCE,
    SetupError,
    enrollmentCapabilities,
    main,
    parseDashboardUrl,
    presetEffects,
    runSetup,
} from '../dist/guard/setup.mjs';
import { FakeBackend, FakeClock, recordingApprover } from '../dist/guard/testing.mjs';

class FakeConsole extends Console {
    constructor(answers = [], interactive = false) {
        super(interactive);
        this.lines = [];
        this.errors = [];
        this.questions = [];
        this.answers = [...answers];
    }

    out(text = '') {
        this.lines.push(text);
    }

    err(text) {
        this.errors.push(text);
    }

    async ask(question) {
        this.questions.push(question);
        return this.answers.length > 0 ? this.answers.shift() : '';
    }

    get text() {
        return this.lines.join('\n');
    }
}

function args(values = {}) {
    return {
        url: 'https://app.lumoauth.dev/orgs/acme/portal',
        region: null,
        org: null,
        preset: null,
        approvals: null,
        name: null,
        profile: null,
        receipts: null,
        reportUsage: null,
        yes: false,
        noAsk: false,
        force: false,
        ...values,
    };
}

/** The stored enrollment of the test agent, as `LumoAgent.enroll` writes it. */
function record(agentUrl = 'https://app.lumoauth.dev/orgs/acme/portal/agents/1') {
    return {
        version: 1,
        base_url: 'https://app.lumoauth.dev',
        org_id: 'acme',
        custom_domain: null,
        profile: 'default',
        agent_id: 'agt_test',
        agent_url: agentUrl,
        owner_user_id: 'usr_1',
    };
}

/** Plays LumoAgent.enroll: keeps what set-up sent and stores an enrollment file. */
class Enrollment {
    constructor(home, granted = null) {
        this.home = home;
        this.granted = granted;
        this.calls = [];
        this.paths = enrollmentPaths({ baseUrl: 'https://app.lumoauth.dev', orgId: 'acme' }, { home });
    }

    enroll = (options) => {
        this.calls.push(options);
        mkdirSync(dirname(this.paths.json), { recursive: true });
        writeFileSync(this.paths.json, JSON.stringify(record()));
        writeFileSync(this.paths.key, '-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----\n');
        const granted = this.granted ?? options.capabilities.filter((entry) => entry.checked).map((entry) => entry.scope);
        this.backend = new FakeBackend({ capabilities: granted });
        return { enrollment: record() };
    };

    guard(approver) {
        return (agent, settings) => {
            const clock = new FakeClock();
            return new Guard({
                agent,
                settings,
                home: this.home,
                backend: this.backend,
                approver,
                clock: clock.clock,
                sleep: clock.sleep,
                notify: () => undefined,
            });
        };
    }
}

async function run({ console, approver, granted, ...values } = {}) {
    const home = mkdtempSync(join(tmpdir(), 'lumo-guard-setup-'));
    const enroll = new Enrollment(home, granted ?? null);
    const used = console ?? new FakeConsole();
    const code = await runSetup(args({ ...values, home }), used, { enroll: enroll.enroll, makeGuard: enroll.guard(approver) });
    return { code, console: used, enroll, home, path: enroll.paths.json };
}

test('the checklist of each preset is the six tier capabilities', () => {
    const observer = enrollmentCapabilities('observer');
    assert.deepEqual(
        observer.map((entry) => entry.scope),
        ['tier:read', 'tier:write', 'tier:execute', 'tier:external', 'tier:destructive', 'tier:admin'],
    );
    assert.deepEqual(observer.filter((entry) => entry.checked).map((entry) => entry.scope), ['tier:read']);
    assert.equal(observer[0].label, 'Tools that only read');
    assert.equal(observer[0].risk, 'read');
    const builder = enrollmentCapabilities('builder');
    assert.deepEqual(builder.filter((entry) => entry.checked).map((entry) => entry.scope), ['tier:read', 'tier:write', 'tier:execute']);
});

test('the default set-up allows reads, asks for writes and blocks destructive calls', () => {
    assert.deepEqual(presetEffects('observer'), {
        read: 'allow',
        write: 'ask',
        execute: 'ask',
        external: 'ask',
        destructive: 'block',
        admin: 'block',
    });
});

test('a dashboard address gives the deployment and the organization', () => {
    assert.deepEqual(parseDashboardUrl('https://app.lumoauth.dev/orgs/acme/portal'), ['https://app.lumoauth.dev', 'acme']);
    assert.deepEqual(parseDashboardUrl('app.lumoauth.dev/orgs/acme'), ['https://app.lumoauth.dev', 'acme']);
    assert.throws(() => parseDashboardUrl('ftp://example.com/orgs/acme'), SetupError);
});

test('set-up without questions enrolls by code and says what it reports', async () => {
    const { code, console, enroll, path } = await run({ yes: true });
    assert.equal(code, 0, console.text);
    const options = enroll.calls[0];
    assert.equal(options.host, 'other');
    assert.equal(options.orgId, 'acme');
    assert.equal(options.baseUrl, 'https://app.lumoauth.dev');
    assert.equal(options.replace, false);
    assert.deepEqual(options.capabilities.filter((entry) => entry.checked).map((entry) => entry.scope), ['tier:read']);
    assert.deepEqual(console.questions, []);

    const stored = JSON.parse(readFileSync(settingsPath(path), 'utf8'));
    assert.equal(stored.preset, 'observer');
    assert.equal(stored.approvals, 'auto');
    // The record is on, set-up says in one sentence what is sent, and names the way to say no.
    assert.equal(stored.receipts, true);
    assert.ok(console.text.includes(RECORD_SENTENCE) && console.text.includes('--no-receipts'), console.text);
    assert.equal(stored.reportUsage, false);
    assert.deepEqual(stored.blockUngranted, ['destructive', 'admin']);
    if (process.platform !== 'win32') assert.equal(statSync(settingsPath(path)).mode & 0o777, 0o600);
});

test('the self-test shows the three proofs and the audit address', async () => {
    const { code, console } = await run({ yes: true });
    assert.equal(code, 0);
    const text = console.text;
    assert.ok(text.includes('1. Allowed:  get_selftest_note (read) ran.'), text);
    assert.ok(text.includes('2. Asks:     update_selftest_note (write) waits for a person.'), text);
    assert.ok(text.includes('3. Blocked:  delete_selftest_note (destructive) did not run.'), text);
    assert.ok(text.includes('Audit: '), text);
    assert.ok(text.includes('guardTools(tools)'), text);
});

test('the self-test asks the person at the terminal and runs the approved call', async () => {
    const approver = recordingApprover(true);
    const { code, console } = await run({ console: new FakeConsole(['', 'n', 'n'], true), approver, approvals: 'host' });
    assert.equal(code, 0, console.text);
    assert.equal(approver.requests.length, 1);
    assert.equal(approver.requests[0].title, 'Allow update_selftest_note?');
    assert.ok(console.text.includes('the call ran.'), console.text);
});

test('a refused self-test question still counts as a call that waited', async () => {
    const approver = recordingApprover(false);
    const { code, console } = await run({ console: new FakeConsole(['', 'n', 'n'], true), approver, approvals: 'host' });
    assert.equal(code, 0, console.text);
    assert.ok(console.text.includes('The call did not run.'), console.text);
});

test('set-up asks the preset and the two reporting questions, and the developer can say no', async () => {
    const { code, console, enroll, path } = await run({
        console: new FakeConsole(['2', 'n', 'y'], true),
        approver: recordingApprover(true),
        approvals: 'host',
    });
    assert.equal(code, 0, console.text);
    assert.equal(console.questions.length, 3);
    assert.ok(console.questions[1].includes('[Y/n]') && console.questions[2].includes('[y/N]'));
    assert.ok(console.text.includes(RECORD_SENTENCE));
    const stored = loadSettings(settingsPath(path));
    assert.equal(stored.preset, 'assistant');
    assert.equal(stored.receipts, false);
    assert.equal(stored.reportUsage, true);
    assert.deepEqual(enroll.calls[0].capabilities.filter((entry) => entry.checked).map((entry) => entry.scope), ['tier:read', 'tier:write']);
});

test('flags answer the reporting questions', async () => {
    const { code, console, path } = await run({ yes: true, receipts: true, reportUsage: false });
    assert.equal(code, 0);
    const stored = loadSettings(settingsPath(path));
    assert.equal(stored.receipts, true);
    assert.equal(stored.reportUsage, false);
    assert.ok(console.text.includes('records of tool calls on, token counts off'), console.text);
});

test('--no-receipts turns the record off, and a Guard without set-up sends nothing', async () => {
    const { code, console, path } = await run({ yes: true, receipts: false });
    assert.equal(code, 0);
    assert.equal(loadSettings(settingsPath(path)).receipts, false);
    assert.ok(console.text.includes('records of tool calls off'), console.text);
    // No settings file: nobody was told, so nothing is sent.
    assert.equal(loadSettings(`${path}.missing.guard.json`).receipts, false);
});

test('the self-test fails when the person granted less than the preset allows', async () => {
    const { code, console } = await run({ yes: true, granted: [] });
    assert.equal(code, 1);
    assert.ok(console.text.includes('1. NOT allowed: get_selftest_note (read) asks a person.'), console.text);
});

test('the self-test fails when a tier that the preset blocks is granted', async () => {
    const { code, console } = await run({ yes: true, granted: ['tier:read', 'tier:destructive'] });
    assert.equal(code, 1);
    assert.ok(console.text.includes('3. NOT blocked: delete_selftest_note (destructive) would run'), console.text);
});

test('the builder preset shows a hard rule as its third proof', async () => {
    const { code, console } = await run({ yes: true, preset: 'builder' });
    assert.equal(code, 0, console.text);
    assert.ok(console.text.includes('3. Blocked:  get_selftest_file of an SSH key did not run.'), console.text);
});

test('set-up needs the address when nobody can be asked', async () => {
    const names = ['LUMOAUTH_URL', 'LUMOAUTH_ORG_ID', 'LUMOAUTH_CUSTOM_DOMAIN'];
    const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    try {
        for (const name of names) delete process.env[name];
        await assert.rejects(run({ yes: true, url: null }), SetupError);
    } finally {
        for (const name of names) {
            if (before[name] !== undefined) process.env[name] = before[name];
        }
    }
});

test('the lock file blocks every call and unlock ends it', async () => {
    const { enroll, home, path } = await run({ yes: true });
    const clock = new FakeClock();
    // A backend is given: the lock file of the agent's stored enrollment still counts.
    const guard = new Guard({
        agent: { enrollment: record(null) },
        home,
        backend: enroll.backend,
        clock: clock.clock,
        sleep: clock.sleep,
        notify: () => undefined,
    });
    const [weather] = guard.tools([{ name: 'get_weather', execute: () => 'sunny' }]);
    assert.equal(await weather.execute({ city: 'Paris' }), 'sunny');
    closeSync(openSync(lockPath(path), 'w'));
    await assert.rejects(weather.execute({ city: 'Paris' }), (error) => {
        assert.ok(error instanceof ToolBlocked);
        assert.equal(error.reason, 'locked');
        return true;
    });
    unlinkSync(lockPath(path));
    assert.equal(await weather.execute({ city: 'Paris' }), 'sunny');
});

// ── the command line ────────────────────────────────────────────────────────

test('a Guard whose home is not the home of the agent does not start', async () => {
    const { enroll } = await run({ yes: true });
    const other = mkdtempSync(join(tmpdir(), 'lumo-guard-other-'));
    try {
        assert.throws(() => new Guard({ agent: { enrollment: record(null) }, home: other, backend: enroll.backend }), /same `home`/);
    } finally {
        rmSync(other, { recursive: true, force: true });
    }
});

test('the commands print the lines of the reference when nothing is set up', async () => {
    const names = [
        'LUMOAUTH_AGENT_CLIENT_ID',
        'AGENT_CLIENT_ID',
        'LUMOAUTH_AGENT_CLIENT_SECRET',
        'AGENT_CLIENT_SECRET',
        'LUMOAUTH_AGENT_PRIVATE_KEY',
        'AGENT_PRIVATE_KEY',
        'LUMOAUTH_AGENT_API_KEY',
        'LUMOAUTH_ORG_ID',
        'LUMO_ORG_ID',
        'LUMOAUTH_URL',
        'LUMOAUTH_CUSTOM_DOMAIN',
    ];
    const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    const home = mkdtempSync(join(tmpdir(), 'lumo-guard-cli-'));
    try {
        for (const name of names) delete process.env[name];
        for (const command of ['status', 'selftest', 'lock', 'unlock']) {
            const console = new FakeConsole();
            assert.equal(await main([command], { console, home }), 1, command);
            assert.deepEqual(console.lines, ['LumoAuth Guard is not set up. Run: npx lumoauth-guard setup'], command);
        }
        const console = new FakeConsole();
        assert.equal(await main(['setup', '--yes'], { console, home }), 1);
        assert.ok(console.text.startsWith('Set-up stopped: set-up needs your LumoAuth dashboard address'), console.text);
        assert.equal(await main([], { console: new FakeConsole(), home }), 2);
    } finally {
        for (const name of names) {
            if (before[name] !== undefined) process.env[name] = before[name];
        }
        rmSync(home, { recursive: true, force: true });
    }
});

test('lock and unlock of the command line write and remove the lock file of the enrollment', async () => {
    const home = mkdtempSync(join(tmpdir(), 'lumo-guard-cli-'));
    const names = ['LUMOAUTH_URL', 'LUMOAUTH_ORG_ID', 'LUMO_ORG_ID', 'LUMOAUTH_CUSTOM_DOMAIN', 'LUMOAUTH_AGENT_CLIENT_ID', 'AGENT_CLIENT_ID'];
    const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    try {
        for (const name of names) delete process.env[name];
        // A real stored enrollment, as LumoAgent.enroll writes it. No request is made for lock and unlock.
        const paths = enrollmentPaths({ baseUrl: 'https://app.lumoauth.dev', orgId: 'acme' }, { home });
        const key = newEnrollmentKey();
        writeStoredEnrollment(paths, key.signer.privateKeyPem, {
            version: 1,
            base_url: 'https://app.lumoauth.dev',
            org_id: 'acme',
            custom_domain: null,
            profile: 'default',
            agent_id: 'agt_test',
            client_id: 'agt_test',
            issuer: 'https://app.lumoauth.dev/orgs/acme',
            token_endpoint: 'https://app.lumoauth.dev/orgs/acme/api/v1/oauth/token',
            key_id: key.thumbprint,
            key_alg: 'ES256',
            key_file: 'default.key.pem',
            capabilities: ['tier:read'],
            can_act_on_behalf_of_users: false,
            owner_user_id: 'usr_1',
            agent_url: 'https://app.lumoauth.dev/orgs/acme/portal/agents/1',
            enrolled_at: '2026-01-01T00:00:00Z',
        });

        const locked = new FakeConsole();
        assert.equal(await main(['lock'], { console: locked, home }), 0, locked.text);
        assert.deepEqual(locked.lines, ['Locked. Every tool call of this agent is blocked on this machine until: npx lumoauth-guard unlock']);
        assert.ok(existsSync(lockPath(paths.json)));
        if (process.platform !== 'win32') assert.equal(statSync(lockPath(paths.json)).mode & 0o777, 0o600);

        // The Guard of this enrollment blocks every call while the file is there, before any request.
        const guard = new Guard({ home, notify: () => undefined, fetch: async () => { throw new Error('no request is expected'); } });
        assert.equal(guard.enrollmentPath, paths.json);
        const [weather] = guard.tools([{ name: 'get_weather', execute: () => 'sunny' }]);
        await assert.rejects(weather.execute({ city: 'Paris' }), (error) => error instanceof ToolBlocked && error.reason === 'locked');

        const unlocked = new FakeConsole();
        assert.equal(await main(['unlock'], { console: unlocked, home }), 0);
        assert.deepEqual(unlocked.lines, ['Unlocked.']);
        assert.ok(!existsSync(lockPath(paths.json)));
        assert.equal(await main(['unlock'], { console: new FakeConsole(), home }), 0); // no file: still "Unlocked."

        const usage = new FakeConsole();
        assert.equal(await main(['status', '--nope'], { console: usage, home }), 2);
        assert.ok(usage.errors[0].endsWith('lumoauth-guard status: error: unrecognized arguments: --nope'), usage.errors[0]);
        assert.equal(await main(['setup', '--preset', 'everything'], { console: usage, home }), 2);
        // No option turns certificate checks off: NODE_EXTRA_CA_CERTS adds a certificate authority.
        const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        assert.equal(await main(['setup', '--insecure'], { console: usage, home }), 2);
        assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, before);
        assert.ok(usage.errors[1].includes("argument --preset: invalid choice: 'everything'"), usage.errors[1]);
        assert.equal(await main(['destroy'], { console: usage, home }), 2);
    } finally {
        for (const name of names) {
            if (before[name] !== undefined) process.env[name] = before[name];
        }
        rmSync(home, { recursive: true, force: true });
    }
});

// ── one answer, one call: across a restart too ──────────────────────────────

/** A Guard of the stored enrollment, as a process that started again builds it. */
function storedGuard(enroll, home) {
    const clock = new FakeClock();
    return new Guard({
        agent: { enrollment: record(null) },
        home,
        backend: enroll.backend,
        approvals: 'host',
        approver: recordingApprover(true),
        clock: clock.clock,
        sleep: clock.sleep,
        notify: () => undefined,
    });
}

async function paused(guard, info, args) {
    try {
        await guard.begin(info, args, { callId: 'call_1' });
    } catch (error) {
        assert.ok(error instanceof ApprovalPending, String(error));
        return error.pending;
    }
    throw new Error('the call did not wait for approval');
}

async function changed(promise, text) {
    await assert.rejects(promise, (error) => {
        assert.ok(error instanceof ApprovedCallChanged, String(error));
        assert.ok(error.message.includes(text), error.message);
        return true;
    });
}

test('a sealed answer that was used is refused after a restart', async () => {
    const { enroll, home, path } = await run({ yes: true });
    const first = storedGuard(enroll, home);
    const info = first.describeTool({ name: 'send_email' });
    const shown = (await paused(first, info, { to: 'alex@example.com' })).asInterrupt();

    const second = storedGuard(enroll, home); // the process started again
    assert.equal((await second.resolve(approve(shown), info, { to: 'alex@example.com' }, { callId: 'call_1' })).decision, 'approved');
    const marks = readdirSync(sealsPath(path));
    assert.equal(marks.length, 1);
    assert.ok(!marks[0].includes(shown.seal)); // the file name is a digest of the seal

    const third = storedGuard(enroll, home); // and again: the stored answer is replayed
    await changed(third.resolve(approve(shown), info, { to: 'alex@example.com' }, { callId: 'call_1' }), 'already used');
});

test('a bare yes in the process that asked also spends the stored request', async () => {
    const { enroll, home } = await run({ yes: true });
    const first = storedGuard(enroll, home);
    const info = first.describeTool({ name: 'send_email' });
    const shown = (await paused(first, info, { to: 'alex@example.com' })).asInterrupt();
    await paused(first, info, { to: 'alex@example.com' }); // the framework runs its code again
    assert.equal((await first.resolve(true, info, { to: 'alex@example.com' }, { callId: 'call_1' })).decision, 'approved');

    const later = storedGuard(enroll, home);
    // The copy of the request in the framework's state.
    await changed(later.resolve(approve(shown), info, { to: 'alex@example.com' }, { callId: 'call_1' }), 'already used');
});

test('a sealed answer is refused when its use cannot be recorded', async () => {
    const { enroll, home, path } = await run({ yes: true });
    const first = storedGuard(enroll, home);
    const info = first.describeTool({ name: 'send_email' });
    const shown = (await paused(first, info, { to: 'alex@example.com' })).asInterrupt();
    // A file where the folder must be: the mark cannot be written.
    writeFileSync(sealsPath(path), '');
    const second = storedGuard(enroll, home);
    await changed(second.resolve(approve(shown), info, { to: 'alex@example.com' }, { callId: 'call_1' }), 'cannot record the use');
    // The process that asked still has its own proof, and its mark in memory.
    await paused(first, info, { to: 'alex@example.com' });
    assert.equal((await first.resolve(approve(shown), info, { to: 'alex@example.com' }, { callId: 'call_1' })).decision, 'approved');
    await changed(first.resolve(approve(shown), info, { to: 'alex@example.com' }, { callId: 'call_1' }), 'already used');
});
