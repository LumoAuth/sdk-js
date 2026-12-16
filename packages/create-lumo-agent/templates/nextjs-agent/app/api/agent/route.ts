import { NextResponse } from 'next/server';
import { agentClient, lumoError } from '@/lib/lumo';
import { requirePerson } from '@/lib/session';

/**
 * Sample agent endpoint. Only a person who is signed in to this app may call it.
 *
 * `agent.isAllowed` is true when the agent has the capability `reports:send`
 * and no policy denies the action. Capabilities belong to agents. Permissions
 * such as `wires.approve` belong to people (see ../approval/route.ts).
 */
export async function POST(request: Request) {
  const person = await requirePerson(request);
  if (person instanceof Response) return person;

  const body = await request.json().catch(() => null);
  const task = body?.task;
  if (typeof task !== 'string' || task === '' || task.length > 100) {
    return NextResponse.json({ error: 'invalid_request', reason: 'task must be a text of up to 100 characters' }, { status: 400 });
  }

  let allowed: boolean;
  try {
    allowed = await agentClient.agent.isAllowed('reports:send', { task });
  } catch (err) {
    return lumoError(err);
  }
  if (!allowed) {
    return NextResponse.json({ error: 'denied', capability: 'reports:send' }, { status: 403 });
  }

  // Pretend the agent did some work.
  return NextResponse.json({
    ok: true,
    task,
    message: 'Agent completed task without human-in-the-loop.',
  });
}
