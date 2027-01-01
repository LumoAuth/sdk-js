// Type check only: the adapter's types against the types of the real `ai` package.
import { generateText, jsonSchema, streamText, tool, type LanguageModel } from 'ai';
import { guardTools, toolApproval, type ApprovalStore, type ToolDecision } from '@lumoauth/agent/guard/ai-sdk';
import { Guard } from '@lumoauth/agent/guard';

declare const model: LanguageModel;
declare const guard: Guard;
declare const store: ApprovalStore;

const own = {
    get_weather: tool({
        description: 'Get the weather for a city.',
        inputSchema: jsonSchema<{ city: string }>({ type: 'object', properties: { city: { type: 'string' } } }),
        execute: async ({ city }) => ({ city, sky: 'sunny' }),
    }),
};

export async function plain(): Promise<string> {
    const shown: ToolDecision[] = [];
    const tools = guardTools(own, { guard, labels: { get_weather: { risk: 'read' } }, onBlock: 'throw', onDecision: (decision) => shown.push(decision) });
    const link: string | null | undefined = shown[0]?.approvalUrl;
    void link;
    // The wrapped tools keep their types: the input and the output of each tool.
    const kept: typeof own = tools;
    void kept;
    const result = await generateText({ model, tools, prompt: 'go' });
    void streamText({ model, tools, prompt: 'go' });
    return result.text;
}

export async function paused(): Promise<string> {
    const tools = guardTools(own, { guard, interrupts: { store }, session: (call) => String(call.toolCallId) });
    const result = await generateText({ model, tools, toolApproval: toolApproval(tools), prompt: 'go' });
    void streamText({ model, tools, toolApproval: toolApproval(tools), prompt: 'go' });
    return result.text;
}
