import {
    boundedFetch,
    LumoAuthApiError,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthAddress,
    errorFromBodyCode,
    retryAfterSeconds,
    fetchWithDpop,
    traceFetch,
    type DpopProofProvider,
    type TraceparentProvider,
    readEnv,
} from '@lumoauth/shared';

/**
 * Workload attestation: `POST {issuer}/agents/{agentId}/attest`.
 *
 * The agent's runtime presents a cloud-issued OIDC token (GitHub Actions,
 * GCP, AWS, Kubernetes, Azure, SPIFFE, …) and gets a short-lived LumoAuth
 * access token for the agent, with no client secret in the environment.
 * With a `dpop` signer the request carries an RFC 9449 proof and the token
 * comes back sender-constrained (`tokenType: "DPoP"`).
 *
 * The route is `agents.attest` of the shared registry. `LumoAuthAddress`
 * decides its form: a custom domain serves it without the `/orgs/{orgId}`
 * segment.
 *
 * A spent agent budget is a 429 with the body code `budget_exceeded`:
 * `LumoAuthBudgetExceededError` (a `LumoAuthRateLimitError`).
 */

export interface AttestWorkloadOptions {
    /** LumoAuth instance URL. Defaults to `LUMOAUTH_URL` or `https://app.lumoauth.dev`. */
    baseUrl?: string;
    /**
     * The organization's custom domain, for example `auth.acme.com`. Defaults
     * to `LUMOAUTH_CUSTOM_DOMAIN`. When set, `baseUrl` is not used and
     * `orgId` is not needed.
     */
    customDomain?: string;
    /** Organization slug. Defaults to `LUMOAUTH_ORG_ID`. Not needed with `customDomain`. */
    orgId?: string;
    /** The agent id (`agt_…`). */
    agentId?: string;
    /**
     * The workload's OIDC token, or a function that returns a new one. The
     * server uses the token up when it checks it. With a function, a retry
     * after a DPoP `use_dpop_nonce` answer asks it for a fresh token (for
     * example GitHub Actions issues one per request); a string is sent
     * again as it is.
     */
    attestationToken: string | (() => string | Promise<string>);
    /**
     * Ask for fewer scope values than the agent's capabilities: a
     * space-separated string or a list. Each value must be covered by a
     * capability of the agent, or the server refuses with 400
     * `invalid_scope`. Without it, the token carries every capability.
     */
    scope?: string | string[];
    /** DPoP proof signer; the returned token is bound to its key. */
    dpop?: DpopProofProvider;
    /** Custom fetch implementation. */
    fetch?: typeof globalThis.fetch;
    /** Returns the W3C `traceparent` of the caller's current work, for the header of the request. */
    traceparentProvider?: TraceparentProvider;
}

export interface AttestWorkloadResult {
    accessToken: string;
    /** `DPoP` when bound to the signer's key, otherwise `Bearer`. */
    tokenType: string;
    expiresIn: number | null;
    /** Space-separated agent capabilities. */
    scope: string | null;
    /** The verified workload identity (`provider`, `subject`, `issuer`, …). */
    identity: Record<string, unknown>;
}

export async function attestWorkload(options: AttestWorkloadOptions): Promise<AttestWorkloadResult> {
    const address = new LumoAuthAddress({
        baseUrl: options.baseUrl ?? readEnv('LUMOAUTH_URL') ?? 'https://app.lumoauth.dev',
        orgId: options.orgId ?? readEnv('LUMOAUTH_ORG_ID', 'LUMO_ORG_ID') ?? '',
        customDomain: options.customDomain ?? readEnv('LUMOAUTH_CUSTOM_DOMAIN'),
    });
    const agentId = options.agentId || readEnv('LUMOAUTH_AGENT_ID');
    if (!address.hasOrganization) {
        throw new LumoAuthConfigError('attestWorkload requires orgId (or LUMOAUTH_ORG_ID).');
    }
    if (!agentId || !options.attestationToken) {
        throw new LumoAuthConfigError('attestWorkload requires agentId (or LUMOAUTH_AGENT_ID) and attestationToken.');
    }
    const url = address.url('agents.attest', { agentId });
    const fetchFn = boundedFetch(traceFetch(options.fetch, { traceparentProvider: options.traceparentProvider, origin: address.baseUrl }));
    const scope = Array.isArray(options.scope) ? options.scope.filter(Boolean).join(' ') : options.scope?.trim();
    // Built for every attempt, so a token function is asked again for the
    // retry after `use_dpop_nonce`.
    const init = async (): Promise<RequestInit> => {
        const token = typeof options.attestationToken === 'function' ? await options.attestationToken() : options.attestationToken;
        if (!token) throw new LumoAuthConfigError('attestWorkload: the attestationToken function returned no token.');
        const payload: Record<string, string> = { attestation_token: token };
        if (scope) payload.scope = scope;
        return {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(payload),
        };
    };

    let res: Response;
    try {
        res = options.dpop ? await fetchWithDpop(fetchFn, url, init, options.dpop) : await fetchFn(url, await init());
    } catch (error) {
        throw new LumoAuthNetworkError(
            `Agent attestation failed: ${error instanceof Error ? error.message : String(error)}`,
            error,
        );
    }

    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof body.access_token !== 'string') {
        const message =
            typeof body.error_description === 'string'
                ? body.error_description
                : `Agent attestation failed (HTTP ${res.status})`;
        throw (
            errorFromBodyCode(res.status, body, message, retryAfterSeconds(res.headers)) ??
            new LumoAuthApiError(
                message,
                typeof body.error === 'string' ? body.error : 'ATTESTATION_ERROR',
                res.status,
                body,
            )
        );
    }
    return {
        accessToken: body.access_token,
        tokenType: typeof body.token_type === 'string' ? body.token_type : 'Bearer',
        expiresIn: typeof body.expires_in === 'number' ? body.expires_in : null,
        scope: typeof body.scope === 'string' ? body.scope : null,
        identity: typeof body.identity === 'object' && body.identity !== null ? (body.identity as Record<string, unknown>) : {},
    };
}
