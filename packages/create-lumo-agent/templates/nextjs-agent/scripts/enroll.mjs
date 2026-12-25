// Gives this machine its agent identity. `npm run dev` runs it first.
//
// The first run creates a key pair, prints a link, a code and the fingerprint
// of the key, and waits until a person approves them in the LumoAuth portal.
// Every later run finds the stored enrollment and returns at once.
//
// No secret goes into an environment file: the private key stays in
// ~/.lumoauth/agents, readable by your user only.
import { LumoAgent } from '@lumoauth/agent';
import {
  AGENT_ACTS_FOR_USERS,
  AGENT_CAPABILITIES,
  AGENT_NAME,
  AGENT_PROFILE,
  lumoAddress,
} from '../lib/agent-config.mjs';

try {
  const agent = await LumoAgent.enroll({
    ...lumoAddress(),
    profile: AGENT_PROFILE,
    name: AGENT_NAME,
    capabilities: AGENT_CAPABILITIES,
    delegation: AGENT_ACTS_FOR_USERS,
    // `npm run enroll -- --replace` enrolls again, with a new key.
    replace: process.argv.includes('--replace'),
    onCode: ({ verificationUriComplete, userCode, keyFingerprint, expiresIn }) => {
      console.log('');
      console.log('This machine has no agent identity yet. Approve it once:');
      console.log('');
      console.log(`  1. Open   ${verificationUriComplete}`);
      console.log(`  2. Code   ${userCode}`);
      console.log(`  3. Key    ${keyFingerprint}`);
      console.log('');
      console.log('Approve only when the page shows the same key fingerprint.');
      console.log(`Waiting for the approval (the code is valid for ${Math.round(expiresIn / 60)} minutes)...`);
    },
  });
  console.log(`Agent ${agent.clientId} is enrolled on this machine.`);
} catch (err) {
  // The message of an SDK error holds no key and no code.
  console.error(`The agent is not enrolled: ${err instanceof Error ? err.message : 'unknown error'}`);
  process.exit(1);
}
