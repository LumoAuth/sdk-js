import 'server-only';
import { NextResponse } from 'next/server';
import { LumoAgent, LumoAuthApiError, LumoAuthConfigError } from '@lumoauth/agent';
import { LumoAuth } from '@lumoauth/client';
import { AGENT_PROFILE, lumoAddress } from './agent-config.mjs';
import type { Person } from './session';

// `baseUrl` is the root address of LumoAuth, without /orgs/...
const { baseUrl, orgId } = lumoAddress();

/**
 * LumoAuth as the agent. The agent has no token and no secret in an
 * environment file: it loads the enrollment that `npm run enroll` stored on
 * this machine, and signs in with the key of that enrollment. LumoAuth
 * enforces what the agent may do with the capabilities that the approver
 * granted and with the policies of the portal.
 *
 * Creating the agent makes no request. On a machine that is not enrolled,
 * the first call throws LumoAuthConfigError (see `lumoError` below).
 */
export const agent = new LumoAgent({ baseUrl, orgId, profile: AGENT_PROFILE });

/**
 * Whether the signed-in person holds a permission. LumoAuth answers from the
 * person's roles. The client is new for each question, so that one person
 * never gets the cached answer of another.
 */
export function personMay(person: Person, permission: string): Promise<boolean> {
  return new LumoAuth({ baseUrl, orgId, token: person.accessToken }).permissions.check(permission);
}

/**
 * The answer of a route when a call to LumoAuth fails. Examples: the machine
 * is not enrolled, or the agent may not act on behalf of users
 * (`delegation_not_permitted`). The action does not run.
 */
export function lumoError(err: unknown) {
  if (err instanceof LumoAuthConfigError) {
    console.error(err.message);
    return NextResponse.json(
      { error: 'agent_not_enrolled', reason: 'Run `npm run enroll` on the server and approve the code.' },
      { status: 503 },
    );
  }
  console.error(err);
  if (err instanceof LumoAuthApiError) {
    return NextResponse.json(
      { error: 'lumoauth_call_refused', status: err.statusCode, reason: err.message },
      { status: 502 },
    );
  }
  return NextResponse.json({ error: 'lumoauth_call_failed' }, { status: 502 });
}
