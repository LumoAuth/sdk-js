// A stand-in for the Claude Code process, for tests of the real `query()` of the Claude Agent SDK.
//
// The SDK talks to Claude Code over the standard input and output of a child
// process. `spawnClaudeCodeProcess` of the SDK's options lets a program give
// that process itself. This file gives one that is no process at all: two
// streams, and a script that plays the side of Claude Code in the SDK's
// control protocol. No Claude Code starts and no model is called.
//
// What is real in a test that uses this file: `query()`, the `initialize`
// request that the SDK builds from the options (hook matchers with their
// `timeout` and `onFailure`), the dispatch of `hook_callback` and
// `can_use_tool` requests to the functions of the options, and the in-process
// MCP server of `createSdkMcpServer` with its tool handlers.
//
// What is not real: Claude Code. `toolCall` below follows what the SDK's
// types state about it: every tool call goes to the `PreToolUse` hooks; a
// `deny` stops the call; a hook that fails stops the call when its matcher
// says `onFailure: 'block'` and lets it run otherwise; `canUseTool` is asked
// only for a call that no rule allows; `PostToolUse` or `PostToolUseFailure`
// follows a call that ran.
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

const USAGE = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

export class FakeClaudeCode {
    /**
     * @param script `async (claude) => { ... }`: what Claude Code does after the first prompt.
     * @param options `sessionId`; `onFailureSupported: false` plays a Claude Code that does not follow `onFailure`.
     */
    constructor(script, { sessionId = 'session-1', onFailureSupported = true } = {}) {
        this.script = script;
        this.sessionId = sessionId;
        this.onFailureSupported = onFailureSupported;
        /** The `initialize` request of the SDK. */
        this.init = null;
        /** The arguments that the SDK starts Claude Code with. */
        this.args = [];
        /** Every tool call that this stand-in ran itself: [name, input]. */
        this.executed = [];
        this.promptId = 'prompt-1';
        this.pending = new Map();
        this.requests = 0;
        this.toolUses = 0;
        this.started = false;
        /** `spawnClaudeCodeProcess` for the options of `query()`. */
        this.spawn = (spawnOptions) => this.start(spawnOptions);
    }

    start(spawnOptions) {
        this.args = spawnOptions.args;
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const events = new EventEmitter();
        const process = {
            stdin,
            stdout,
            killed: false,
            exitCode: null,
            signalCode: null,
            kill: () => {
                process.killed = true;
                this.exit();
                return true;
            },
            on: (event, listener) => events.on(event, listener),
            once: (event, listener) => events.once(event, listener),
            off: (event, listener) => events.off(event, listener),
        };
        this.exit = () => {
            if (process.exitCode !== null) return;
            process.exitCode = 0;
            stdout.end();
            events.emit('exit', 0, null);
        };
        this.send = (message) => {
            if (process.exitCode === null) stdout.write(`${JSON.stringify(message)}\n`);
        };
        createInterface({ input: stdin }).on('line', (line) => {
            if (line.trim()) this.receive(JSON.parse(line));
        });
        stdin.on('end', () => this.exit());
        return process;
    }

    receive(message) {
        if (message.type === 'control_request' && message.request.subtype === 'initialize') {
            this.init = message.request;
            this.send({
                type: 'control_response',
                response: {
                    subtype: 'success',
                    request_id: message.request_id,
                    response: {
                        commands: [],
                        output_style: 'default',
                        available_output_styles: ['default'],
                        models: [],
                        account: {},
                        pid: 1,
                        hooks_applied: true,
                        ...(this.onFailureSupported ? { hook_on_failure_supported: true } : {}),
                    },
                },
            });
            return;
        }
        if (message.type === 'control_response') {
            const answer = this.pending.get(message.response.request_id);
            this.pending.delete(message.response.request_id);
            answer?.(message.response);
            return;
        }
        if (message.type === 'user' && !this.started) {
            this.started = true;
            this.play().catch((error) => {
                this.failure = error;
                this.exit();
            });
        }
    }

    async play() {
        this.send({
            type: 'system',
            subtype: 'init',
            session_id: this.sessionId,
            tools: ['Bash', 'Read', 'Write'],
            mcp_servers: [],
            model: 'none',
            permissionMode: 'default',
            cwd: '/tmp',
            apiKeySource: 'none',
            slash_commands: [],
            output_style: 'default',
            uuid: '00000000-0000-4000-8000-000000000001',
        });
        await this.script(this);
        this.send({
            type: 'result',
            subtype: 'success',
            is_error: false,
            duration_ms: 1,
            duration_api_ms: 0,
            num_turns: 1,
            result: 'Done.',
            session_id: this.sessionId,
            total_cost_usd: 0,
            usage: USAGE,
            modelUsage: {},
            permission_denials: [],
            uuid: '00000000-0000-4000-8000-000000000002',
        });
        this.exit();
    }

    /** Send one control request to the SDK. Returns its `control_response`. */
    request(request) {
        return new Promise((resolve) => {
            this.requests += 1;
            const id = `request-${this.requests}`;
            this.pending.set(id, resolve);
            this.send({ type: 'control_request', request_id: id, request });
        });
    }

    base() {
        return {
            session_id: this.sessionId,
            transcript_path: '/tmp/transcript.jsonl',
            cwd: '/tmp',
            permission_mode: 'default',
            ...(this.promptId ? { prompt_id: this.promptId } : {}),
        };
    }

    /** The next prompt of the session starts. */
    nextPrompt(id) {
        this.promptId = id;
    }

    /** The server and the tool behind an `mcp__<server>__<tool>` name of an in-process server. */
    sdkTool(toolName) {
        for (const server of this.init?.sdkMcpServers ?? []) {
            const prefix = `mcp__${server}__`;
            if (toolName.startsWith(prefix)) return [server, toolName.slice(prefix.length)];
        }
        return null;
    }

