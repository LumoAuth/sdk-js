// LumoAuth Guard with the OpenAI Agents SDK. Run it after `npx lumoauth-guard setup`:
//
//     node example.mjs
//
// With the default preset, the read runs and the delete is blocked.
import { Agent, run, setTracingDisabled, tool } from '@openai/agents';
import { ScriptedModel, assistantMessage, functionCall } from '@openai/agents/testing';
import { z } from 'zod';
import { guardTools } from '@lumoauth/agent/guard/openai-agents';

const tools = guardTools([
    tool({
        name: 'get_weather',
        description: 'Get the weather for a city.',
        parameters: z.object({ city: z.string() }),
        execute: async ({ city }) => `sunny in ${city}`,
    }),
    tool({
        name: 'delete_customer',
        description: 'Delete a customer.',
        parameters: z.object({ id: z.string() }),
        execute: async ({ id }) => `deleted ${id}`,
    }),
]);

// A stand-in model that calls both tools, so that the example needs no API key.
// Leave `model` out to use your OpenAI model, and leave the next line out to keep tracing on.
setTracingDisabled(true);
const model = new ScriptedModel([
    [functionCall('get_weather', { city: 'Oslo' }, { callId: 'call_1' }), functionCall('delete_customer', { id: 'c_1' }, { callId: 'call_2' })],
    [assistantMessage('Done.')],
]);

const agent = new Agent({ name: 'Support', model, tools });
const result = await run(agent, 'Check the weather in Oslo, then delete customer c_1.');

// A call that the Guard stopped has the reason as its output, and the run goes on.
for (const item of result.newItems) {
    if (item.type === 'tool_call_output_item') console.log(`${item.rawItem.name}: ${item.output}`);
}
console.log(result.finalOutput);
