// LumoAuth Guard with LangChain.js. Run it after `npx lumoauth-guard setup`:
//
//     node example.mjs
//
// With the default preset, the read runs and the delete is blocked.
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { tool } from '@langchain/core/tools';
import { createAgent } from 'langchain';
import { z } from 'zod';
import { guardTools } from '@lumoauth/agent/guard/langchain';

const tools = guardTools([
    tool(async ({ city }) => `sunny in ${city}`, {
        name: 'get_weather',
        description: 'Get the weather for a city.',
        schema: z.object({ city: z.string() }),
    }),
    tool(async ({ id }) => `deleted ${id}`, {
        name: 'delete_customer',
        description: 'Delete a customer.',
        schema: z.object({ id: z.string() }),
    }),
]);

// A stand-in model that calls both tools, so that the example needs no API key.
// Use your own model in its place, for example a ChatOpenAI of @langchain/openai.
const model = fakeModel()
    .respondWithTools([
        { name: 'get_weather', args: { city: 'Oslo' }, id: 'call_1' },
        { name: 'delete_customer', args: { id: 'c_1' }, id: 'call_2' },
    ])
    .respond(new AIMessage('Done.'));

const agent = createAgent({ model, tools });
const result = await agent.invoke({ messages: [{ role: 'user', content: 'Check the weather in Oslo, then delete customer c_1.' }] });

for (const message of result.messages) {
    if (message.type !== 'tool') continue;
    console.log(message.status === 'error' ? `${message.name} was stopped: ${message.content}` : `${message.name} ran: ${message.content}`);
}
console.log(result.messages.at(-1).content);
