// A small MCP server on stdin and stdout for the tests. It needs no package.
//
//     node mcp-stdio-server.mjs <log file>
//
// Every tool call that reaches the server is written to the log file as one
// line of JSON, so a test can tell whether a tool ran and with which arguments.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = process.argv[2];
const note = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false };
const tools = [
    { name: 'read_note', description: 'Read a note.', inputSchema: note, annotations: { readOnlyHint: true } },
    { name: 'send_note', description: 'Send a note by e-mail.', inputSchema: note, annotations: { openWorldHint: true } },
    { name: 'delete_note', description: 'Delete a note.', inputSchema: note, annotations: { destructiveHint: true } },
    { name: 'read_broken', description: 'Read a note that the server cannot read.', inputSchema: note, annotations: { readOnlyHint: true } },
];

function answer(id, result) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.id === undefined || message.id === null) continue; // a notification
    if (message.method === 'initialize') {
        answer(message.id, {
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'notes', version: '1.0.0' },
        });
    } else if (message.method === 'tools/list') {
        answer(message.id, { tools });
    } else if (message.method === 'tools/call') {
        const { name, arguments: args } = message.params;
        if (log) appendFileSync(log, `${JSON.stringify([name, args])}\n`);
        if (name === 'read_broken') answer(message.id, { content: [{ type: 'text', text: 'the note is broken' }], isError: true });
        else answer(message.id, { content: [{ type: 'text', text: `${name} ${args.id}` }] });
    } else if (message.method === 'ping') {
        answer(message.id, {});
    } else {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } })}\n`);
    }
}
