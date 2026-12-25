// The length limits of a tool name at each place
// (sdk-contract/vectors/tool-names.json): the SDK uses the server's limit
// for the place, counts as the server counts, and never cuts a name.
//
// Skips the vector cases when the contract is not checked out next to sdk-js
// (LUMO_SDK_CONTRACT overrides the location).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
    AgentsModule,
    ApprovalsModule,
    CALL_NAME_MAX_LENGTH,
    HttpClient,
    LumoAuthValidationError,
    McpModule,
    callDigest,
} from '../dist/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/tool-names.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const vector = CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/tool-names.json'), 'utf8')) : { limits: [], authorization_cases: [] };

const BASE = 'https://app.lumoauth.dev';
const SERVER = 'mcp_0123456789abcdef01234567';
const USER = { type: 'user', id: '6f1c2d3e-0000-4000-8000-000000000001' };

function recording(answer) {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
        return new Response(JSON.stringify(answer(String(url))), { status: String(url).endsWith('/approvals') ? 201 : 200, headers: { 'Content-Type': 'application/json' } });
    };
    return { calls, fetch };
}

for (const c of vector.authorization_cases) {
    const title = c.tool.length > 24 ? `${c.tool.slice(0, 8)}… (${c.why})` : JSON.stringify(c.tool);
    test(`MCP tool authorization: tool ${title} is ${c.valid ? 'sent' : 'refused before any request'}`, { skip }, async () => {
        const forServer = recording(() => ({ allowed: true }));
        const mcp = new McpModule({ baseUrl: BASE, orgId: 'acme', token: () => 'mcp-server-token', fetch: forServer.fetch });
        const forAgent = recording(() => ({ allowed: true }));
        const agents = new AgentsModule(new HttpClient({ baseUrl: BASE, token: 'agent-token', fetch: forAgent.fetch }), 'acme');

        const attempts = [
            [forServer, () => mcp.authorizeTool({ serverId: SERVER, subject: USER, tool: c.tool })],
            [forAgent, () => agents.authorizeMcpTool(SERVER, c.tool)],
        ];
        for (const [recorded, attempt] of attempts) {
            const outcome = await attempt().then((result) => ({ result }), (error) => ({ error }));
            if (c.valid) {
                assert.equal(outcome.error, undefined, String(outcome.error));
                assert.equal(recorded.calls.length, 1);
                // The name goes out as it was given: nothing is cut.
                assert.equal(recorded.calls[0].body.tool, c.tool);
            } else {
                assert.ok(outcome.error instanceof LumoAuthValidationError, String(outcome.error));
                assert.equal(recorded.calls.length, 0);
            }
        }
    });
}

test('MCP tool authorization: the server id has the same limit of 80 bytes', { skip }, async () => {
    const limit = vector.limits.find((l) => l.place.startsWith('MCP tool authorization'));
    assert.equal(limit.max, 80);
    assert.equal(limit.counted_in, 'bytes of the UTF-8 text');
    const recorded = recording(() => ({ allowed: true }));
    const mcp = new McpModule({ baseUrl: BASE, orgId: 'acme', token: () => 'mcp-server-token', fetch: recorded.fetch });
    for (const serverId of ['s'.repeat(81), 'ä'.repeat(41)]) {
        await assert.rejects(mcp.authorizeTool({ serverId, subject: USER, tool: 'search' }), LumoAuthValidationError);
    }
    assert.equal(recorded.calls.length, 0);
    await mcp.authorizeTool({ serverId: 's'.repeat(80), subject: USER, tool: 'search' });
    assert.equal(recorded.calls.length, 1);
});

test('the name of a call: 1 to 128 characters, counted in characters, and sent whole', { skip }, async () => {
    const limit = vector.limits.find((l) => l.place.includes('the name of `call`'));
    assert.equal(limit.max, CALL_NAME_MAX_LENGTH);
    assert.equal(limit.counted_in, 'characters');

    const create = async (name) => {
        const recorded = recording(() => ({ approval_token: 'apr_1', status: 'pending' }));
        const approvals = new ApprovalsModule(new HttpClient({ baseUrl: BASE, token: 'agent-token', fetch: recorded.fetch }), 'acme');
        const outcome = await approvals.create({ taskId: 't-1', reason: 'r', call: { name, arguments: {} } }).then(() => null, (error) => error);
        return { outcome, calls: recorded.calls };
    };

    // 128 two-byte characters are 256 bytes, and they pass: this place counts characters.
    for (const name of ['a'.repeat(128), 'ä'.repeat(128), '\u{1F600}'.repeat(128)]) {
        const { outcome, calls } = await create(name);
        assert.equal(outcome, null, String(outcome));
        assert.equal(calls[0].body.authorization_details.type, name, 'the name is not cut');
        assert.equal(calls[0].body.authorization_details.call_sha256, callDigest(name, {}));
    }
    for (const name of ['', 'a'.repeat(129), 'ä'.repeat(129)]) {
        const { outcome, calls } = await create(name);
        assert.ok(outcome instanceof LumoAuthValidationError, `${name.length}: ${outcome}`);
        assert.equal(calls.length, 0);
    }
});

test('the tool of a receipt: 200 characters, and a longer name is refused, not cut', { skip }, async () => {
    const limit = vector.limits.find((l) => l.place.startsWith('A tool-call receipt'));
    assert.equal(limit.max, 200);
    const recorded = recording(() => ({ accepted: 1 }));
    const agents = new AgentsModule(new HttpClient({ baseUrl: BASE, token: 'agent-token', fetch: recorded.fetch }), 'acme');
    await agents.reportToolCalls([{ tool: 'ä'.repeat(200), decision: 'allowed' }]);
    assert.equal(recorded.calls.length, 1);
    assert.equal(recorded.calls[0].body.calls[0].tool, 'ä'.repeat(200));
    await assert.rejects(agents.reportToolCalls([{ tool: 'a'.repeat(201), decision: 'allowed' }]), LumoAuthValidationError);
    assert.equal(recorded.calls.length, 1);
});
