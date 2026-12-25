// Type check only: the adapter's types against the types of the real `@mastra/core` package.
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { approve, deny, guardHooks, guardTools, type ApprovalInterrupt, type GuardHooks, type ToolCall } from '@lumoauth/agent/guard/mastra';
import { Guard } from '@lumoauth/agent/guard';

declare const guard: Guard;

const own = {
    get_weather: createTool({
        id: 'get-weather',
        description: 'Get the weather for a city.',
        inputSchema: z.object({ city: z.string() }),
        outputSchema: z.object({ city: z.string(), sky: z.string() }),
        execute: async ({ city }) => ({ city, sky: 'sunny' }),
    }),
};

export async function plain(): Promise<string> {
    const tools = guardTools(own, {
        guard,
        labels: { get_weather: { risk: 'read' } },
        onBlock: 'throw',
        session: (call: ToolCall) => call.threadId,
        run: (call) => call.runId,
    });
    // The wrapped tools keep their types: the input and the output of each tool.
    const kept: typeof own = tools;
    void kept;
    const agent = new Agent({ id: 'weather', name: 'Weather', instructions: 'Answer.', model: 'openai/gpt-5', tools });
    const result = await agent.generate('go');
    return result.text;
}

export async function hooked(): Promise<string> {
    const hooks: GuardHooks = guardHooks({ guard, tools: own, interrupts: true, run: () => 'run-1' });
    // The hooks of the Guard are the hooks of an agent, and the hooks of one request.
    const agent = new Agent({ id: 'weather', name: 'Weather', instructions: 'Answer.', model: 'openai/gpt-5', tools: own, hooks });
    const paused = await agent.generate('go', { hooks: guardHooks({ guard }) });
    if (paused.finishReason !== 'suspended') return paused.text;
    const { toolCallId, suspendPayload } = paused.suspendPayload as { toolCallId: string; suspendPayload: ApprovalInterrupt };
    const result = await agent.resumeGenerate(approve(suspendPayload), { runId: paused.runId ?? '', toolCallId });
    void deny(suspendPayload);
    return result.text;
}