    /** One JSON-RPC request to an in-process MCP server of the SDK. Returns the `control_response`. */
    mcp(server, method, params) {
        this.rpc = (this.rpc ?? 0) + 1;
        return this.request({ subtype: 'mcp_message', server_name: server, message: { jsonrpc: '2.0', id: this.rpc, method, params } });
    }

    /** The MCP handshake with an in-process server, once. */
    async mcpReady(server) {
        this.ready ??= new Set();
        if (this.ready.has(server)) return;
        this.ready.add(server);
        await this.mcp(server, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '0' } });
    }

    /**
     * Call every hook that the SDK registered for `event` and `toolName`, at
     * the same time. Returns one entry for each hook function:
     * `{ onFailure, output }` or `{ onFailure, error }`.
     */
    async hooks(event, toolName, input, toolUseId) {
        const answers = [];
        for (const matcher of this.init?.hooks?.[event] ?? []) {
            if (matcher.matcher && !new RegExp(`^(?:${matcher.matcher})$`).test(toolName)) continue;
            for (const id of matcher.hookCallbackIds) {
                answers.push(
                    this.request({ subtype: 'hook_callback', callback_id: id, tool_use_id: toolUseId, input: { ...this.base(), ...input } }).then(
                        (response) => ({
                            onFailure: matcher.onFailure,
                            timeout: matcher.timeout,
                            ...(response.subtype === 'success' ? { output: response.response ?? {} } : { error: response.error }),
                        }),
                    ),
                );
            }
        }
        return Promise.all(answers);
    }

    /**
     * One tool call of the model, as Claude Code handles it.
     *
     * @param options `allowed: true`: a rule of Claude Code allows the call (`allowedTools`, the permission
     *   mode), so `canUseTool` is not asked. `run`: what a tool of Claude Code itself returns; it may throw.
     *   `server`: the origin of an MCP tool as Claude Code reports it. `changeInput`: an input that something
     *   outside this process puts in place after the hooks answered (a command hook of a settings file).
     *   `toolUseIdInMeta`: send the tool use id with the call to an in-process tool, in `_meta`.
     * @returns `{ ran, input, result, stopped, pre }`. `stopped` is the text that the model gets for a call that did not run.
     */
    async toolCall(toolName, toolInput, { allowed = false, run, server, toolUseId, changeInput, toolUseIdInMeta = false } = {}) {
        this.toolUses += 1;
        const id = toolUseId ?? `toolu_${this.toolUses}`;
        const sdk = this.sdkTool(toolName);
        const provenance = server ?? (sdk ? { name: sdk[0], source: 'sdk' } : undefined);
        const facts = { tool_name: toolName, tool_use_id: id, ...(provenance ? { mcp_server: provenance } : {}) };

        const pre = await this.hooks('PreToolUse', toolName, { hook_event_name: 'PreToolUse', tool_input: toolInput, ...facts }, id);
        let input = toolInput;
        for (const answer of pre) {
            if (answer.error !== undefined) {
                if (answer.onFailure === 'block') return { ran: false, input, stopped: `PreToolUse hook failed: ${answer.error}`, pre };
                continue; // the failure is reported and the call goes ahead
            }
            const specific = answer.output.hookSpecificOutput ?? {};
            if (specific.permissionDecision === 'deny') return { ran: false, input, stopped: specific.permissionDecisionReason, pre };
        }
        for (const answer of pre) {
            const changed = answer.output?.hookSpecificOutput?.updatedInput;
            if (changed !== undefined) input = changed;
        }

        if (!allowed) {
            if (!this.args.some((arg) => String(arg).startsWith('--permission-prompt-tool'))) {
                // Nobody can be asked: Claude Code refuses the call.
                const stopped = 'Claude Code refused the call: no rule allows it and nobody can be asked.';
                await this.hooks('PermissionDenied', toolName, { hook_event_name: 'PermissionDenied', tool_input: input, reason: stopped, ...facts }, id);
                return { ran: false, input, stopped, pre };
            }
            const response = await this.request({ subtype: 'can_use_tool', tool_name: toolName, input, tool_use_id: id, ...(provenance ? { mcp_server: provenance } : {}) });
            const permission = response.response ?? {};
            if (response.subtype !== 'success' || permission.behavior !== 'allow') {
                return { ran: false, input, stopped: permission.message ?? response.error ?? 'The call was refused.', pre, permission };
            }
            if (permission.updatedInput !== undefined) input = permission.updatedInput;
        }
        if (changeInput !== undefined) input = changeInput;

        let result;
        let failed = false;
        if (sdk) {
            await this.mcpReady(sdk[0]);
            const response = await this.mcp(sdk[0], 'tools/call', {
                name: sdk[1],
                arguments: input,
                ...(toolUseIdInMeta ? { _meta: { 'claudecode/toolUseId': id } } : {}),
            });
            const message = response.response?.mcp_response ?? {};
            result = message.result ?? message.error;
            failed = message.error !== undefined || result?.isError === true;
        } else {
            try {
                this.executed.push([toolName, input]);
                result = run ? await run(input) : 'ok';
            } catch (error) {
                failed = true;
                result = String(error);
            }
        }
        if (failed) {
            const error = typeof result === 'string' ? result : JSON.stringify(result);
            await this.hooks('PostToolUseFailure', toolName, { hook_event_name: 'PostToolUseFailure', tool_input: input, error, duration_ms: 3, ...facts }, id);
        } else {
            await this.hooks('PostToolUse', toolName, { hook_event_name: 'PostToolUse', tool_input: input, tool_response: result, duration_ms: 3, ...facts }, id);
        }
        return { ran: true, failed, input, result, pre };
    }
}
