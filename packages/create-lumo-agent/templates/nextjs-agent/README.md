# {{projectName}}

A LumoAuth-secured AI agent demo, built with Next.js, `@lumoauth/nextjs` and `@lumoauth/agent`.

- People sign in with LumoAuth. The server runs the sign-in and keeps the tokens in an encrypted, httpOnly cookie. No token reaches the browser.
- The agent has an identity of its own. The machine enrolls once, and no token or secret of the agent is in an environment file.
- `/api/agent` checks that the agent has the capability `reports:send` before it works.
- `/api/approval` asks the signed-in person to approve a wire transfer on their phone before the agent makes it.

## Set it up

You need Node 20.9 or newer. In the portal of your organization:

1. **The application.** Open **Applications** and copy the client ID of the **Starter App** into `NEXT_PUBLIC_LUMOAUTH_CLIENT_ID` in `.env.local`. The application already allows the redirect URI `http://localhost:3000/auth/callback`. On its **Configuration** tab, expand **Logout**, enter `http://localhost:3000/` under **Post-logout redirect URIs**, and click **Save configuration**. The browser then comes back to this app after a sign-out. To use an application of your own, create a **Single-page or mobile app** with that redirect URI.
2. **The approver.** Only a person with the permission `wires.approve` may approve a wire. The administrators of your organization have it, so you can try the demo with your own account. To let other people approve, open **Roles & permissions** in the portal and add **Approve wires** to a role that they have.

Then start the app:

```bash
npm install
npm run dev
```

## The first run

The agent needs an identity before the app starts. On the first run, `npm run dev` prints three values and waits:

```text
This machine has no agent identity yet. Approve it once:

  1. Open   https://app.lumoauth.dev/orgs/acme-corp/portal/agents/enroll?code=BCDF-GHJK
  2. Code   BCDF-GHJK
  3. Key    0wrS-NmDS-VqtN-9lFD

Approve only when the page shows the same key fingerprint.
```

1. Open the link and sign in to the portal.
2. Check that the page shows the same code and the same key fingerprint as your terminal. The fingerprint names the key that this machine created. When it differs, do not approve.
3. Check the capabilities that the agent asks for (`reports:send`, and acting on behalf of users for the approvals), and approve.

The terminal then prints `Agent agt_… is enrolled on this machine`, and the app starts. Open <http://localhost:3000> and sign in.

- **Run agent task** shows `"ok": true`. For an agent without the capability, the answer is `"error": "denied"`.
- **Run risky task** sends "Wire $4,500 to vendor INV-7741" to your phone. You need the LumoAuth app on the phone, set up under **Sign-in & security** in your account. Without it, the answer is `"error": "approval_not_delivered"`, and LumoAuth sends you an email.

Every later run finds the stored enrollment and starts at once. The enrollment is two files in `~/.lumoauth/agents/`, outside this folder: a record without a secret, and the private key, which only your user can read. The private key never leaves the machine. To enroll again with a new key, run `npm run enroll -- --replace`. To change what the agent asks for, edit `lib/agent-config.mjs` and enroll again.

## Who may do what

Each API route first calls `requirePerson()` from `lib/session.ts`. Keep that line in every route that you add.

| Request | Answer |
|---|---|
| Not from a page of this app (the `Origin` header is not the origin of `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI`) | `403 forbidden_origin` |
| Nobody is signed in, or LumoAuth no longer accepts the session | `401 sign_in_required` |
| `/api/agent`, and the agent lacks `reports:send` | `403 denied` |
| `/api/approval`, and the person lacks `wires.approve` | `403 not_an_approver` |
| `/api/approval`, and the person has no phone enrolled | `409 approval_not_delivered` |
| The machine is not enrolled | `503 agent_not_enrolled`. Run `npm run enroll` |
| LumoAuth refuses the agent's call | `502 lumoauth_call_refused` with the reason. `delegation_not_permitted` means that the approver did not let the agent act on behalf of users. |

The approver is always the person in the session. The route ignores an approver that the request names, and it keeps the approval token on the server.

## Files

| File | What it does |
|---|---|
| `lib/auth.ts` | Sets up sign-in and sign-out on the server |
| `lib/session.ts` | `requirePerson()`: the signed-in person, or the refusal |
| `lib/agent-config.mjs` | The agent's name and the capabilities that it asks for |
| `scripts/enroll.mjs` | Enrolls this machine with `LumoAgent.enroll()`. `npm run dev` runs it first |
| `lib/lumo.ts` | The agent (`LumoAgent`), which loads the stored enrollment, and the permission check for a person |
| `app/api/agent/route.ts` | The agent's task |
| `app/api/approval/route.ts` | The approval on the phone |
| `app/api/auth/[...lumoauth]/route.ts` | `/api/auth/login` and `/api/auth/logout` |
| `app/auth/callback/route.ts` | Where LumoAuth sends the person back after the sign-in |
| `proxy.ts` | Replaces an access token that is about to expire |
| `app/page.tsx`, `app/agent-demo.tsx` | The page, and its two buttons |
| `next.config.js` | Security headers. No other site may show the app in a frame. |

## In production

- Set `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI` to `https://your-app.example.com/auth/callback`, with your own address, and build again. Register it as a redirect URI, and `https://your-app.example.com/` as a post-logout redirect URI. The session cookie is then limited to HTTPS.
- Set `LUMOAUTH_SECRET` to a new random value, for example from `openssl rand -base64 32`. Use the same value on every instance. A new value signs everybody out.
- Enroll the server once, in a set-up step with a person present: run `npm run enroll` there and approve the code. Mount the store directory for the service, and set `LUMOAUTH_HOME` when it is not `~/.lumoauth`. `npm start` does not enroll, because a service without a terminal would wait for a person who is not there. A route answers `503 agent_not_enrolled` until the machine is enrolled.
- Keep the store directory out of the container image and out of version control. Each machine has its own key.
