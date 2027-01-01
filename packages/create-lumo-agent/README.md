# create-lumo-agent

[![npm](https://img.shields.io/npm/v/create-lumo-agent.svg)](https://www.npmjs.com/package/create-lumo-agent)

`create-lumo-agent` creates a Next.js application whose agent calls tools for a signed-in person.
LumoAuth decides for each tool call, and the page shows the three answers:

- `list_invoices` is **allowed**, because the agent holds the capability for it;
- `delete_customer_records` is **blocked**, because the agent holds no capability for it;
- `refund_invoice` **asks a person**: the owner of the agent approves or denies this one call, and
  the agent continues after the answer.

The check is made by the agent's own code through LumoAuth Guard. The tool calls do not pass
through LumoAuth.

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
| Put the tools of an existing Vercel AI SDK project behind LumoAuth Guard | [`@lumoauth/agent`](../agent/README.md), and `npx lumoauth init` in the project folder |
| Add sign-in to an existing React or Next.js app | [`@lumoauth/react`](../react/README.md) or [`@lumoauth/nextjs`](../nextjs/README.md) |

## Requirements

- Node 22 or newer, with `npm`. The Vercel AI SDK of the new project needs it.
- A LumoAuth organization. Sign up at [lumoauth.dev](https://lumoauth.dev). The Developer plan is
  enough.

You need nothing from the portal before you start: no application, no client ID and no token.

## Quick start

```bash
npx create-lumo-agent my-agent
cd my-agent
npx lumoauth init
npm run dev
```

`npx create-lumo-agent` asks for the project name only. It writes the project and runs `npm install`.

`npx lumoauth init` is the only setup step. It registers the agent and writes the settings:

1. It shows what it will do and asks before it writes. `--yes` skips the question.
2. It opens your browser. You choose the organization, and LumoAuth shows the approval page of the
   agent.
3. The terminal prints a code and a key fingerprint. Approve only when the page shows the same two
   values.
4. The approval page lists the capability that the agent asks for: `invoices:read`. Approve the
   agent. You are now its owner.
5. The command stores the agent's private key in `.lumoauth/`, readable by you only, and adds the
   LumoAuth entries to `.env.local`. Both are in `.gitignore`.

Open <http://localhost:3000>, sign in, and click **Run the three tool calls**. For `refund_invoice`
the page shows the link **Answer in LumoAuth**. Open it, and approve or deny the request.

The application runs without a model key: a scripted model calls the three tools. With
`AI_GATEWAY_API_KEY` in `.env.local`, a real model chooses the tool calls.

## What you get

A Next.js 16 App Router project in TypeScript, with the Vercel AI SDK 7. It depends on the published
`@lumoauth/agent` and `@lumoauth/nextjs` packages, in the version of the `create-lumo-agent` release
that you ran.

| File | What it does |
|---|---|
| `lib/lumoauth.ts` | Creates the agent from the stored key, and the Guard with its three answers |
| `lib/tools/` | The three tools, their sample data, and `guardedTools()`, which puts each tool behind the Guard |
| `app/api/chat/route.ts` | Runs the conversation with the AI SDK, and sends each decision of the Guard to the page |
| `lib/model.ts`, `lib/scripted-model.ts` | Choose the model: a real one with a key, else the scripted one |
| `lib/decisions.ts` | The form of a decision, for the route and the page |
| `app/page.tsx`, `app/chat.tsx` | The page: the sign-in link, and one card for each tool call with the answer and the reason |
| `lib/auth.ts` | Sets up sign-in and sign-out on the server. The tokens stay in an encrypted, httpOnly cookie, and no route gives them to the browser. |
| `lib/session.ts` | `requirePerson()`, the first line of the chat route. It answers `403` to a request that does not come from a page of the app, and `401` when nobody is signed in. |
| `app/api/auth/[...lumoauth]/route.ts`, `app/auth/callback/route.ts` | The sign-in, sign-out and callback routes |
| `proxy.ts` | Replaces an access token of the person that is about to expire |
| `.env.example` | The names of the variables below |

The project uses plain Next.js. You can read every file and change anything. Its own `README.md`
explains how to change what the agent may do, how to use a real model, and how to keep the sign-in
library that you have.

## Configuration

The app reads `.env.local`. `npx lumoauth init` writes these entries, and keeps every value that is
set already:

| Variable | Public? | Description |
|---|---|---|
| `LUMOAUTH_URL` | no | Root URL of LumoAuth, not an `/orgs/…` path. For example `https://app.lumoauth.dev`, or `https://eu.app.lumoauth.dev` for the EU region. |
| `LUMOAUTH_ORG_ID` | no | Organization slug, such as `acme-corp` |
| `LUMOAUTH_HOME` | no | The folder of the agent's private key: `.lumoauth` |
| `NEXT_PUBLIC_LUMOAUTH_URL` | yes | The same root URL, for the sign-in of the person |
| `NEXT_PUBLIC_LUMOAUTH_ORG_ID` | yes | The same organization slug |
| `NEXT_PUBLIC_LUMOAUTH_CLIENT_ID` | yes | The client ID of the **Starter App** of your organization |
| `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI` | yes | Where LumoAuth sends the person back: `http://localhost:3000/auth/callback`. The Starter App allows this address. Only pages of its origin may call the chat route. |
| `LUMOAUTH_SECRET` | **no**, server only | Encrypts the session cookie. The command writes a random value. |

Two optional variables choose the model:

| Variable | Description |
|---|---|
| `AI_GATEWAY_API_KEY` | A key of the Vercel AI Gateway. With it, a real model chooses the tool calls. |
| `AGENT_MODEL` | The model for the gateway. The default is `anthropic/claude-sonnet-5.5`. |

The agent has no token and no secret in a variable. Its identity is the private key in `.lumoauth/`.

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
| Project name | `my-agent` | Lowercase letters, digits and dashes, at most 64. The folder must be empty or must not exist. |
| Template | the only template | Asked only when there is more than one |

Press Ctrl+C at a question to stop without creating files.

## Templates

| Template | Stack | Status |
|---|---|---|
| `nextjs-agent` (default) | Next.js 16, React 19, Vercel AI SDK 7, TypeScript | Available |

The template is a copy of the starter `starters/nextjs-agent` of the LumoAuth examples
repository. The starter is the one source. To change
the template, change the starter, and run `npm run sync-template` in this package with a checkout of
the examples repository next to the checkout of this one, or with its path in `LUMO_EXAMPLES_DIR`.
`templates/nextjs-agent.lock.json` holds a hash of each file, and `npm test` fails when the template
differs from the lock or from the starter.

The CLI replaces `{{projectName}}` and `{{sdkVersion}}` in every file. A file named `gitignore`
becomes `.gitignore`.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `error: my-agent/ already exists and is not empty` | The target folder has files in it. | Choose another name, or empty the folder. |
| `npm install failed; you can run it manually` | The install step failed. | Run `npm install` in the project folder. |
| The page shows "Run `npx lumoauth init`" | The project has no stored agent, or `.env.local` lacks the client ID or the secret. | Run `npx lumoauth init` in the project folder, and start the application again. |
| The chat route answers `503 agent_not_registered` | The server runs without the stored agent, for example on another computer. | Run `npx lumoauth init` on that computer. |
| `npx lumoauth init` prints `nobody approved the agent before the code expired` or `the agent was refused on the approval page` | Nobody approved the code in time, or the approver refused. The command wrote nothing. | Run the command again, and approve the new code. |
| Sign-in fails with a redirect URI error | You changed `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI`, or the port of the application. The Starter App allows `http://localhost:3000/auth/callback`. | Run the application on port 3000, or register your own application with your address. |
| The chat route answers `403 forbidden_origin` | You opened the app at another address than the one in `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI`, for example `127.0.0.1` and not `localhost`. | Open the address from the variable, or change the variable. |
| `refund_invoice` shows "No answer in time" | Nobody answered the request before it expired. | Run the tool calls again, and answer through the link on the card. |
| `list_invoices` asks a person too | The agent does not hold `invoices:read`: the approver took it out. | Add `invoices:read` to the capabilities of the agent in the portal. |

## Versioning

This package has the same version number as the `@lumoauth/*` packages. Its
[npm page](https://www.npmjs.com/package/create-lumo-agent) shows the latest version, and
`npx create-lumo-agent@latest` runs it. The generated project depends on `@lumoauth/agent` and
`@lumoauth/nextjs` in the range of that version, so a new project always gets the SDK of the
release that created it.

## Related packages

| Package | Relationship |
|---|---|
| [`@lumoauth/agent`](../agent/README.md) | Provides the agent and LumoAuth Guard in the generated app, with the adapter for the Vercel AI SDK |
| [`@lumoauth/nextjs`](../nextjs/README.md) | Provides sign-in and the server-side session in the generated app |
| [`lumoauth`](https://www.npmjs.com/package/lumoauth) | The command `npx lumoauth init`, which registers the agent and writes the settings |
| [Workspace README](../../README.md) | How the packages fit together |

More: [LumoAuth Guard with the Vercel AI SDK](https://docs.lumoauth.dev/agents/guard-vercel-ai-sdk/),
[Secure AI agents](https://docs.lumoauth.dev/quickstarts/ai-agent-security/) and the
[SDK overview](https://docs.lumoauth.dev/developer/sdks/).

## Licence

See [LICENSE](./LICENSE).
