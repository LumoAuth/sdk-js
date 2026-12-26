// The Guard core against the vectors of the agent-guard contract (tests/guard/vectors).
import './guard/no-network.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    approvalText,
    budget,
    canonical,
    classify as classifyRules,
    contract,
    decide as decideRules,
    environment,
    hardRules,
    settings,
    words,
} from '../dist/guard/core/index.mjs';
import { enrollmentCapabilities } from '../dist/guard/index.mjs';
import { anyCapabilityCovers, capabilityCovers, normalizeCapability } from '../dist/index.mjs';

const VECTORS = join(dirname(fileURLToPath(import.meta.url)), 'guard', 'vectors');

function vectors(name) {
    return JSON.parse(readFileSync(join(VECTORS, `${name}.json`), 'utf8'));
}

/** The environment of a case; `os` "windows" gives the Windows one. */
function vectorEnv(os) {
    const all = vectors('environment');
    const windows = os === 'windows';
    const data = windows ? all.windows : all;
    const sdk = data.sdk;
    return environment.makeEnv({
        home: data.home,
        lumoauthHome: sdk.lumoauthHome,
        cwd: sdk.cwd,
        packageDirs: [...sdk.packageDirs],
        resolveSymlinks: false,
        windows,
        caseInsensitive: windows,
    });
}

/** The arguments of a hard-rule case, with the long list that `fill` describes in front. */
function argsOf(c) {
    if (!c.fill) return c.args;
    return { [c.fill.argument]: Array(c.fill.count).fill(c.fill.value), ...c.args };
}

function toolOf(c) {
    return {
        name: c.tool,
        description: c.description ?? '',
        annotations: c.annotations ?? {},
        label: classifyRules.toolLabel(c.label),
        server: c.server ?? null,
    };
}

const DEFAULTS = {
    ingestsUntrusted: false,
    persistsInstructions: false,
    egress: false,
    publicResult: false,
    paths: [],
    command: null,
    server: null,
    mcpTool: null,
};
const CLASSIFY = vectors('classify').cases.filter((c) => c.host === 'sdk');

test('classify: the sdk cases of the contract', () => {
    for (const c of CLASSIFY) {
        const got = classifyRules.classificationRecord(classifyRules.classify(toolOf(c), c.args, vectorEnv(c.os)));
        for (const [key, value] of Object.entries({ ...DEFAULTS, ...c.expected })) {
            assert.deepEqual(got[key], value, `${c.tool} ${JSON.stringify(c.args)}: ${key} of ${JSON.stringify(got)}`);
        }
        assert.equal(got.tool, c.tool);
    }
});

test('the classify vectors cover the sdk host', () => {
    assert.ok(CLASSIFY.length >= 50, String(CLASSIFY.length));
});

const HARD = vectors('hard-rules').cases.filter((c) => c.host === 'sdk');

test('hard rules: the sdk cases of the contract', () => {
    for (const c of HARD) {
        const env = vectorEnv(c.os);
        const args = argsOf(c);
        const cls = classifyRules.classify(toolOf(c), args, env);
        const result = hardRules.evaluate(cls, args, env, { tainted: c.tainted ?? false });
        assert.equal(result.rule, c.expected.rule, `${c.id}: ${JSON.stringify(result)}`);
        if (c.expected.rule !== null) assert.equal(result.cls, c.expected.class, `${c.id}: ${JSON.stringify(result)}`);
    }
});

test('the hard rule vectors cover the sdk host', () => {
    assert.ok(HARD.length >= 40, String(HARD.length));
});

function config(raw) {
    const taint = raw.taint ?? { enabled: true, windowSeconds: 1800, escalate: ['external'] };
    return {
        approvals: raw.approvals ?? 'auto',
        onUngranted: raw.onUngranted ?? 'ask',
        refreshSeconds: raw.refreshSeconds ?? 60,
        offlineGraceSeconds: raw.offlineGraceSeconds ?? 300,
        taint: { enabled: taint.enabled, windowSeconds: taint.windowSeconds, escalate: [...taint.escalate] },
        blockUngranted: [...(raw.blockUngranted ?? [])],
    };
}

