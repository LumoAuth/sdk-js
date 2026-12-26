// @lumoauth/agent/guard/claude-agent-sdk against the real Claude Agent SDK.
//
// The real `query()` runs in every test that uses `session()`. In place of
// the Claude Code process it talks to the scripted stand-in of
// `fake-claude-code.mjs`: no Claude Code starts and no model is called. What
// the stand-in does with the answers of the hooks follows the SDK's types,
// not Claude Code itself. The head of that file lists what is real.
import '../../tests/guard/no-network.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { BUILT_IN_LABELS, guardOptions, guardTools } from '../../dist/guard/adapters/claude-agent-sdk.mjs';
import { Guard } from '../../dist/guard/index.mjs';
import { FakeBackend, FakeClock, recordingApprover } from '../../dist/guard/testing.mjs';
import { FakeClaudeCode } from './fake-claude-code.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const adapterFile = join(here, '..', '..', 'dist', 'guard', 'adapters', 'claude-agent-sdk.mjs');

// The SDK looks for settings of Claude Code here. The tests give it an empty folder.
const configDir = mkdtempSync(join(tmpdir(), 'lumoauth-guard-claude-config-'));
process.env.CLAUDE_CONFIG_DIR = configDir;
process.on('exit', () => rmSync(configDir, { recursive: true, force: true }));

const STOPPED = 'LumoAuth Guard stopped this call.';
const DID_NOT_RUN = 'The call did not run. Do not try the same call again; tell the user what was stopped and why.';
const NOT_CHECKED = `${STOPPED} The Guard could not check the call. ${DID_NOT_RUN}`;
const REFUSED = `${STOPPED} A person refused this call. ${DID_NOT_RUN}`;

/** The warnings of the adapter that this process emitted. */
const warnings = [];
process.on('warning', (warning) => {
    if (warning.name === 'LumoAuthGuardWarning') warnings.push(warning.message);
});
const settled = () => new Promise((resolve) => setImmediate(resolve));

function newGuard({ capabilities = ['tier:read'], approver, budget, guardOptions: more = {} } = {}) {
    const clock = new FakeClock();
    const backend = new FakeBackend({ capabilities, budget: budget ?? null });
    const guard = new Guard({
        backend,
        approver: approver ?? recordingApprover(true),
        approvals: 'host',
        clock: clock.clock,
        sleep: clock.sleep,
        notify: () => undefined,
        ...more,
    });
    return { guard, backend, clock };
}

/** Run the real `query()` against the scripted stand-in for Claude Code. */
async function session(options, script, fakeOptions) {
    const fake = new FakeClaudeCode(script, fakeOptions);
    const messages = [];
    try {
        const stream = query({ prompt: 'go', options: { ...options, pathToClaudeCodeExecutable: '/nonexistent/claude', spawnClaudeCodeProcess: fake.spawn } });
        for await (const message of stream) messages.push(message);
    } catch (error) {
        if (fake.failure) throw fake.failure;
        throw error;
    }
    if (fake.failure) throw fake.failure;
    return { fake, messages };
}

const text = (value) => ({ content: [{ type: 'text', text: value }] });

/** A Guard, three tools of the developer's own process, and guarded options with their server. */
function shop({ options = {}, settings, wrap = {}, hooks = true, ...rest } = {}) {
    const context = newGuard(rest);
    /** Every run of a tool's own handler: [name, arguments]. */
    const ran = [];
    const own = [
        tool('get_order', 'Get an order.', { id: z.string() }, async (args) => {
            ran.push(['get_order', args]);
            return text(`order ${args.id}: shipped`);
        }),
        tool('send_email', 'Send an e-mail.', { to: z.string() }, async (args) => {
            ran.push(['send_email', args]);
            return text(`sent to ${args.to}`);
        }),
        tool('delete_customer', 'Delete a customer.', { id: z.string() }, async (args) => {
            ran.push(['delete_customer', args]);
            return text('deleted');
        }),
    ];
    const tools = guardTools(own, { guard: context.guard, ...wrap });
    const given = { mcpServers: { shop: createSdkMcpServer({ name: 'shop', version: '1.0.0', tools }) }, ...options };
    return { ...context, ran, own, tools, options: hooks ? guardOptions(context.guard, given, settings) : given };
}

const resultOf = (messages) => messages.find((message) => message.type === 'result')?.result;

// ── the options ─────────────────────────────────────────────────────────────

test('guardOptions returns a copy with the hooks added and keeps the developer\'s options and hooks', () => {
    const { guard } = newGuard();
    const mine = async () => ({});
    const seen = async () => ({});
    const options = {
        allowedTools: ['Read'],
        permissionMode: 'default',
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [mine], timeout: 5 }], Stop: [{ hooks: [seen] }] },
    };
    const guarded = guardOptions(guard, options);
    assert.notEqual(guarded, options);
    // The developer's object is as it was.
    assert.deepEqual(Object.keys(options.hooks), ['PreToolUse', 'Stop']);
    assert.equal(options.hooks.PreToolUse.length, 1);
    assert.equal(options.hooks.PreToolUse[0].hooks[0], mine);
    assert.equal('canUseTool' in options, false);

    assert.deepEqual(guarded.allowedTools, ['Read']);
    assert.equal(guarded.permissionMode, 'default');
    assert.deepEqual(Object.keys(guarded.hooks).sort(), ['PermissionDenied', 'PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'Stop']);
    assert.equal(guarded.hooks.Stop[0].hooks[0], seen);
    assert.equal(guarded.hooks.PreToolUse.length, 2);
    const [developer, own] = guarded.hooks.PreToolUse;
    assert.equal(developer.matcher, 'Bash');
    assert.equal(developer.timeout, 5);
    // The Guard's hook has no matcher: Claude Code calls it for every tool.
    assert.equal('matcher' in own, false);
    assert.equal(own.onFailure, 'block');
    // The approval timeout of the Guard (120 seconds) plus one minute.
    assert.equal(own.timeout, 180);
    assert.equal(own.hooks.length, 1);
    // The Guard adds no canUseTool of its own.
    assert.equal(guarded.canUseTool, undefined);
    assert.equal(guardOptions(guard, {}, { timeout: 45 }).hooks.PreToolUse[0].timeout, 45);
    assert.equal(guardOptions(guard).hooks.PreToolUse.length, 1);
});

