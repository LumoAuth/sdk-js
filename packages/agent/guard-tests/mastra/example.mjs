// LumoAuth Guard with Mastra. Run it after `npx lumoauth-guard setup`:
//
//     node example.mjs
//
// With the default preset, the read runs and the delete is blocked.
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { z } from 'zod';
import { guardTools } from '@lumoauth/agent/guard/mastra';

const tools = guardTools({
    get_weather: createTool({
        id: 'get-weather',
        description: 'Get the weather for a city.',
        inputSchema: z.object({ city: z.string() }),
        execute: async ({ city }) => `sunny in ${city}`,
    }),
    delete_customer: createTool({
        id: 'delete-customer',
        description: 'Delete a customer.',
        inputSchema: z.object({ id: z.string() }),
        execute: async ({ id }) => `deleted ${id}`,
    }),
});

// A stand-in model that calls both tools, so that the example needs no API key.
// Use your own model in its place, for example 'openai/gpt-5'.
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const answers = [
    {
        content: [
            { type: 'tool-call', toolCallId: 'call_1', toolName: 'get_weather', input: '{"city":"Oslo"}' },
            { type: 'tool-call', toolCallId: 'call_2', toolName: 'delete_customer', input: '{"id":"c_1"}' },
        ],
        finishReason: 'tool-calls',
        usage,
        warnings: [],
    },
    { content: [{ type: 'text', text: 'Done.' }], finishReason: 'stop', usage, warnings: [] },
];
const model = new MastraLanguageModelV2Mock({ doGenerate: async () => answers.shift() });

const agent = new Agent({ id: 'support', name: 'Support', instructions: 'Help the customer.', model, tools });
const result = await agent.generate('Check the weather in Oslo, then delete customer c_1.');

for (const part of result.steps.flatMap((step) => step.content)) {
    if (part.type !== 'tool-result') continue;
    const stopped = part.output.type === 'error-text';
    console.log(`${part.toolName} ${stopped ? 'was stopped' : 'ran'}: ${part.output.value}`);
}
console.log(result.text);