function decideCase(c) {
    const cls = c.classification;
    const state = c.state ?? {};
    const snapshot = c.snapshot === undefined ? {} : c.snapshot;
    const view =
        snapshot === null
            ? null
            : { capabilities: [...(snapshot.capabilities ?? [])], status: snapshot.status ?? 'active', ageSeconds: snapshot.ageSeconds ?? 10 };
    return decideRules.decide({
        capability: cls.capability,
        risk: cls.risk,
        tierCapability: cls.tierCapability ?? null,
        egress: cls.egress ?? false,
        persistsInstructions: cls.persistsInstructions ?? false,
        hardRule: c.hardRule ?? null,
        locked: state.locked ?? false,
        setUp: state.setUp ?? true,
        snapshot: view,
        tainted: c.tainted ?? false,
        holdsPrivateData: c.holdsPrivateData ?? false,
        config: config(c.config ?? {}),
    });
}

const DECIDE = vectors('decide');
const SDK = vectors('sdk-guard');

test('decide: the host-neutral cases and the sdk cases', () => {
    for (const c of [...DECIDE.cases, ...SDK.decide]) {
        const decision = decideCase(c);
        assert.deepEqual([decision.outcome, decision.reason], [c.expected.outcome, c.expected.reason], c.id);
    }
});

test('decide runs the host-neutral cases and the sdk cases', () => {
    assert.ok(DECIDE.cases.length >= 37 && SDK.decide.length >= 19);
});

test('the reason texts are the texts of the contract', () => {
    assert.deepEqual({ ...decideRules.REASONS }, DECIDE.reasons);
    assert.deepEqual({ ...budget.REASONS }, SDK.reasons);
    assert.deepEqual({ ...budget.RECEIPT_DECISIONS }, SDK.receiptDecisions);
});

test('names: the cases of the contract, and nothing counts UTF-16 units', () => {
    assert.ok(SDK.names.length >= 26);
    for (const c of SDK.names) {
        const problem = classifyRules.nameProblem(c.name, c.server);
        assert.equal(problem === null, c.expected.valid, `${c.id}: ${problem}`);
    }
});

test('budget: the cases of the contract', () => {
    for (const c of SDK.budget) {
        const reason = budget.checkRun(budget.limitsFromPolicy(c.policy), c.stepsRun, c.elapsedSeconds);
        assert.equal(reason, c.expected.reason, c.id);
    }
});

test('approval limits: the cases of the contract', () => {
    for (const c of SDK.approvalLimits) {
        const limits = contract.sdkCatalog().approvalLimits;
        const meter = new budget.ApprovalMeter({
            perMinute: limits.perMinute,
            lockAfterRefusals: limits.lockAfterRefusals,
            lockSeconds: limits.lockSeconds,
        });
        const got = [];
        for (const event of c.events) {
            if (event.event === 'request') {
                const reason = meter.check(event.at);
                got.push(reason);
                if (reason === null) meter.requested(event.at);
            } else {
                meter.answered(event.event === 'approved', event.at);
            }
        }
        assert.deepEqual(got, c.expected.requests, c.id);
    }
});

test('approval binding: the digest of the approved call and of the resumed call', () => {
    const digest = (call) => canonical.callSha256(call.name, call.arguments_json === null ? null : JSON.parse(call.arguments_json));
    for (const c of SDK.binding) {
        const approved = digest(c.approved);
        assert.equal(approved, c.expected.approved_sha256, c.id);
        assert.equal(approved === digest(c.resumed), c.expected.same, c.id);
    }
});