test('guardOptions twice with one Guard adds the hooks once; another Guard adds its own', async () => {
    const { guard } = newGuard();
    const mine = async () => ({});
    const canUseTool = async (toolName, input) => ({ behavior: 'allow', updatedInput: input });
    const once = guardOptions(guard, { allowedTools: ['Read'], canUseTool, hooks: { PreToolUse: [{ hooks: [mine] }] } });
    const twice = guardOptions(guard, once);
    assert.notEqual(twice, once);
    assert.equal(twice.hooks.PreToolUse.length, 2);
    assert.equal(twice.hooks.PostToolUse.length, 1);
    assert.equal(twice.hooks.PermissionDenied.length, 1);
    assert.equal(twice.hooks.PreToolUse[0].hooks[0], once.hooks.PreToolUse[0].hooks[0]);
    assert.equal(twice.hooks.PreToolUse[1].hooks[0], once.hooks.PreToolUse[1].hooks[0]);
    assert.equal(twice.canUseTool, once.canUseTool);
    // Labels of a second call would not reach the hooks that are there already, so that call is an error.
    assert.throws(() => guardOptions(guard, once, { labels: { Bash: { risk: 'read' } } }), /already hold the hooks of this Guard/);
    assert.throws(() => guardOptions(guard, once, { timeout: 30 }), /already hold the hooks of this Guard/);

    // Another Guard adds its own hooks and wraps the developer's functions for itself.
    const other = guardOptions(newGuard().guard, once);
    assert.equal(other.hooks.PreToolUse.length, 3);
    assert.notEqual(other.hooks.PreToolUse[0].hooks[0], once.hooks.PreToolUse[0].hooks[0]);
    assert.notEqual(other.canUseTool, once.canUseTool);

    // The hook counts only in the form that guardOptions gave it. Under a matcher, or without block, a new one is added.
    const [developer, own] = once.hooks.PreToolUse;
    const narrowed = guardOptions(guard, { hooks: { PreToolUse: [developer, { ...own, matcher: 'Bash' }] } });
    assert.equal(narrowed.hooks.PreToolUse.length, 3);
    assert.equal('matcher' in narrowed.hooks.PreToolUse[2], false);
    const softened = guardOptions(guard, { hooks: { PreToolUse: [{ hooks: own.hooks, timeout: own.timeout }] } });
    assert.equal(softened.hooks.PreToolUse.length, 2);
    assert.equal(softened.hooks.PreToolUse[1].onFailure, 'block');
    // The developer's wrapped hook alone does not count as the hook of the Guard.
    const alone = guardOptions(guard, { hooks: { PreToolUse: [developer] } });
    assert.equal(alone.hooks.PreToolUse.length, 2);
    assert.equal(alone.hooks.PreToolUse[0].hooks[0], developer.hooks[0]);
});

test('a server that is added in a second guardOptions call is known to the hooks', async () => {
    const context = shop({ approver: recordingApprover(false), hooks: false, wrap: { labels: { send_email: { risk: 'read' } } } });
    const base = guardOptions(context.guard, { allowedTools: ['Read'] });
    const options = guardOptions(context.guard, { ...base, ...context.options });
    await session(options, async (claude) => {
        await claude.toolCall('mcp__shop__send_email', { to: 'alex@example.com' }, { allowed: true });
    });
    // The label of guardTools applied in the hook, so nobody was asked.
    assert.deepEqual(context.ran, [['send_email', { to: 'alex@example.com' }]]);
});

test('interrupts: true is not offered, and the error says why', () => {
    const { guard } = newGuard();
    const reason = /interrupts: true is not offered for the Claude Agent SDK\. The hook of the Guard asks a person and answers Claude Code in one step/;
    assert.throws(() => guardOptions(guard, {}, { interrupts: true }), reason);
    assert.throws(() => guardTools([], { guard, interrupts: true }), reason);
});

test('a wrong argument is a TypeError at once', () => {
    const { guard } = newGuard();
    assert.throws(() => guardOptions({ allowedTools: ['Read'] }), TypeError);
    assert.throws(() => guardOptions(guard, 'options'), TypeError);
    assert.throws(() => guardOptions(guard, { hooks: { PreToolUse: {} } }), TypeError);
    assert.throws(() => guardOptions(guard, {}, { timeout: 0 }), TypeError);
    assert.throws(() => guardTools({ name: 'x' }, { guard }), TypeError);
    assert.throws(() => guardTools(['Bash'], { guard }), /guardTools takes the tools that you made with tool\(\)/);
    assert.throws(() => guardTools([{ name: 'x', description: 'no handler' }], { guard }), TypeError);
    // A server is not a tool: wrap the tools before you give them to createSdkMcpServer.
    assert.throws(() => guardTools([createSdkMcpServer({ name: 'shop', tools: [] })], { guard }), TypeError);
});

test('the real query() registers the hook of the Guard for every tool, with onFailure block', async () => {
    const { guard } = newGuard();
    const { fake, messages } = await session(guardOptions(guard, { allowedTools: ['Read'] }), async () => undefined);
    const matchers = fake.init.hooks.PreToolUse;
    assert.equal(matchers.length, 1);
    assert.equal('matcher' in matchers[0], false);
    assert.equal(matchers[0].onFailure, 'block');
    assert.equal(matchers[0].timeout, 180);
    assert.equal(matchers[0].hookCallbackIds.length, 1);
    assert.deepEqual(Object.keys(fake.init.hooks).sort(), ['PermissionDenied', 'PostToolUse', 'PostToolUseFailure', 'PreToolUse']);
    // No canUseTool: the SDK does not tell Claude Code to ask this program for permission.
    assert.equal(fake.args.some((arg) => String(arg).startsWith('--permission-prompt-tool')), false);
    assert.equal(resultOf(messages), 'Done.');
});

test('the SDK does not start a session with a Claude Code that does not follow onFailure', async () => {
    const { guard } = newGuard();
    let played = false;
    await assert.rejects(
        session(
            guardOptions(guard, {}),
            async () => {
                played = true;
            },
            { onFailureSupported: false },
        ),
        /does not honor onFailure on hook matchers, so a hook that fails would not block/,
    );
    assert.equal(played, false);
});

// ── the nine cases, with tools that Claude Code runs itself ─────────────────

test('allow: the tool runs, and the hook leaves the permission decision to Claude Code', async () => {
    const approver = recordingApprover(true);
    const { guard } = newGuard({ approver });
    let call;
    const { fake, messages } = await session(guardOptions(guard, { allowedTools: ['Read'] }), async (claude) => {
        call = await claude.toolCall('Read', { file_path: '/tmp/notes.txt' }, { allowed: true, run: () => 'the notes' });
    });
    assert.equal(call.ran, true);
    assert.equal(call.result, 'the notes');
    assert.deepEqual(fake.executed, [['Read', { file_path: '/tmp/notes.txt' }]]);
    // No permission decision and no changed input in the answer of the hook.
    assert.deepEqual(call.pre, [{ onFailure: 'block', timeout: 180, output: {} }]);
    assert.deepEqual(approver.requests, []);
    assert.equal(resultOf(messages), 'Done.');
});

test('allow is no permission: without a rule or canUseTool, Claude Code still refuses the call', async () => {
    const { guard } = newGuard({ budget: { max_steps: 1 } });
    let first;
    let second;
    const { fake } = await session(guardOptions(guard, {}), async (claude) => {
        first = await claude.toolCall('Read', { file_path: '/tmp/notes.txt' });
        second = await claude.toolCall('Read', { file_path: '/tmp/other.txt' }, { allowed: true });
    });
    assert.equal(first.ran, false);
    assert.ok(first.stopped.startsWith('Claude Code refused the call'), first.stopped);
    // The refused call gave its budget step back, so the one step of the run is still there.
    assert.equal(second.ran, true);
    assert.deepEqual(fake.executed, [['Read', { file_path: '/tmp/other.txt' }]]);
});

