import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { LumoAuthApprovalNotDeliveredError } from '@lumoauth/agent';
import { agent, lumoError, personMay } from '@/lib/lumo';
import { requirePerson } from '@/lib/session';

/** The permission that lets a person approve a wire. Administrators have it; add it to a role for other people. */
const APPROVE_PERMISSION = 'wires.approve';

/** The wire that the person asked for, or null when the values make no sense. */
function readWire(body: unknown): { amount: number; vendor: string } | null {
  const { amount, vendor } = (body ?? {}) as Record<string, unknown>;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) return null;
  // The vendor is part of the sentence on the phone, so it is a short ID and
  // cannot add a sentence of its own.
  if (typeof vendor !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/.test(vendor)) return null;
  return { amount, vendor };
}

/**
 * The agent wants to do something that cannot be undone (a wire transfer), so
 * the signed-in person must approve it on their phone first.
 *
 * `agent.approvals.requestAndWait()` sends the description to the phone, waits
 * for the answer or the timeout, and returns the outcome. `approved` is true
 * only for an approval. When the person has no phone enrolled, the call
 * throws LumoAuthApprovalNotDeliveredError (never "approved").
 *
 * In code that needs no answer for the page, `agent.approvals.require()` is
 * shorter: it returns only for an approval and throws for everything else.
 * It also redeems one use of the approval before it returns, so the action
 * that follows runs once.
 */
export async function POST(request: Request) {
  const person = await requirePerson(request);
  if (person instanceof Response) return person;

  const wire = readWire(await request.json().catch(() => null));
  if (!wire) {
    return NextResponse.json(
      { error: 'invalid_request', reason: 'amount must be a positive number and vendor a short ID' },
      { status: 400 },
    );
  }
  const description = `Wire $${wire.amount.toLocaleString('en-US')} to vendor ${wire.vendor}`;

  let approval;
  try {
    // A signed-in person is not yet a person who may approve a wire.
    if (!(await personMay(person, APPROVE_PERMISSION))) {
      return NextResponse.json({ error: 'not_an_approver', permission: APPROVE_PERMISSION }, { status: 403 });
    }

    approval = await agent.approvals.requestAndWait({
      // A new ID for each request: one approval counts for one wire.
      taskId: `wire-${randomUUID()}`,
      reason: description,
      impact: 'high',
      // The approver is the person in the session. Never take the approver
      // from the request: a caller could then name anyone.
      onBehalfOf: person.id,
      meta: { action: 'wire-transfer', ...wire },
    });
  } catch (err) {
    if (err instanceof LumoAuthApprovalNotDeliveredError) {
      // email_fallback_sent: the person was emailed and should enrol a device.
      // no_enrolled_device: no device, and the email could not be sent.
      return NextResponse.json({ error: 'approval_not_delivered', reason: err.reason }, { status: 409 });
    }
    return lumoError(err);
  }

  // Only `approved: true` lets the wire through: a denial, a timeout and an
  // answer that is still pending all stop here.
  if (approval.approved !== true) {
    return NextResponse.json(
      { error: 'denied', status: approval.status, reason: approval.reason },
      { status: 403 },
    );
  }

  // Do the approved action here, on the server, with the values of `wire`.
  // `approval.token` proves this one approval to your own services. It stays
  // on the server: do not add it to the answer, and do not send the whole
  // `approval` object. The answer names its members one by one.
  // When the action must run once only, call
  // `await agent.approvals.redeem(approval.token)` right before it.
  return NextResponse.json({
    ok: true,
    description,
    approvedBy: approval.approvedBy,
    respondedAt: approval.respondedAt,
  });
}
