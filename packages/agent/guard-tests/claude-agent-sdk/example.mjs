// LumoAuth Guard with the Claude Agent SDK. Run it after `npx lumoauth-guard setup`:
//
//     node example.mjs
//
// With the default preset, the read runs and the delete is blocked.
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { Guard } from '@lumoauth/agent/guard';
import { guardOptions, guardTools } from '@lumoauth/agent/guard/claude-agent-sdk';
import { FakeClaudeCode } from './fake-claude-code.mjs';

const guard = new Guard();

// A tool of your own process: wrap it before you give it to the server.
const tools = guardTools(
    [
        tool('delete_customer', 'Delete a customer.', { id: z.string() }, async ({ id }) => ({
            content: [{ type: 'text', text: `deleted ${id}` }],
        })),
    ],
    { guard },
);

// The Guard checks every tool call of the session: the tools of Claude Code and the tools of your servers.
const options = guardOptions(guard, {
    mcpServers: { shop: createSdkMcpServer({ name: 'shop', tools }) },
    allowedTools: ['Read', 'mcp__shop__delete_customer'],
});

// A stand-in for Claude Code that calls both tools, so that the example needs no Claude Code and no API key.
// Leave `claude` and the two options after `...options` out to use Claude Code.
const claude = new FakeClaudeCode(async (claudeCode) => {
    for (const [name, input] of [
        ['Read', { file_path: '/tmp/notes.txt' }],
        ['mcp__shop__delete_customer', { id: 'c_1' }],
    ]) {
        const call = await claudeCode.toolCall(name, input, { allowed: true });
        // A call that the Guard stopped has the reason as its result, and the session goes on.
        console.log(`${name}: ${call.ran ? JSON.stringify(call.result) : call.stopped}`);
    }
});

for await (const message of query({
    prompt: 'Read /tmp/notes.txt, then delete customer c_1.',
    options: { ...options, pathToClaudeCodeExecutable: '/nonexistent/claude', spawnClaudeCodeProcess: claude.spawn },
})) {
    if (message.type === 'result') console.log(message.result);
}