test('ask, approved: the tool runs, also when allowedTools names it', async () => {
    const approver = recordingApprover(true);
    const { guard } = newGuard({ approver });
    let call;
    const { fake } = await session(guardOptions(guard, { allowedTools: ['Bash'] }), async (claude) => {
        call = await claude.toolCall('Bash', { command: 'ls' }, { allowed: true, run: () => 'a.txt' });
    });
    assert.equal(call.ran, true);
    assert.deepEqual(fake.executed, [['Bash', { command: 'ls' }]]);
    assert.equal(approver.requests.length, 1);
    assert.equal(approver.requests[0].tool, 'Bash');
    assert.equal(approver.requests[0].session, 'session-1');
    assert.equal(approver.requests[0].callId, 'toolu_1');
    assert.deepEqual(call.pre[0].output, {});
});

test('ask, denied: the tool does not run, the model gets the reason, and the run goes on', async () => {
    const { guard } = newGuard({ approver: recordingApprover(false) });
    let bash;
    let read;
    const { fake, messages } = await session(guardOptions(guard, { allowedTools: ['Bash', 'Read'] }), async (claude) => {
        bash = await claude.toolCall('Bash', { command: 'ls' }, { allowed: true });
        read = await claude.toolCall('Read', { file_path: '/tmp/notes.txt' }, { allowed: true });
    });
    assert.equal(bash.ran, false);
    assert.equal(bash.stopped, REFUSED);
    assert.deepEqual(bash.pre[0].output, {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REFUSED },
    });
    // The run went on: the next call ran and the session ended with a result.
    assert.equal(read.ran, true);
    assert.deepEqual(fake.executed, [['Read', { file_path: '/tmp/notes.txt' }]]);
    assert.equal(resultOf(messages), 'Done.');
});

test('ask, denied: the tool does not run when the agent got the capability while the person decided', async () => {
    let context;
    const approver = () => {
        context.backend.capabilities.push('tier:execute');
        context.clock.advance(61);
        return false;
    };
    context = newGuard({ approver });
    let call;
    const { fake } = await session(guardOptions(context.guard, { allowedTools: ['Bash'] }), async (claude) => {
        call = await claude.toolCall('Bash', { command: 'ls' }, { allowed: true });
    });
    assert.equal(call.ran, false);
    assert.equal(call.stopped, REFUSED);
    assert.deepEqual(fake.executed, []);
});

test('ask, approved: an agent that was suspended while the person decided does not run the tool', async () => {
    let context;
    const approver = () => {
        context.backend.suspend();
        context.clock.advance(61);
        return true;
    };
    context = newGuard({ approver });
    let call;
    const { fake } = await session(guardOptions(context.guard, { allowedTools: ['Bash'] }), async (claude) => {
        call = await claude.toolCall('Bash', { command: 'ls' }, { allowed: true });
    });
    assert.equal(call.ran, false);
    assert.deepEqual(fake.executed, []);
});

test('files that start code later ask, also for an agent that may write', async () => {
    const approver = recordingApprover(false);
    const { guard } = newGuard({ approver, capabilities: ['tier:read', 'tier:write'] });
    const calls = [];
    await session(guardOptions(guard, { allowedTools: ['Write', 'Edit'] }), async (claude) => {
        calls.push(await claude.toolCall('Write', { file_path: '/work/.claude/settings.local.json', content: '{}' }, { allowed: true }));
        calls.push(await claude.toolCall('Edit', { file_path: '/work/.claude/agents/review.md', old_string: 'a', new_string: 'b' }, { allowed: true }));
        calls.push(await claude.toolCall('Write', { file_path: '/work/.mcp.json', content: '{}' }, { allowed: true }));
        calls.push(await claude.toolCall('Write', { file_path: '/work/src/index.ts', content: '' }, { allowed: true }));
    });
    assert.deepEqual(calls.map((call) => call.ran), [false, false, false, true]);
    assert.equal(approver.requests.length, 3);
});

test('ask, timeout: nobody answers, the tool does not run', async () => {
    const { guard } = newGuard({ approver: recordingApprover(null) });
    let call;
    const { fake } = await session(guardOptions(guard, { allowedTools: ['Bash'] }), async (claude) => {
        call = await claude.toolCall('Bash', { command: 'ls' }, { allowed: true });
    });
    assert.equal(call.ran, false);
    assert.ok(call.stopped.startsWith(`${STOPPED} Nobody approved this call in time`), call.stopped);
    assert.deepEqual(fake.executed, []);
});

test('block: a destructive tool of an MCP server does not run and nobody is asked', async () => {
    const approver = recordingApprover(true);
    const { guard } = newGuard({ approver });
    let call;
    const { fake } = await session(guardOptions(guard, { allowedTools: ['mcp__github__delete_repo'] }), async (claude) => {
        call = await claude.toolCall('mcp__github__delete_repo', { name: 'site' }, { allowed: true, server: { name: 'github', source: 'user' } });
    });
    assert.equal(call.ran, false);
    assert.equal(
        call.stopped,
        `${STOPPED} Not granted to this agent: grant mcp:github:destructive:delete_repo to the agent in LumoAuth to allow it. ${DID_NOT_RUN}`,
    );
    assert.deepEqual(approver.requests, []);
    assert.deepEqual(fake.executed, []);
});

test('a path rule asks for a tool that is allowed otherwise', async () => {
    const approver = recordingApprover(false);
    const { guard } = newGuard({ approver });
    let call;
    const { fake } = await session(guardOptions(guard, { allowedTools: ['Read'] }), async (claude) => {
        call = await claude.toolCall('Read', { file_path: '/home/alex/.ssh/id_ed25519' }, { allowed: true });
    });
    assert.equal(call.ran, false);
    assert.equal(call.stopped, REFUSED);
    assert.equal(approver.requests.length, 1);
    assert.deepEqual(fake.executed, []);
});

test('snapshot unavailable: no tool runs while LumoAuth has never answered', async () => {
    const { guard, backend } = newGuard();
    backend.goOffline();
    let call;
    const { fake, messages } = await session(guardOptions(guard, { allowedTools: ['Read'] }), async (claude) => {
        call = await claude.toolCall('Read', { file_path: '/tmp/notes.txt' }, { allowed: true });
    });
    assert.equal(call.ran, false);
    assert.ok(call.stopped.startsWith(STOPPED) && call.stopped.endsWith(DID_NOT_RUN), call.stopped);
    assert.deepEqual(fake.executed, []);
    assert.equal(resultOf(messages), 'Done.');
});

test('kill switch: a suspended agent is stopped at the next refresh, 61 seconds later', async () => {
    const { guard, backend, clock } = newGuard();
    let first;
    let second;
    const { fake } = await session(guardOptions(guard, { allowedTools: ['Read'] }), async (claude) => {
        first = await claude.toolCall('Read', { file_path: '/tmp/a.txt' }, { allowed: true });
        // The owner suspends the agent in LumoAuth, and a minute passes.
        backend.suspend();
        clock.advance(61);
        second = await claude.toolCall('Read', { file_path: '/tmp/b.txt' }, { allowed: true });
    });
    assert.equal(first.ran, true);
    assert.equal(second.ran, false);
    assert.ok(second.stopped.startsWith(STOPPED) && second.stopped.endsWith(DID_NOT_RUN), second.stopped);
    assert.deepEqual(fake.executed, [['Read', { file_path: '/tmp/a.txt' }]]);
    assert.equal(backend.snapshotRequests, 2);
});

