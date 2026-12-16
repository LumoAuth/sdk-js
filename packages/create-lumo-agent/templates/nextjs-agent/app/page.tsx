import type { CSSProperties } from 'react';
import { currentUser } from '@lumoauth/nextjs/server';
import { AgentDemo } from './agent-demo';

// The sign-up page of the organization, hosted by LumoAuth.
const signUpUrl = `${process.env.NEXT_PUBLIC_LUMOAUTH_DOMAIN}/orgs/${process.env.NEXT_PUBLIC_LUMOAUTH_ORG_ID}/register`;

const link: CSSProperties = {
  padding: '0.6rem 1.1rem',
  borderRadius: 10,
  border: '1px solid #4338ca',
  color: '#a5b4fc',
  textDecoration: 'none',
};

/**
 * A server component: it reads the session on the server, so the browser gets
 * the name of the person and no token. The links are plain <a> elements,
 * because the sign-in and the sign-out leave the app.
 */
export default async function Home() {
  const user = await currentUser();

  return (
    <main style={{ maxWidth: 720, margin: '0 auto', padding: '4rem 1.5rem' }}>
      <h1 style={{ fontSize: '2rem', fontWeight: 700, marginBottom: '0.5rem' }}>{{projectName}}</h1>
      <p style={{ color: '#9ca3af', marginBottom: '2rem' }}>
        A LumoAuth-secured AI agent demo. Sign in, then ask the agent to do something.
      </p>

      {!user ? (
        <p style={{ display: 'flex', gap: '0.75rem' }}>
          <a href="/api/auth/login" style={{ ...link, background: '#6366f1', color: '#fff', fontWeight: 600 }}>
            Sign in
          </a>
          <a href={signUpUrl} style={link}>
            Sign up
          </a>
        </p>
      ) : (
        <>
          <div
            style={{
              padding: '1rem 1.25rem',
              borderRadius: 12,
              background: 'rgba(99, 102, 241, 0.1)',
              border: '1px solid rgba(99, 102, 241, 0.3)',
              marginBottom: '1.5rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <span>
              Signed in as <strong>{user.email ?? user.sub}</strong>
            </span>
            <a href="/api/auth/logout" style={link}>
              Sign out
            </a>
          </div>
          <AgentDemo />
        </>
      )}
    </main>
  );
}
