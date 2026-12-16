'use client';

import { useState, type CSSProperties } from 'react';

const button: CSSProperties = {
  padding: '0.75rem 1.25rem',
  borderRadius: 10,
  border: 0,
  cursor: 'pointer',
  fontWeight: 600,
};

/**
 * The two buttons. The browser sends the httpOnly session cookie by itself.
 * This code holds no token and names no approver: the server knows who asks.
 */
export function AgentDemo() {
  const [result, setResult] = useState('');
  const [loading, setLoading] = useState(false);

  async function call(path: string, body: unknown, waiting = '') {
    setLoading(true);
    setResult(waiting);
    try {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      setResult(JSON.stringify(await res.json(), null, 2));
    } catch (e) {
      setResult(String(e));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '2rem' }}>
        <button
          onClick={() => call('/api/agent', { task: 'send-monthly-report' })}
          disabled={loading}
          style={{ ...button, background: '#6366f1', color: '#fff' }}
        >
          Run agent task (no approval needed)
        </button>
        <button
          onClick={() =>
            call(
              '/api/approval',
              { amount: 4500, vendor: 'INV-7741' },
              'Sending push to your phone — approve in the LumoAuth app…',
            )
          }
          disabled={loading}
          style={{ ...button, background: '#a78bfa', color: '#0a0b1e' }}
        >
          Run risky task (push to phone)
        </button>
      </div>

      {result && (
        <pre
          style={{
            padding: '1rem',
            borderRadius: 10,
            background: '#1f2037',
            color: '#a5b4fc',
            fontSize: '0.8125rem',
            overflowX: 'auto',
          }}
        >
          {result}
        </pre>
      )}
    </div>
  );
}