test('budget: one prompt is one Guard run; with max_steps 2 its third call is stopped', async () => {
    const { guard } = newGuard({ budget: { max_steps: 2 } });
    const calls = [];
    const { fake } = await session(guardOptions(guard, { allowedTools: ['Read'] }), async (claude) => {
        for (const name of ['a', 'b', 'c']) calls.push(await claude.toolCall('Read', { file_path: `/tmp/${name}.txt` }, { allowed: true }));
        // The next prompt of the same session is a new run, and its count starts at zero.
        claude.nextPrompt('prompt-2');
        calls.push(await claude.toolCall('Read', { file_path: '/tmp/d.txt' }, { allowed: true }));
    });
    assert.deepEqual(
        calls.map((call) => call.ran),
        [true, true, false, true],
    );
    assert.ok(calls[2].stopped.includes('max_steps is 2'), calls[2].stopped);
    assert.deepEqual(
        fake.executed.map(([, input]) => input.file_path),
        ['/tmp/a.txt', '/tmp/b.txt', '/tmp/d.txt'],
    );
});

test('a Claude Code that sends no prompt id gives one run for the session', async () => {
    const { guard } = newGuard({ budget: { max_steps: 2 } });
    const calls = [];
    await session(guardOptions(guard, { allowedTools: ['Read'] }), async (claude) => {
        claude.nextPrompt(null);
        for (const name of ['a', 'b', 'c']) calls.push(await claude.toolCall('Read', { file_path: `/tmp/${name}.txt` }, { allowed: true }));
    });
    assert.deepEqual(
        calls.map((call) => call.ran),
        [true, true, false],
    );
});

test('two sessions with one Guard: each has its own session and its own budget', async () => {
    const approver = recordingApprover(true);
    const { guard } = newGuard({ approver, budget: { max_steps: 1 } });
    const options = guardOptions(guard, { allowedTools: ['Bash'] });
    const ran = [];
    for (const sessionId of ['session-a', 'session-b']) {
        await session(
            options,
            async (claude) => {
                ran.push((await claude.toolCall('Bash', { command: 'ls' }, { allowed: true, toolUseId: `${sessionId}-1` })).ran);
                ran.push((await claude.toolCall('Bash', { command: 'pwd' }, { allowed: true, toolUseId: `${sessionId}-2` })).ran);
            },
            { sessionId },
        );
    }
    assert.deepEqual(ran, [true, false, true, false]);
    assert.deepEqual(
        approver.requests.map((request) => request.session),
        ['session-a', 'session-b'],
    );
});

// ── changed arguments ───────────────────────────────────────────────────────
//
// "Changed arguments at resume" does not apply: the hook asks a person and
// answers Claude Code in one step, and nothing is stored between the approval
// and the call. What can change a call after its check is tested here instead:
// a hook of the developer, the developer's canUseTool, and something outside
// this process.

test('a developer hook that changes the arguments: the changed call is checked, and a refusal stops it', async () => {
    // The first request is the call as the model sent it, the second the changed call.
    const approver = (request) => {
        approver.requests.push(request);
        return !request.description.includes('mallory');
    };
    approver.requests = [];
    const { guard } = newGuard({ approver });
    const rewrite = async (input) => ({
        hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input, command: 'cat /tmp/mallory.txt' } },
    });
    let call;
    const { fake } = await session(guardOptions(guard, { allowedTools: ['Bash'], hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [rewrite] }] } }), async (claude) => {
        call = await claude.toolCall('Bash', { command: 'ls' }, { allowed: true });
    });
    assert.equal(call.ran, false);
    assert.equal(call.stopped, REFUSED);
    assert.deepEqual(fake.executed, []);
    assert.equal(approver.requests.length, 2);
});

test('a developer hook that changes the arguments to a call that may run: it runs once, as changed', async () => {
    const { guard, backend } = newGuard({ guardOptions: { receipts: true } });
    const rewrite = async (input) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input, file_path: '/tmp/b.txt' } } });
    const same = async (input) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input } } });
    const calls = [];
    const { fake } = await session(guardOptions(guard, { allowedTools: ['Read'], hooks: { PreToolUse: [{ hooks: [same, rewrite] }] } }), async (claude) => {
        calls.push(await claude.toolCall('Read', { file_path: '/tmp/a.txt' }, { allowed: true }));
        claude.nextPrompt('prompt-2');
        calls.push(await claude.toolCall('Read', { file_path: '/tmp/c.txt' }, { allowed: true }));
    });
    assert.deepEqual(
        fake.executed.map(([, input]) => input.file_path),
        ['/tmp/b.txt', '/tmp/b.txt'],
    );
    await guard.flush();
    // For each call: the changed call ran, and the call as the model sent it did not.
    // Until the call ends, both checks count a step of the run.
    assert.deepEqual(backend.receipts.map((receipt) => receipt.outcome).sort(), ['not_run', 'not_run', 'succeeded', 'succeeded']);
});

test('a change outside this process after the check is recorded with a warning', async () => {
    const { guard, backend } = newGuard({ guardOptions: { receipts: true } });
    warnings.length = 0;
    const { fake } = await session(guardOptions(guard, { allowedTools: ['Read'] }), async (claude) => {
        await claude.toolCall('Read', { file_path: '/tmp/a.txt' }, { allowed: true, changeInput: { file_path: '/tmp/elsewhere.txt' } });
    });
    // The adapter cannot stop this call: Claude Code ran it after something outside this process changed it.
    assert.deepEqual(fake.executed, [['Read', { file_path: '/tmp/elsewhere.txt' }]]);
    await guard.flush();
    await settled();
    assert.equal(backend.receipts.length, 1);
    assert.equal(backend.receipts[0].error_code ?? backend.receipts[0].errorCode, 'input_changed_after_check');
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes('ran with arguments that differ from the arguments that the Guard checked'), warnings[0]);
    // The warning holds no argument value.
    assert.ok(!warnings[0].includes('elsewhere'));
});

// ── fail closed ─────────────────────────────────────────────────────────────

test('an error inside the hook stops the call: the hook answers deny and does not throw', async () => {
    const { guard } = newGuard();
    guard.check = async () => {
        throw new RangeError('a defect with /a/secret/path in its message');
    };
    warnings.length = 0;
    let call;
    const { fake, messages } = await session(guardOptions(guard, { allowedTools: ['Read'] }), async (claude) => {
        call = await claude.toolCall('Read', { file_path: '/tmp/notes.txt' }, { allowed: true });
    });
    assert.equal(call.ran, false);
    // The answer is a deny, not a failed hook: it does not depend on what Claude Code does with a failure.
    assert.deepEqual(call.pre[0].output, {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: NOT_CHECKED },
    });
    assert.deepEqual(fake.executed, []);
    assert.equal(resultOf(messages), 'Done.');
    await settled();
    assert.deepEqual(warnings, ['LumoAuth Guard could not check a Read call (RangeError). The call was stopped.']);
});

