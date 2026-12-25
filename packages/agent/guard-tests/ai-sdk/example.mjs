// LumoAuth Guard with the Vercel AI SDK. Run it after `npx lumoauth-guard setup`:
//
//     node example.mjs
//
// With the default preset, the read runs and the delete is blocked.
import { generateText, isStepCount, jsonSchema, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { guardTools } from '@lumoauth/agent/guard/ai-sdk';

const tools = guardTools({
    get_weather: tool({
        description: 'Get the weather for a city.',
        inputSchema: jsonSchema({ type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }),
        execute: async ({ city }) => `sunny in ${city}`,
    }),
    delete_customer: tool({
        description: 'Delete a customer.',
        inputSchema: jsonSchema({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }),
        execute: async ({ id }) => `deleted ${id}`,
    }),
});

// A stand-in model that calls both tools, so that the example needs no API key.
// Use your own model in its place, for example openai('gpt-5') of @ai-sdk/openai.
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const model = new MockLanguageModelV4({
    doGenerate: [
        {
            content: [
                { type: 'tool-call', toolCallId: 'call_1', toolName: 'get_weather', input: '{"city":"Oslo"}' },
                { type: 'tool-call', toolCallId: 'call_2', toolName: 'delete_customer', input: '{"id":"c_1"}' },
            ],
            finishReason: { unified: 'tool-calls', raw: undefined },
            usage,
            warnings: [],
        },
        { content: [{ type: 'text', text: 'Done.' }], finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] },
    ],
});

const result = await generateText({ model, tools, prompt: 'Check the weather in Oslo, then delete customer c_1.', stopWhen: isStepCount(3) });

for (const part of result.steps.flatMap((step) => step.content)) {
    if (part.type === 'tool-result') console.log(`${part.toolName} ran: ${part.output}`);
    if (part.type === 'tool-error') console.log(`${part.toolName} was stopped: ${part.error.message}`);
}
console.log(result.text);
