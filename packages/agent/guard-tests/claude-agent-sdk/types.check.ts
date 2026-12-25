// Type check only: the adapter's types against the types of the real `@anthropic-ai/claude-agent-sdk` package.
//
// The adapter is imported from the built file. With the `exports` entry in the package it is
// `@lumoauth/agent/guard/claude-agent-sdk`, and `Guard` is the class of `@lumoauth/agent/guard`.
import {
    createSdkMcpServer,
    query,
    tool,
    type CanUseTool,
    type HookCallback,
    type HookCallbackMatcher,
    type Options,
    type SDKMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { BUILT_IN_LABELS, guardOptions, guardTools, type Guard, type GuardOptionsSettings } from '../../dist/guard/adapters/claude-agent-sdk.mjs';

declare const guard: Guard;

const getOrder = tool('get_order', 'Get an order.', { id: z.string() }, async ({ id }) => ({ content: [{ type: 'text', text: `order ${id}` }] }));
const sendEmail = tool(
    'send_email',
    'Send an e-mail.',
    { to: z.string() },
    async ({ to }) => ({ content: [{ type: 'text', text: `sent to ${to}` }] }),
    { annotations: { openWorldHint: true } },
);

export async function session(): Promise<SDKMessage[]> {
    const own = [getOrder, sendEmail];
    const tools = guardTools(own, { guard, labels: { send_email: { risk: 'external', egress: true } } });
    // The wrapped tools keep their types, and the server of the SDK takes them.
    const kept: typeof own = tools;
    void kept;
    const one = guardTools([getOrder] as const);
    const first: typeof getOrder = one[0];
    void first;
    const server = createSdkMcpServer({ name: 'shop', version: '1.0.0', tools });

    const audit: HookCallback = async () => ({});
    const canUseTool: CanUseTool = async (_toolName, input) => ({ behavior: 'allow', updatedInput: input });
    const mine: Options = {
        mcpServers: { shop: server },
        allowedTools: ['Read', 'Grep'],
        permissionMode: 'default',
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [audit] }] },
        canUseTool,
    };
    const settings: GuardOptionsSettings = { labels: { mcp__github__create_issue: { risk: 'external' } }, timeout: 240 };
    // The result has the type of the SDK's own options.
    const options: Options = guardOptions(guard, mine, settings);
    const matchers: HookCallbackMatcher[] | undefined = options.hooks?.PreToolUse;
    void matchers;
    const plain: Options = guardOptions(guard, { allowedTools: ['Read'] });
    void plain;
    const label = BUILT_IN_LABELS.Glob;
    void label;

    const messages: SDKMessage[] = [];
    for await (const message of query({ prompt: 'Fix the failing test.', options })) messages.push(message);
    return messages;
}

export function refused(): void {
    // @ts-expect-error the Guard comes first
    guardOptions({ allowedTools: ['Read'] });
    // @ts-expect-error a label has fixed risk values
    guardOptions(guard, {}, { labels: { Bash: { risk: 'harmless' } } });
    // @ts-expect-error guardTools takes a list of tools
    guardTools('get_order', { guard });
    // @ts-expect-error a server is not a tool
    guardTools([createSdkMcpServer({ name: 'shop', tools: [] })], { guard });
    // @ts-expect-error hooks is an object of matcher lists
    guardOptions(guard, { hooks: [] as string[] });
}
