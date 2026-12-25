// Type check only: the adapter's types against the types of the real `@openai/agents` package.
//
// The adapter is imported from the built file. With the `exports` entry in the package it is
// `@lumoauth/agent/guard/openai-agents`, and `Guard` is the class of `@lumoauth/agent/guard`.
import { Agent, MCPServerStdio, run, tool, type MCPServer, type RunState } from '@openai/agents';
import { z } from 'zod';
import {
    approve,
    guardMcpServer,
    guardTools,
    interruptValue,
    reject,
    type ApprovalInterrupt,
    type Guard,
} from '../../dist/guard/adapters/openai-agents.mjs';

declare const guard: Guard;

interface Thread {
    threadId: string;
}

const getWeather = tool({
    name: 'get_weather',
    description: 'Get the weather for a city.',
    parameters: z.object({ city: z.string() }),
    execute: async ({ city }) => ({ city, sky: 'sunny' }),
});
const sendEmail = tool({
    name: 'send_email',
    description: 'Send an e-mail.',
    parameters: z.object({ to: z.string() }),
    execute: async ({ to }) => `sent to ${to}`,
});

export async function plain(): Promise<string | undefined> {
    const own = [getWeather, sendEmail];
    const tools = guardTools(own, {
        guard,
        labels: { send_email: { risk: 'external', egress: true } },
        session: (runContext) => (runContext.context as Thread).threadId,
    });
    // The wrapped tools keep their types.
    const kept: typeof own = tools;
    void kept;
    const one = guardTools([getWeather] as const);
    const first: typeof getWeather = one[0];
    void first;
    const agent = new Agent<Thread>({ name: 'Support', tools });
    const result = await run(agent, 'go', { context: { threadId: 'thread-1' } });
    return result.finalOutput;
}

export async function paused(store: { put(state: string, requests: ApprovalInterrupt[]): Promise<void> }): Promise<string | undefined> {
    const tools = guardTools([sendEmail], { guard, interrupts: true });
    const agent = new Agent({ name: 'Support', tools });
    let result = await run(agent, 'go');
    while (result.interruptions.length > 0) {
        const requests: ApprovalInterrupt[] = [];
        for (const item of result.interruptions) {
            const value: ApprovalInterrupt | undefined = interruptValue(item, { guard });
            if (value !== undefined) requests.push(value);
            if (value?.risk === 'external') await reject(result.state, item, { guard, message: 'Not today.' });
            else approve(result.state, item, { guard, request: value, remember: false });
        }
        await store.put(result.state.toString(), requests);
        result = await run(agent, result.state);
    }
    return result.finalOutput;
}

export async function restored(state: RunState<unknown, Agent>, request: unknown): Promise<void> {
    for (const item of state.getInterruptions()) {
        approve(state, item, { request });
        await reject(state, item, { request });
    }
}

export function mcp(): Agent {
    const server = guardMcpServer(guard, new MCPServerStdio({ name: 'files', fullCommand: 'npx -y @modelcontextprotocol/server-filesystem .' }), {
        labels: { read_file: { risk: 'read', pathArgs: ['path'] } },
    });
    // The server keeps its class.
    const kept: MCPServerStdio = server;
    const general: MCPServer = guardMcpServer(guard, kept as MCPServer);
    void general;
    return new Agent({ name: 'Support', mcpServers: [server] });
}

export function mistakes(): void {
    // @ts-expect-error a risk that does not exist
    guardTools([getWeather], { labels: { get_weather: { risk: 'harmless' } } });
    // @ts-expect-error the session is a function of the run context
    guardTools([getWeather], { session: 'thread-1' });
    // @ts-expect-error an object without callTool and listTools is no MCP server
    guardMcpServer(guard, { name: 'files' });
    // @ts-expect-error the Guard comes first
    guardMcpServer(new MCPServerStdio({ name: 'files', fullCommand: 'x' }), guard);
}
