// Type check only: the adapter's types against the types of the real LangChain.js and LangGraph.js packages.
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { Command, END, MemorySaver, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import { createAgent } from 'langchain';
import { z } from 'zod';
import { approve, deny, guardMiddleware, guardTools, toolCallTasks, type ApprovalInterrupt, type GuardToolsOptions } from '@lumoauth/agent/guard/langchain';
import { Guard } from '@lumoauth/agent/guard';

declare const model: BaseChatModel;
declare const guard: Guard;

const getWeather = tool(async ({ city }) => `sunny in ${city}`, {
    name: 'get_weather',
    description: 'Get the weather for a city.',
    schema: z.object({ city: z.string() }),
});
const sendEmail = tool(async ({ to }) => `sent to ${to}`, {
    name: 'send_email',
    description: 'Send an e-mail.',
    schema: z.object({ to: z.string() }),
});
const own = [getWeather, sendEmail];

export async function agent(): Promise<string> {
    const options: GuardToolsOptions = { guard, labels: { send_email: { risk: 'external' } }, onBlock: 'return', interrupts: true, mcpServers: ['github'] };
    const tools = guardTools(own, options);
    // The wrapped tools keep their types.
    const kept: typeof own = tools;
    void kept;
    const graph = createAgent({ model, tools, middleware: [guardMiddleware({ guard, interrupts: true })], checkpointer: new MemorySaver() });
    const config = { configurable: { thread_id: 'thread-1' } };
    const paused = await graph.invoke({ messages: [{ role: 'user', content: 'go' }] }, config);
    for (const pause of paused.__interrupt__ ?? []) {
        const value = pause.value as ApprovalInterrupt;
        await graph.invoke(new Command({ resume: approve(value) }), config);
        if (pause.id !== undefined) await graph.invoke(new Command({ resume: { [pause.id]: deny(value) } }), config);
    }
    const last = paused.messages[paused.messages.length - 1];
    return String(last.content);
}

export function ownGraph() {
    const tools = guardTools(own, { guard, interrupts: true });
    // A tuple keeps the type of each tool.
    const [weather, email] = guardTools([getWeather, sendEmail] as const, { guard });
    const first: typeof getWeather = weather;
    const second: typeof sendEmail = email;
    void first;
    void second;
    return new StateGraph(MessagesAnnotation)
        .addNode('agent', async (state) => ({ messages: [await model.invoke(state.messages)] }))
        .addNode('tools', new ToolNode(tools))
        .addEdge(START, 'agent')
        .addConditionalEdges('agent', toolCallTasks('tools'), ['tools', END])
        .addEdge('tools', 'agent')
        .compile({ checkpointer: new MemorySaver() });
}