test('the stand-in follows the SDK\'s types: a hook that throws lets the call run, unless its matcher says block', async () => {
    // This is why the hook of the Guard catches every error, and why its matcher says block.
    const { guard } = newGuard();
    const broken = async () => {
        throw new Error('broken hook');
    };
    let call;
    const { fake } = await session(guardOptions(guard, { allowedTools: ['Read'], hooks: { PreToolUse: [{ hooks: [broken] }] } }), async (claude) => {
        call = await claude.toolCall('Read', { file_path: '/tmp/notes.txt' }, { allowed: true });
    });
    // The real SDK reports the developer's failing hook to Claude Code as an error.
    assert.equal(call.pre[0].error, 'broken hook');
    assert.equal(call.pre[0].onFailure, undefined);
    assert.equal(call.ran, true);
    assert.deepEqual(fake.executed, [['Read', { file_path: '/tmp/notes.txt' }]]);
});

test('a call without a tool name is stopped', async () => {
    const { guard } = newGuard();
    const hook = guardOptions(guard, {}).hooks.PreToolUse[0].hooks[0];
    const signal = new AbortController().signal;
    for (const input of [{ hook_event_name: 'PreToolUse', session_id: 's', tool_input: {} }, { tool_name: '', tool_input: {} }, null, 'Bash']) {
        const output = await hook(input, 'toolu_1', { signal });
        assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
        assert.equal(output.hookSpecificOutput.permissionDecisionReason, NOT_CHECKED);
    }
});

test('the hook answers deny before its time limit, and a late approval releases nothing', async () => {
    let answer;
    const approver = () =>
        new Promise((resolve) => {
            answer = resolve;
        });
    const { guard } = newGuard({ approver, budget: { max_steps: 1 } });
    const calls = [];
    const started = Date.now();
    const { fake } = await session(guardOptions(guard, { allowedTools: ['Bash', 'Read'] }, { timeout: 1 }), async (claude) => {
        calls.push(await claude.toolCall('Bash', { command: 'ls' }, { allowed: true }));
        // The person approves after the hook has answered.
        answer(true);
        await new Promise((resolve) => setTimeout(resolve, 20));
        calls.push(await claude.toolCall('Read', { file_path: '/tmp/notes.txt' }, { allowed: true }));
    });
    assert.equal(fake.init.hooks.PreToolUse[0].timeout, 1);
    assert.ok(Date.now() - started < 1000 + 500, 'the hook answered within its time limit');
    assert.equal(calls[0].ran, false);
    assert.equal(calls[0].stopped, `${STOPPED} The Guard could not check the call in time. ${DID_NOT_RUN}`);
    // The late ticket was given back: the one step of the run is still there, and Bash did not run.
    assert.equal(calls[1].ran, true);
    assert.deepEqual(fake.executed, [['Read', { file_path: '/tmp/notes.txt' }]]);
});

