import 'server-only';
import { NextResponse } from 'next/server';
import { LumoAuth, LumoAuthApiError } from '@lumoauth/client';
import type { Person } from './session';

// `baseUrl` is the root address of LumoAuth, without /orgs/...
const baseUrl = process.env.NEXT_PUBLIC_LUMOAUTH_DOMAIN;
const orgId = process.env.NEXT_PUBLIC_LUMOAUTH_ORG_ID;

if (!baseUrl) throw new Error('NEXT_PUBLIC_LUMOAUTH_DOMAIN must be set');
if (!orgId) throw new Error('NEXT_PUBLIC_LUMOAUTH_ORG_ID must be set');

/**
 * LumoAuth as the agent. The agent's access token carries its identity, and
 * LumoAuth enforces what the agent may do with the capabilities and policies
 * that you set in the portal.
 */
export const agentClient = new LumoAuth({
  baseUrl,
  orgId,
  token: () => process.env.LUMOAUTH_AGENT_TOKEN ?? '',
});

/**
 * Whether the signed-in person holds a permission. LumoAuth answers from the
 * person's roles. The client is new for each question, so that one person
 * never gets the cached answer of another.
 */
export function personMay(person: Person, permission: string): Promise<boolean> {
  return new LumoAuth({ baseUrl: baseUrl!, orgId, token: person.accessToken }).permissions.check(permission);
}

/**
 * The answer of a route when a call to LumoAuth fails. Examples: the agent
 * token has expired, or the agent may not act on behalf of users
 * (`delegation_not_permitted`). The action does not run.
 */
export function lumoError(err: unknown) {
  console.error(err);
  if (err instanceof LumoAuthApiError) {
    return NextResponse.json(
      { error: 'lumoauth_call_refused', status: err.statusCode, reason: err.message },
      { status: 502 },
    );
  }
  return NextResponse.json({ error: 'lumoauth_call_failed' }, { status: 502 });
}
