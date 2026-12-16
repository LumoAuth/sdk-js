# create-lumo-agent

[![npm](https://img.shields.io/npm/v/create-lumo-agent.svg)](https://www.npmjs.com/package/create-lumo-agent)

`create-lumo-agent` creates a small Next.js app that shows LumoAuth securing an AI agent. The app
has three parts:

- sign-in for people, with `@lumoauth/nextjs`. The tokens stay on the server;
- an API route that acts as the agent and checks a capability before it works;
- a demo of human approval, in which a person approves on their phone before the agent does
  something that cannot be undone.

It is part of the [LumoAuth JavaScript SDK](../../README.md).

## Contents

- [Is this the right package?](#is-this-the-right-package)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [What you get](#what-you-get)
- [Configuration](#configuration)
- [CLI reference](#cli-reference)
- [Templates](#templates)
- [Troubleshooting](#troubleshooting)
- [Versioning](#versioning)
- [Related packages](#related-packages)
- [Licence](#licence)

## Is this the right package?

| You want to… | Use |
|---|---|
| Start a new agent project from a working example | **This package** |
| Add agent identity, approvals or JIT permissions to existing Node code | [`@lumoauth/agent`](../agent/README.md) |
| Add sign-in to an existing React or Next.js app | [`@lumoauth/react`](../react/README.md) or [`@lumoauth/nextjs`](../nextjs/README.md) |

## Requirements

- Node 20.9 or newer, with `npm`
- A LumoAuth organization. Sign up at [lumoauth.dev](https://lumoauth.dev).
- From the LumoAuth portal:
  - your organization slug, such as `acme-corp`;
  - the client ID of the **Starter App**, from **Applications**. It already allows the redirect URI
    `http://localhost:3000/auth/callback`. Add `http://localhost:3000/` to it as a post-logout
    redirect URI;
  - an AI agent with the capability `reports:send`, and an access token for it. For the approval
    demo, turn on **May act on behalf of users**;
  - for the approval demo, a user who has the permission `wires.approve` and the LumoAuth mobile
    app enrolled. The administrators of your organization have this permission.

The README in the new project shows each step.

## Quick start

```bash
npx create-lumo-agent my-agent
cd my-agent
# set LUMOAUTH_AGENT_TOKEN in .env.local
npm run dev
```

The CLI asks for your LumoAuth domain, organization slug and OAuth client ID. It writes them into
the project and runs `npm install`. It also creates `.env.local`, with a new random secret for the
session cookie.

Open <http://localhost:3000> and sign in. Then ask the agent to do something, and approve the
request on your phone.

## What you get

A Next.js 16 App Router project in TypeScript. It depends on the published `@lumoauth/nextjs` and
`@lumoauth/client` packages.

| File | What it does |
|---|---|
| `lib/auth.ts` | Sets up sign-in and sign-out on the server. The tokens stay in an encrypted, httpOnly cookie, and no route gives them to the browser. |
| `lib/session.ts` | `requirePerson()`, the first line of each API route. It answers `403` to a request that does not come from a page of the app, and `401` when nobody is signed in. |
| `lib/lumo.ts` | A server-side `LumoAuth` client that authenticates **as the agent** with `LUMOAUTH_AGENT_TOKEN`, and the permission check for a person |
| `app/api/agent/route.ts` | An agent endpoint. It checks `agent.isAllowed('reports:send')` before it works, and answers `403` when the agent lacks the capability. |
| `app/api/approval/route.ts` | The approval demo. It checks that the signed-in person has the permission `wires.approve`, sends an approval request to that person's phone, waits for the answer, and only then reports a "wire transfer" as done. |
| `app/api/auth/[...lumoauth]/route.ts`, `app/auth/callback/route.ts` | The sign-in, sign-out and callback routes |
| `proxy.ts` | Replaces an access token that is about to expire |
| `app/page.tsx`, `app/agent-demo.tsx` | The page with the sign-in links and the two demo buttons |
| `.env.example` | The variables below, filled in from your answers |

The project uses plain Next.js. You can read every file and change anything.

## Configuration

The app reads `.env.local`, which the CLI creates. It holds these variables:

| Variable | Public? | Description |
|---|---|---|
| `NEXT_PUBLIC_LUMOAUTH_DOMAIN` | yes | Root URL of LumoAuth, not an `/orgs/…` path. For example `https://app.lumoauth.dev`, or `https://eu.app.lumoauth.dev` for the EU region. |
| `NEXT_PUBLIC_LUMOAUTH_ORG_ID` | yes | Organization slug, such as `acme-corp` |
| `NEXT_PUBLIC_LUMOAUTH_CLIENT_ID` | yes | OAuth client ID that the browser uses for sign-in |
| `NEXT_PUBLIC_REDIRECT_URI` | yes | Where LumoAuth sends the person back: `http://localhost:3000/auth/callback`. The application must allow it. Only pages of its origin may call the API routes. |
| `LUMOAUTH_SECRET` | **no**, server only | Encrypts the session cookie. At least 32 random characters. The CLI creates one. |
| `LUMOAUTH_AGENT_TOKEN` | **no**, server only | An access token for your agent. The server uses it for permission checks and approvals. |

Never give a server-only variable a `NEXT_PUBLIC_` prefix. Next.js puts every `NEXT_PUBLIC_` value into
the browser bundle.

## CLI reference

```
npx create-lumo-agent [project-name] [options]

Options
  -t, --template <name>   Template to use (default: nextjs-agent)
      --no-install        Do not run npm install after creating the project
```

The CLI asks for anything that you did not pass on the command line:

| Question | Default | Rule |
|---|---|---|
| Project name | `my-agent` | Lowercase letters, digits and dashes. The folder must be empty or must not exist. |
| Template | the only template | Asked only when there is more than one |
| LumoAuth domain | `https://app.lumoauth.dev` | Must be a URL |
| Organization ID | `your-org` | |
| OAuth client ID | empty | You can fill it in later in `.env.local`. |

Press Ctrl+C at any question to stop without creating files.

## Templates

| Template | Stack | Status |
|---|---|---|
| `nextjs-agent` (default) | Next.js 16, React 19, TypeScript | Available |

Templates are in this package's `templates/` folder. The CLI replaces `{{projectName}}`,
`{{domain}}`, `{{orgId}}` and `{{clientId}}` in every file. A file named `gitignore` becomes
`.gitignore`.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `error: my-agent/ already exists and is not empty` | The target folder has files in it. | Choose another name, or empty the folder. |
| The app throws `NEXT_PUBLIC_LUMOAUTH_DOMAIN must be set`, or names `LUMOAUTH_SECRET` | `.env.local` is missing, or a value in it is empty. | Copy `.env.example` to `.env.local` and fill it in. |
| Sign-in fails with a redirect URI error | The application does not list the value of `NEXT_PUBLIC_REDIRECT_URI`. | Use the **Starter App**, or add the URI to your application in the portal. |
| After sign-out, the browser stays on a LumoAuth page | The application has no post-logout redirect URI. | Add `http://localhost:3000/` on the application's **Configuration** tab, under **Logout**. |
| An API route answers `403 forbidden_origin` | You opened the app at another address than the one in `NEXT_PUBLIC_REDIRECT_URI`, for example `127.0.0.1` and not `localhost`. | Open the address from the variable, or change the variable. |
| `/api/agent` answers `403 denied` | The agent does not have the capability `reports:send`. | Add it to the agent, or change the capability in the route. |
| `/api/approval` answers `403 not_an_approver` | The signed-in person does not have the permission `wires.approve`. Administrators have it. | Add the permission to a role that the person has. |
| `/api/approval` answers `502` with `delegation_not_permitted` | The agent may not act on behalf of users. | Turn on **May act on behalf of users** for the agent. |
| `/api/approval` answers `502` with `test_token_not_accepted` | The agent token is a test token from the portal. Approvals do not accept test tokens. | Get a token with `lumo agents token`, or with the client ID and secret of the agent. |
| `/api/approval` answers `409 approval_not_delivered` | The signed-in person has not enrolled the mobile app. LumoAuth emails that person a notice, and there is no approval to wait for. | Enroll the LumoAuth mobile app for that person. |
| `npm install failed; you can run it manually` | The install step failed. | Run `npm install` in the project folder. |

## Versioning

This package has its own version line. Its
[npm page](https://www.npmjs.com/package/create-lumo-agent) shows the latest version, and
`npx create-lumo-agent@latest` runs it. The generated project
depends on `@lumoauth/client` and `@lumoauth/nextjs`, and `npm install` gives it the latest
compatible release of both.

## Related packages

| Package | Relationship |
|---|---|
| [`@lumoauth/nextjs`](../nextjs/README.md) | Provides sign-in and the server-side session in the generated app |
| [`@lumoauth/client`](../client/README.md) | Provides the agent's server-side client in the generated app |
| [`@lumoauth/agent`](../agent/README.md) | The full agent SDK: client-credentials sign-in, JIT, delegation and AAuth |
| [Workspace README](../../README.md) | How the packages fit together |

More: [Secure AI agents](https://docs.lumoauth.dev/quickstarts/ai-agent-security/),
[AAuth quickstart](https://docs.lumoauth.dev/agents/aauth-quickstart/) and the
[SDK overview](https://docs.lumoauth.dev/developer/sdks/).

## Licence

See [LICENSE](./LICENSE).