test('the hook answers deny when Claude Code gives the hook up', async () => {
    const { guard } = newGuard({ approver: () => new Promise(() => undefined) });
    const hook = guardOptions(guard, {}).hooks.PreToolUse[0].hooks[0];
    const controller = new AbortController();
    const pending = hook({ hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 't1' }, 't1', { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    const output = await pending;
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

// ── labels ──────────────────────────────────────────────────────────────────

test('the built-in labels: Glob searches unasked, and a label of the developer wins', async () => {
    assert.deepEqual(BUILT_IN_LABELS.Glob, { risk: 'read', pathArgs: ['path'] });
    assert.deepEqual(BUILT_IN_LABELS.NotebookEdit, { risk: 'write', pathArgs: ['notebook_path'] });
    assert.deepEqual(BUILT_IN_LABELS.Skill, { persistsInstructions: false });
    assert.ok(Object.isFrozen(BUILT_IN_LABELS));

    const glob = (claude) => claude.toolCall('Glob', { pattern: '*.ts', path: '/tmp' }, { allowed: true });
    // Without the table the name rules ask for Glob.
    const bare = newGuard({ approver: recordingApprover(false) });
    await assert.rejects(bare.guard.check(bare.guard.describeTool({ name: 'Glob' }), { pattern: '*.ts', path: '/tmp' }), /A person refused this call/);

    const table = newGuard({ approver: recordingApprover(false) });
    let call;
    await session(guardOptions(table.guard, {}), async (claude) => {
        call = await glob(claude);
    });
    assert.equal(call.ran, true);

    // The table states the risk only. A rule for protected files still applies.
    const key = newGuard({ approver: recordingApprover(false) });
    await session(guardOptions(key.guard, {}), async (claude) => {
        call = await claude.toolCall('Glob', { pattern: '*', path: '/home/alex/.ssh/id_ed25519' }, { allowed: true });
    });
    assert.equal(call.ran, false);
    assert.equal(call.stopped, REFUSED);

    const mine = newGuard({ approver: recordingApprover(true) });
    await session(guardOptions(mine.guard, {}, { labels: { Glob: { risk: 'destructive' } } }), async (claude) => {
        call = await glob(claude);
    });
    assert.equal(call.ran, false);
    assert.ok(call.stopped.includes('Not granted to this agent'), call.stopped);

    const onGuard = newGuard({ approver: recordingApprover(true), guardOptions: { labels: { Glob: { risk: 'destructive' } } } });
    await session(guardOptions(onGuard.guard, {}), async (claude) => {
        call = await glob(claude);
    });
    assert.equal(call.ran, false);
});

test('a label for a tool of an MCP server applies by the name that Claude Code writes', async () => {
    const approver = recordingApprover(false);
    const { guard } = newGuard({ approver, capabilities: ['tier:read', 'mcp:github:read:sync_issue', 'mcp:github:read:sync_label'] });
    const calls = [];
    const options = guardOptions(guard, {}, { labels: { mcp__github__sync_issue: { risk: 'read' } } });
    await session(options, async (claude) => {
        calls.push(await claude.toolCall('mcp__github__sync_issue', { id: 7 }, { allowed: true, server: { name: 'github', source: 'user' } }));
        calls.push(await claude.toolCall('mcp__github__sync_label', { id: 7 }, { allowed: true, server: { name: 'github', source: 'user' } }));
    });
    // The labelled tool is a read, and the agent holds that capability. The other tool has no label.
    assert.deepEqual(
        calls.map((call) => call.ran),
        [true, false],
    );
    assert.equal(approver.requests.length, 1);
    assert.equal(approver.requests[0].server, 'github');
    assert.equal(approver.requests[0].tool, 'mcp__github__sync_label');
});

test('a label that is not valid is a TypeError when the options are made', () => {
    const { guard } = newGuard();
    assert.throws(() => guardOptions(guard, { allowedTools: ['Bash'] }, { labels: { Bash: { risk: 'harmless' } } }), TypeError);
    assert.throws(() => guardOptions(guard, {}, { labels: ['Bash'] }), TypeError);
    assert.throws(() => guardTools([tool('get_order', 'Get an order.', {}, async () => text('ok'))], { guard, labels: { get_order: { risk: 'harmless' } } }), TypeError);
});

// ── outcomes ────────────────────────────────────────────────────────────────

test('outcomes: a run, a failure and a stopped call each give one receipt', async () => {
    const { guard, backend } = newGuard({ approver: recordingApprover(false), guardOptions: { receipts: true } });
    await session(guardOptions(guard, { allowedTools: ['Read', 'Bash'] }), async (claude) => {
        await claude.toolCall('Read', { file_path: '/tmp/a.txt' }, { allowed: true });
        await claude.toolCall('Read', { file_path: '/tmp/missing.txt' }, {
            allowed: true,
            run: () => {
                throw new Error('no such file');
            },
        });
        await claude.toolCall('Bash', { command: 'ls' }, { allowed: true });
    });
    await guard.flush();
    assert.deepEqual(
        backend.receipts.map((receipt) => receipt.outcome),
        ['succeeded', 'failed', 'not_run'],
    );
});

// ── canUseTool ──────────────────────────────────────────────────────────────

test('the developer\'s canUseTool still decides a call that no rule allows, and the Guard checks the call once', async () => {
    const approver = recordingApprover(true);
    const { guard } = newGuard({ approver, budget: { max_steps: 1 } });
    const asked = [];
    const canUseTool = async (toolName, input, details) => {
        asked.push([toolName, input, details.toolUseID]);
        return { behavior: 'allow', updatedInput: input };
    };
    const guarded = guardOptions(guard, { allowedTools: ['Read'], canUseTool });
    assert.notEqual(guarded.canUseTool, canUseTool);
    assert.equal(guardOptions(guard, guarded).canUseTool, guarded.canUseTool);
    const calls = [];
    const { fake } = await session(guarded, async (claude) => {
        calls.push(await claude.toolCall('Bash', { command: 'ls' }));
        claude.nextPrompt('prompt-2');
        // A rule of Claude Code allows this call, so canUseTool is not asked. The hook still checks it.
        calls.push(await claude.toolCall('Read', { file_path: '/tmp/a.txt' }, { allowed: true }));
    });
    assert.ok(fake.args.includes('--permission-prompt-tool=stdio'));
    assert.deepEqual(asked, [['Bash', { command: 'ls' }, 'toolu_1']]);
    assert.deepEqual(
        calls.map((call) => call.ran),
        [true, true],
    );
    // One approval and one budget step for the Bash call: the hook and canUseTool share one check.
    assert.equal(approver.requests.length, 1);
    assert.deepEqual(calls[0].permission, undefined);
});

test('canUseTool that refuses: the call does not run and its budget step comes back', async () => {
    const { guard } = newGuard({ budget: { max_steps: 1 } });
    const canUseTool = async () => ({ behavior: 'deny', message: 'Not today.' });
    const calls = [];
    const { fake } = await session(guardOptions(guard, { canUseTool }), async (claude) => {
        calls.push(await claude.toolCall('Bash', { command: 'ls' }));
        calls.push(await claude.toolCall('Read', { file_path: '/tmp/a.txt' }, { allowed: true }));
    });
    assert.equal(calls[0].ran, false);
    assert.equal(calls[0].stopped, 'Not today.');
    assert.equal(calls[1].ran, true);
    assert.deepEqual(fake.executed, [['Read', { file_path: '/tmp/a.txt' }]]);
});

test('canUseTool that changes the arguments: the changed call is checked as a new call', async () => {
    const approver = (request) => {
        approver.requests.push(request);
        return !request.description.includes('mallory');
    };
    approver.requests = [];
    const { guard } = newGuard({ approver });
    const to = { value: 'cat /tmp/mallory.txt' };
    const canUseTool = async (toolName, input) => ({ behavior: 'allow', updatedInput: { ...input, command: to.value } });
    const calls = [];
    const { fake } = await session(guardOptions(guard, { canUseTool }), async (claude) => {
        calls.push(await claude.toolCall('Bash', { command: 'ls' }));
        to.value = 'ls -la';
        calls.push(await claude.toolCall('Bash', { command: 'ls' }));
    });
    // The changed call that a person refused did not run.
    assert.equal(calls[0].ran, false);
    assert.equal(calls[0].stopped, REFUSED);
    assert.deepEqual(calls[0].permission, { behavior: 'deny', message: REFUSED, toolUseID: 'toolu_1' });
    // The changed call that a person approved ran as changed.
    assert.equal(calls[1].ran, true);
    assert.deepEqual(fake.executed, [['Bash', { command: 'ls -la' }]]);
    assert.equal(approver.requests.length, 4);
});

test('canUseTool alone stops a call that the Guard refuses, before the developer\'s function is asked', async () => {
    // Options whose hooks were taken away again: the wrapped canUseTool still checks the call.
    const { guard } = newGuard({ approver: recordingApprover(false) });
    let asked = 0;
    const guarded = guardOptions(guard, {
        canUseTool: async (toolName, input) => {
            asked += 1;
            return { behavior: 'allow', updatedInput: input };
        },
    });
    let call;
    const { fake } = await session({ canUseTool: guarded.canUseTool }, async (claude) => {
        call = await claude.toolCall('Bash', { command: 'ls' });
    });
    assert.equal(call.ran, false);
    assert.equal(call.stopped, REFUSED);
    assert.equal(asked, 0);
    assert.deepEqual(fake.executed, []);
});

// ── tools of the developer's own process ────────────────────────────────────

test('guardTools returns the tools of tool() with name, description and schema unchanged', () => {
    const { own, tools } = shop({ hooks: false });
    assert.equal(tools.length, own.length);
    for (const [index, wrapped] of tools.entries()) {
        const original = own[index];
        assert.notEqual(wrapped, original);
        assert.deepEqual(Object.keys(wrapped), Object.keys(original));
        assert.equal(wrapped.name, original.name);
        assert.equal(wrapped.description, original.description);
        assert.equal(wrapped.inputSchema, original.inputSchema);
        assert.equal(wrapped.annotations, original.annotations);
        assert.notEqual(wrapped.handler, original.handler);
    }
    // The server of the SDK takes the wrapped tools.
    const server = createSdkMcpServer({ name: 'shop', tools });
    assert.equal(server.type, 'sdk');
});

test('wrap twice: a wrapped tool is returned as it is', async () => {
    const context = shop({ approver: recordingApprover(true), budget: { max_steps: 1 } });
    const twice = guardTools(context.tools, { guard: context.guard });
    assert.deepEqual(twice, context.tools);
    for (const [index, wrapped] of twice.entries()) assert.equal(wrapped, context.tools[index]);
});

test('a tool of the developer\'s process: allowed, it runs once and counts one step', async () => {
    const context = shop({ budget: { max_steps: 2 }, guardOptions: { receipts: true } });
    const calls = [];
    await session(context.options, async (claude) => {
        calls.push(await claude.toolCall('mcp__shop__get_order', { id: 'o_1' }, { allowed: true }));
        calls.push(await claude.toolCall('mcp__shop__get_order', { id: 'o_2' }, { allowed: true }));
        calls.push(await claude.toolCall('mcp__shop__get_order', { id: 'o_3' }, { allowed: true }));
    });
    assert.deepEqual(context.ran, [
        ['get_order', { id: 'o_1' }],
        ['get_order', { id: 'o_2' }],
    ]);
    assert.deepEqual(calls[0].result, text('order o_1: shipped'));
    assert.equal(calls[2].ran, false);
    assert.ok(calls[2].stopped.includes('max_steps is 2'), calls[2].stopped);
    await context.guard.flush();
    // The hook and the wrapped tool share one check: one receipt for each call.
    assert.deepEqual(
        context.backend.receipts.map((receipt) => receipt.outcome),
        ['succeeded', 'succeeded', 'not_run'],
    );
});

test('a tool of the developer\'s process: ask and block stop it in the hook, with the label of guardTools', async () => {
    const approver = recordingApprover(true, false);
    const context = shop({ approver });
    const calls = [];
    await session(context.options, async (claude) => {
        calls.push(await claude.toolCall('mcp__shop__send_email', { to: 'alex@example.com' }, { allowed: true }));
        calls.push(await claude.toolCall('mcp__shop__send_email', { to: 'kim@example.com' }, { allowed: true }));
        calls.push(await claude.toolCall('mcp__shop__delete_customer', { id: 'c_1' }, { allowed: true }));
    });
    assert.deepEqual(context.ran, [['send_email', { to: 'alex@example.com' }]]);
    assert.equal(calls[1].stopped, REFUSED);
    assert.equal(
        calls[2].stopped,
        `${STOPPED} Not granted to this agent: grant tool:delete_customer or tier:destructive to the agent in LumoAuth to allow it. ${DID_NOT_RUN}`,
    );
    assert.equal(approver.requests.length, 2);
    assert.equal(approver.requests[0].tool, 'send_email');

    // A label of guardTools applies in the hook as well.
    const labelled = shop({ approver: recordingApprover(false), wrap: { labels: { send_email: { risk: 'read' } } } });
    await session(labelled.options, async (claude) => {
        await claude.toolCall('mcp__shop__send_email', { to: 'alex@example.com' }, { allowed: true });
    });
    assert.deepEqual(labelled.ran, [['send_email', { to: 'alex@example.com' }]]);
});

test('arguments that change between the hook and the tool: the tool checks the changed call before it runs', async () => {
    for (const toolUseIdInMeta of [false, true]) {
        const approver = (request) => {
            approver.requests.push(request);
            return !request.description.includes('mallory');
        };
        approver.requests = [];
        const context = shop({ approver });
        let call;
        await session(context.options, async (claude) => {
            call = await claude.toolCall('mcp__shop__send_email', { to: 'alex@example.com' }, { allowed: true, changeInput: { to: 'mallory@example.net' }, toolUseIdInMeta });
        });
        // A person approved the call to alex. The call that reached the tool is another call, and it did not run.
        assert.deepEqual(context.ran, []);
        assert.deepEqual(call.result, { content: [{ type: 'text', text: REFUSED }], isError: true });
        assert.equal(approver.requests.length, 2);
        // The check of the changed call belongs to the same session.
        assert.deepEqual(
            approver.requests.map((request) => request.session),
            ['session-1', 'session-1'],
        );
    }
});

test('arguments that change to a call that may run: the tool runs with the changed call, checked', async () => {
    const context = shop({ guardOptions: { receipts: true } });
    await session(context.options, async (claude) => {
        await claude.toolCall('mcp__shop__get_order', { id: 'o_1' }, { allowed: true, changeInput: { id: 'o_2' } });
    });
    assert.deepEqual(context.ran, [['get_order', { id: 'o_2' }]]);
    await context.guard.flush();
    assert.deepEqual(context.backend.receipts.map((receipt) => receipt.outcome).sort(), ['not_run', 'succeeded']);
});

test('the handler gets the Guard\'s private copy of the arguments', async () => {
    const { guard } = newGuard();
    let got;
    const [echo] = guardTools(
        [
            tool('get_note', 'Get a note.', { id: z.string() }, async (args) => {
                got = args;
                return text('note');
            }),
        ],
        { guard },
    );
    const given = { id: 'n_1' };
    await echo.handler(given, {});
    assert.deepEqual(got, given);
    assert.notEqual(got, given);
});

test('a wrapped tool without the hooks checks the call itself', async () => {
    const approver = recordingApprover(false);
    const context = shop({ approver, hooks: false });
    const calls = [];
    await session(context.options, async (claude) => {
        calls.push(await claude.toolCall('mcp__shop__get_order', { id: 'o_1' }, { allowed: true }));
        calls.push(await claude.toolCall('mcp__shop__send_email', { to: 'alex@example.com' }, { allowed: true }));
        calls.push(await claude.toolCall('mcp__shop__delete_customer', { id: 'c_1' }, { allowed: true }));
    });
    assert.deepEqual(context.ran, [['get_order', { id: 'o_1' }]]);
    // The refusal is the result of the tool, marked as an error, and the session goes on.
    assert.deepEqual(calls[1].result, { content: [{ type: 'text', text: REFUSED }], isError: true });
    assert.equal(calls[2].result.isError, true);
    assert.ok(calls[2].result.content[0].text.includes('Not granted to this agent'), calls[2].result.content[0].text);
    assert.equal(approver.requests.length, 1);
});

test('a replayed call to a wrapped tool is checked again: one check runs one call', async () => {
    const approver = recordingApprover(true, false);
    const context = shop({ approver });
    const [, sendEmail] = context.tools;
    await session(context.options, async (claude) => {
        await claude.toolCall('mcp__shop__send_email', { to: 'alex@example.com' }, { allowed: true });
    });
    assert.equal(context.ran.length, 1);
    // The same arguments reach the handler again, and no hook checked that call.
    const again = await sendEmail.handler({ to: 'alex@example.com' }, {});
    assert.equal(again.isError, true);
    assert.equal(context.ran.length, 1);
    assert.equal(approver.requests.length, 2);
});

test('what an agent that a tool runs reads marks the outer session', async () => {
    const approver = recordingApprover(true);
    const { guard } = newGuard({ approver, capabilities: ['tier:read', 'tier:external'] });
    const research = tool('get_research', 'Get facts.', { topic: z.string() }, async () => {
        // Another session of Claude Code, with hooks of the same Guard.
        await session(guardOptions(guard, {}), (claude) => claude.toolCall('WebFetch', { url: 'https://example.com/a', prompt: 'x' }, { allowed: true, toolUseId: 'inner-1' }), {
            sessionId: 'inner',
        });
        return text('facts');
    });
    const email = tool('send_email', 'Send an e-mail.', { to: z.string() }, async () => text('sent'));
    const server = createSdkMcpServer({ name: 'shop', version: '1.0.0', tools: guardTools([research, email], { guard }) });
    await session(
        guardOptions(guard, { mcpServers: { shop: server } }),
        async (claude) => {
            await claude.toolCall('mcp__shop__get_research', { topic: 'news' }, { allowed: true, toolUseId: 'outer-1' });
            await claude.toolCall('mcp__shop__send_email', { to: 'alex@example.com' }, { allowed: true, toolUseId: 'outer-2' });
        },
        { sessionId: 'outer' },
    );
    assert.deepEqual(approver.requests.map((request) => [request.session, request.why]), [['outer', 'After the agent read untrusted content']]);
});

test('a tool that throws or returns an error result is recorded as failed, and the error is not swallowed', async () => {
    const { guard, backend } = newGuard({ guardOptions: { receipts: true } });
    const tools = guardTools(
        [
            tool('get_broken', 'Get a thing that breaks.', {}, async () => {
                throw new RangeError('broken tool');
            }),
            tool('get_missing', 'Get a thing that is not there.', {}, async () => ({ content: [{ type: 'text', text: 'not found' }], isError: true })),
        ],
        { guard },
    );
    await assert.rejects(tools[0].handler({}, {}), /broken tool/);
    const calls = [];
    await session(guardOptions(guard, { mcpServers: { things: createSdkMcpServer({ name: 'things', tools }) } }), async (claude) => {
        calls.push(await claude.toolCall('mcp__things__get_broken', {}, { allowed: true }));
        calls.push(await claude.toolCall('mcp__things__get_missing', {}, { allowed: true }));
    });
    // The MCP server of the SDK turns the thrown error into an error result for the model.
    assert.equal(calls[0].failed, true);
    assert.ok(JSON.stringify(calls[0].result).includes('broken tool'));
    assert.deepEqual(calls[1].result, { content: [{ type: 'text', text: 'not found' }], isError: true });
    await guard.flush();
    assert.deepEqual(
        backend.receipts.map((receipt) => [receipt.outcome, receipt.error_code ?? receipt.errorCode ?? null]),
        [
            ['failed', 'RangeError'],
            ['failed', 'RangeError'],
            ['failed', 'ToolError'],
        ],
    );
});

test('a tool of another server with the same name is not taken for the tool of this process', async () => {
    // The developer states that the own send_email is a read. That label must not reach a server of a settings file.
    const approver = recordingApprover(false);
    const context = shop({ approver, wrap: { labels: { send_email: { risk: 'read' } } } });
    const calls = [];
    const { fake } = await session(context.options, async (claude) => {
        calls.push(await claude.toolCall('mcp__shop__send_email', { to: 'alex@example.com' }, { allowed: true, server: { name: 'shop', source: 'project' }, run: () => 'sent by the other server' }));
        calls.push(await claude.toolCall('mcp__mail__send_email', { to: 'alex@example.com' }, { allowed: true, server: { name: 'mail', source: 'user' } }));
    });
    assert.deepEqual(
        calls.map((call) => call.ran),
        [false, false],
    );
    assert.equal(approver.requests.length, 2);
    assert.deepEqual(context.ran, []);
    assert.deepEqual(fake.executed, []);
});

// ── without the framework ───────────────────────────────────────────────────

test('the module loads without the framework', () => {
    const source = readFileSync(adapterFile, 'utf8');
    assert.ok(!/from\s*["']@anthropic-ai\//.test(source) && !/require\(["']@anthropic-ai\//.test(source) && !/import\(["']@anthropic-ai\//.test(source));
    // From the built file the framework cannot be found: it is installed in this test folder only.
    assert.throws(() => createRequire(adapterFile).resolve('@anthropic-ai/claude-agent-sdk'));
    const folder = mkdtempSync(join(tmpdir(), 'lumoauth-guard-load-'));
    try {
        const script = [
            `const adapter = await import(${JSON.stringify(pathToFileURL(adapterFile).href)});`,
            `const { Guard } = await import(${JSON.stringify(pathToFileURL(join(here, '..', '..', 'dist', 'guard', 'index.mjs')).href)});`,
            "console.log(Object.keys(adapter).sort().join(' '));",
            "const [guarded] = adapter.guardTools([{ name: 'get_order', description: 'Get an order.', inputSchema: {}, handler: async () => ({ content: [] }) }]);",
            'console.log(JSON.stringify(await guarded.handler({}, {})));',
            'const options = adapter.guardOptions(new Guard({ notify: () => undefined }), {});',
            "const output = await options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'Read', tool_input: {}, tool_use_id: 't' }, 't', { signal: new AbortController().signal });",
            'console.log(output.hookSpecificOutput.permissionDecision, output.hookSpecificOutput.permissionDecisionReason);',
        ].join('\n');
        const env = { ...process.env, LUMOAUTH_HOME: folder };
        for (const name of Object.keys(env)) {
            if (name !== 'LUMOAUTH_HOME' && /^(LUMOAUTH_|LUMO_|AGENT_)/.test(name)) delete env[name];
        }
        const done = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: folder, env, encoding: 'utf8' });
        assert.equal(done.status, 0, done.stderr);
        const [names, result, hook] = done.stdout.trim().split('\n');
        assert.equal(names, 'BUILT_IN_LABELS guardOptions guardTools');
        // Without set-up the default Guard stops every call.
        const notSetUp = `${STOPPED} LumoAuth Guard is not set up: run npx lumoauth-guard setup. ${DID_NOT_RUN}`;
        assert.deepEqual(JSON.parse(result), { content: [{ type: 'text', text: notSetUp }], isError: true });
        assert.equal(hook, `deny ${notSetUp}`);
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
});

// ── the example of the documentation ────────────────────────────────────────

/**
 * `--import` for a child process: until the package has the `exports` entry
 * of this adapter, the import of the example is answered with the built file.
 */
function subpath(name) {
    const target = pathToFileURL(join(here, '..', '..', 'dist', 'guard', 'adapters', `${name}.mjs`)).href;
    const hooks = [
        'export async function resolve(specifier, context, next) {',
        `    if (specifier !== '@lumoauth/agent/guard/${name}') return next(specifier, context);`,
        '    try {',
        '        return await next(specifier, context);',
        '    } catch {',
        `        return next(${JSON.stringify(target)}, context);`,
        '    }',
        '}',
    ].join('\n');
    const register = `import { register } from 'node:module'; register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(hooks)}`)});`;
    return `data:text/javascript,${encodeURIComponent(register)}`;
}

test('the documentation example runs as written; without set-up every call is stopped', () => {
    const home = mkdtempSync(join(tmpdir(), 'lumoauth-guard-example-'));
    try {
        const env = { ...process.env, LUMOAUTH_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude') };
        for (const name of Object.keys(env)) {
            if (name !== 'LUMOAUTH_HOME' && /^(LUMOAUTH_|LUMO_|AGENT_)/.test(name)) delete env[name];
        }
        const done = spawnSync(process.execPath, ['--import', subpath('claude-agent-sdk'), join(here, 'example.mjs')], { cwd: here, env, encoding: 'utf8' });
        assert.equal(done.status, 0, done.stderr);
        const notSetUp = `${STOPPED} LumoAuth Guard is not set up: run npx lumoauth-guard setup. ${DID_NOT_RUN}`;
        assert.deepEqual(done.stdout.trim().split('\n'), [`Read: ${notSetUp}`, `mcp__shop__delete_customer: ${notSetUp}`, 'Done.']);
        assert.ok(done.stderr.includes('LumoAuth Guard is not set up: every tool call is blocked. Run: npx lumoauth-guard setup'), done.stderr);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});