test('presets: the checklist, the blocked tiers and the effect of each tier', () => {
    for (const c of SDK.presets) {
        const expected = c.expected;
        assert.deepEqual(
            enrollmentCapabilities(c.preset),
            expected.capabilities.map((entry) => ({ scope: entry.name, label: entry.description, risk: entry.risk, checked: entry.checked })),
            c.id,
        );
        const preset = settings.forPreset(c.preset);
        assert.deepEqual([...preset.blockUngranted], expected.blockUngranted, c.id);
        // The effect on an own tool of each tier right after set-up: only the ticked tiers are granted.
        const granted = expected.capabilities.filter((entry) => entry.checked).map((entry) => entry.name);
        for (const [risk, effect] of Object.entries(expected.effects)) {
            const decision = decideRules.decide({
                capability: 'tool:example',
                risk,
                tierCapability: `tier:${risk}`,
                snapshot: { capabilities: granted, status: 'active', ageSeconds: 1.0 },
                config: settings.decisionConfig(preset),
            });
            const got = { allow: 'allow', approve: 'ask', block: 'block' }[decision.outcome];
            assert.equal(got, effect, `${c.id} ${risk}: ${JSON.stringify(decision)}`);
        }
    }
});

const DIGEST = vectors('call-digest').cases;

test('call digest: every case of the contract', () => {
    assert.equal(DIGEST.length, 27);
    for (const c of DIGEST) {
        const args = c.arguments_json === null ? null : JSON.parse(c.arguments_json);
        assert.equal(canonical.callCanonical(c.name, args), c.canonical, c.description);
        assert.equal(canonical.callSha256(c.name, args), c.call_sha256, c.description);
    }
});

test('MCP risk: every case of the contract', () => {
    for (const c of vectors('mcp-risk').cases) {
        assert.deepEqual(words.mcpRisk(c.server, c.tool), { risk: c.risk, ingestsUntrusted: c.ingestsUntrusted }, `${c.server} ${c.tool}`);
    }
});

test('approval text: every case of the contract', () => {
    for (const c of vectors('approval-text').cases) {
        const cls = c.classification;
        const text = approvalText.build({
            tool: cls.tool,
            capability: cls.capability,
            risk: cls.risk,
            why: c.why,
            args: c.args,
            server: cls.server ?? null,
            mcpTool: cls.mcpTool ?? null,
            command: cls.command ?? null,
            declared: c.declared,
            hardRule: c.hardRule === 'approve',
        });
        assert.equal(text.title, c.expected.title, c.id);
        assert.equal(text.description, c.expected.description, c.id);
        assert.equal(text.impact, c.expected.impact, c.id);
        assert.equal(text.severity, c.expected.severity, c.id);
    }
});

test('capability vectors', () => {
    const data = vectors('agent-capabilities');
    for (const c of data.normalize) assert.equal(normalizeCapability(c.input), c.expected, JSON.stringify(c));
    for (const c of data.covers) assert.equal(capabilityCovers(c.capability, c.action), c.expected, JSON.stringify(c));
    for (const c of data.any_covers) assert.equal(anyCapabilityCovers(c.capabilities, c.action), c.expected, JSON.stringify(c));
});

test('the receipt digest of arguments without a JSON form', () => {
    const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
    const unserializable = sha('"[unserializable]"');
    assert.equal(canonical.argumentsSha256({ a: () => undefined }), unserializable);
    assert.equal(canonical.argumentsSha256({ a: 10n }), unserializable);
    assert.equal(canonical.argumentsSha256({}), sha('{}'));
    assert.equal(canonical.argumentsSha256(null), sha('{}'));
});

test('the tier list is the normative list', () => {
    const tiers = contract.capabilitiesCatalog().tiers;
    assert.deepEqual(Object.keys(tiers), [...contract.RISKS]);
    assert.equal(contract.tierMeaning('read'), 'Reads data. Changes nothing.');
    assert.deepEqual(Object.keys(contract.capabilitiesCatalog().effects), ['allow', 'ask', 'block']);
});

test('approval text: a long value does not take long', () => {
    const started = performance.now();
    for (const value of ['key'.repeat(30000), `token${' '.repeat(90000)}`, `-----BEGIN PRIVATE KEY-----${' a1B'.repeat(20000)}!`, '--key-'.repeat(15000)]) {
        approvalText.build({ tool: 'x', capability: 'tool:x', risk: 'read', why: 'x', args: { text: value } });
    }
    assert.ok(performance.now() - started < 5000);
});
