# {{projectName}}

A LumoAuth-secured AI agent demo, built with Next.js, `@lumoauth/nextjs` and `@lumoauth/client`.

- People sign in with LumoAuth. The server runs the sign-in and keeps the tokens in an encrypted, httpOnly cookie. No token reaches the browser.
- `/api/agent` checks that the agent has the capability `reports:send` before it works.
- `/api/approval` asks the signed-in person to approve a wire transfer on their phone before the agent makes it.

## Set it up

You need Node 20.9 or newer. In the portal of your organization:

1. **The application.** Open **Applications** and copy the client ID of the **Starter App**. It already allows the redirect URI `http://localhost:3000/auth/callback`. On its **Configuration** tab, expand **Logout**, enter `http://localhost:3000/` under **Post-logout redirect URIs**, and click **Save configuration**. The browser then comes back to this app after a sign-out. To use an application of your own, create a **Single-page or mobile app** with that redirect URI.
2. **The agent.** Open **AI Agents**, **Agents**, and click **Register agent**. Choose **Client ID and secret** in the second step. In the third step, enter `reports:send` under **Custom capabilities** and turn on **May act on behalf of users**. Copy the agent ID, which starts with `agt_`.

The next step needs the [LumoAuth CLI](https://docs.lumoauth.dev/cli), with an API key from **Developer tools**, **API keys**. The key needs the scope `admin:agents:write`.

3. **The agent's token.** Put your own values in the first three lines. Copy the access token into `LUMOAUTH_AGENT_TOKEN` in `.env.local`. It is valid for one hour.

   ```bash
   export LUMO_ORG=acme-corp
   export LUMO_API_KEY=lmk_your_key
   export AGENT_ID=agt_your_agent
   lumo agents token $AGENT_ID
   ```

4. **The approver.** Only a person with the permission `wires.approve` may approve a wire. The administrators of your organization have it, so you can try the demo with your own account. To let other people approve, open **Roles & permissions** in the portal and add **Approve wires** to a role that they have.

Check the values in `.env.local`, and start the app:

```bash
npm install
npm run dev
```

Open <http://localhost:3000> and sign in.

- **Run agent task** shows `"ok": true`. For an agent without the capability, the answer is `"error": "denied"`.
- **Run risky task** sends "Wire $4,500 to vendor INV-7741" to your phone. You need the LumoAuth app on the phone, set up under **Sign-in & security** in your account. Without it, the answer is `"error": "approval_not_delivered"`, and LumoAuth sends you an email.

## Who may do what

Each API route first calls `requirePerson()` from `lib/session.ts`. Keep that line in every route that you add.

| Request | Answer |
|---|---|
| Not from a page of this app (the `Origin` header is not the origin of `NEXT_PUBLIC_REDIRECT_URI`) | `403 forbidden_origin` |
| Nobody is signed in, or LumoAuth no longer accepts the session | `401 sign_in_required` |
| `/api/agent`, and the agent lacks `reports:send` | `403 denied` |
| `/api/approval`, and the person lacks `wires.approve` | `403 not_an_approver` |
| `/api/approval`, and the person has no phone enrolled | `409 approval_not_delivered` |
| LumoAuth refuses the agent's call | `502 lumoauth_call_refused` with the reason. `delegation_not_permitted` means that **May act on behalf of users** is off. |

The approver is always the person in the session. The route ignores an approver that the request names, and it keeps the approval token on the server.

## Files

| File | What it does |
|---|---|
| `lib/auth.ts` | Sets up sign-in and sign-out on the server |
| `lib/session.ts` | `requirePerson()`: the signed-in person, or the refusal |
| `lib/lumo.ts` | The LumoAuth client of the agent, and the permission check for a person |
| `app/api/agent/route.ts` | The agent's task |
| `app/api/approval/route.ts` | The approval on the phone |
| `app/api/auth/[...lumoauth]/route.ts` | `/api/auth/login` and `/api/auth/logout` |
| `app/auth/callback/route.ts` | Where LumoAuth sends the person back after the sign-in |
| `proxy.ts` | Replaces an access token that is about to expire |
| `app/page.tsx`, `app/agent-demo.tsx` | The page, and its two buttons |
| `next.config.js` | Security headers. No other site may show the app in a frame. |

## In production

- Set `NEXT_PUBLIC_REDIRECT_URI` to `https://your-app.example.com/auth/callback`, with your own address, and build again. Register it as a redirect URI, and `https://your-app.example.com/` as a post-logout redirect URI. The session cookie is then limited to HTTPS.
- Set `LUMOAUTH_SECRET` to a new random value, for example from `openssl rand -base64 32`. Use the same value on every instance. A new value signs everybody out.
- `lumo agents token` is for a test. A running service gets its own token with the client ID and secret of the agent: see [`@lumoauth/agent`](https://www.npmjs.com/package/@lumoauth/agent).
