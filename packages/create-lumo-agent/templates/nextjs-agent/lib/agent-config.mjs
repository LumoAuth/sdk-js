// What this agent is and what it asks for. `scripts/enroll.mjs` sends it to
// LumoAuth when the machine enrolls, and `lib/lumo.ts` loads the enrollment
// that was stored for it. Plain JavaScript, so that both can import it.

/** The name of the stored enrollment on this machine. One per app. */
export const AGENT_PROFILE = '{{projectName}}';

/** The agent's name on the approval page. */
export const AGENT_NAME = '{{projectName}}';

/**
 * The capabilities that the agent asks for, written `<resource>:<action>`.
 * The approver sees the list and can take entries out. LumoAuth grades the
 * risk of each one itself.
 */
export const AGENT_CAPABILITIES = [
  { scope: 'reports:send', risk: 'write', label: 'Send reports', checked: true },
];

/** The agent asks people for approvals, so it acts on behalf of users. */
export const AGENT_ACTS_FOR_USERS = true;

/** Where LumoAuth is, from the same variables as the sign-in. */
export function lumoAddress() {
  const baseUrl = process.env.NEXT_PUBLIC_LUMOAUTH_URL;
  const orgId = process.env.NEXT_PUBLIC_LUMOAUTH_ORG_ID;
  if (!baseUrl) throw new Error('NEXT_PUBLIC_LUMOAUTH_URL must be set');
  if (!orgId) throw new Error('NEXT_PUBLIC_LUMOAUTH_ORG_ID must be set');
  return { baseUrl, orgId };
}
