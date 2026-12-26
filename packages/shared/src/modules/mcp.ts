import { serverFetch } from '../utils/redirect';
import { boundedFetch } from '../utils/bounded-fetch';
import { INSPECT, debugText } from '../utils/debug';
import {
    LumoAuthApiError,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthValidationError,
    errorFromBodyCode,
    retryAfterSeconds,
} from '../errors';
import { LumoAuthAddress } from '../routes';
import { fetchWithDpop, type DpopProofProvider } from '../utils/dpop';
import { HttpClient } from '../utils/http';

/**
 * MCP module. It covers two jobs for secured MCP servers.
 *
 * 1. Token exchange (`getToken`). The caller trades its access token for one
 *    that names exactly one MCP server (RFC 8693 Token Exchange). The
 *    registered Resource URI of the MCP server, for example
 *    `https://mcp.example.com/mcp`, goes in the RFC 8707 `resource`
 *    parameter and sets the token's `aud`. (It is also sent as `audience`,
 *    which the server ignores.) The new token works only at that MCP server.
 *    LumoAuth's own API rejects it. If the MCP server requires DPoP, pass a
 *    `dpop` signer in the config: the exchange then carries an RFC 9449
 *    proof, the new token is bound to that key (`token_type: "DPoP"`), and
 *    the MCP request must carry `Authorization: DPoP <token>` plus a proof
 *    with `ath` (see `buildDpopHeaders`). Mirrors the Python SDK's
 *    `get_mcp_token`.
 * 2. Per-tool checks (`authorizeTool`). An MCP server asks whether a caller
 *    that it has already verified may run one tool. The MCP server sends its
 *    own client-credentials token with the `mcp:authorize` scope. It never
 *    forwards the caller's token (MCP specification, revision 2026-07-28).
 */

export interface McpModuleConfig {
    /** Base URL of the LumoAuth instance. Not used with `customDomain`. */
    baseUrl?: string;
    /** Organization slug — the token endpoint is org-scoped. Not needed with `customDomain`. */
    orgId?: string;
    /**
     * The organization's custom domain, for example `auth.acme.com`. When
     * set, it wins over `baseUrl`, no path carries the `/orgs/{orgId}`
     * segment, and `orgId` is not needed.
     */
    customDomain?: string;
    /** Provider returning the caller's current access token. */
    token: () => string | Promise<string>;
    /** Custom fetch implementation. */
    fetch?: typeof globalThis.fetch;
    /**
     * HTTP client for JSON API calls (`authorizeTool`). When it is missing,
     * the module builds one from `baseUrl`, `token` and `fetch`.
     */
    http?: HttpClient;
    /**
     * DPoP proof signer (RFC 9449). When set, `getToken` sends a `DPoP`
     * proof with the exchange, retries once on `use_dpop_nonce`, and the
     * returned token is sender-constrained (`tokenType: "DPoP"`). Use the
     * same signer the caller's own token was obtained with: the server binds
     * the new token to the proof's key.
     */
    dpop?: DpopProofProvider;
}

export interface McpTokenResponse {
    accessToken: string;
    expiresIn: number | null;
    /**
     * `DPoP` when the token is sender-constrained, otherwise `Bearer`. Use
     * the same word as the `Authorization` scheme at the MCP server.
     */
    tokenType: string | null;
    scope: string | null;
}

/** Kind of principal named in a per-tool MCP check. */
export type McpSubjectType = 'user' | 'agent';

/** The caller that the MCP server has already verified. */
export interface McpSubject {
    /** `user` or `agent`. */
    type: McpSubjectType;
    /**
     * For a user, the user UUID (the MCP token's `sub`). For an agent, the
     * agent id (`agt_…`) or the MCP token's `sub` as is (`agent_agt_…`).
     */
    id: string;
}

/** The resource that a per-tool decision covers. */
export interface McpToolResource {
    /** Always `mcp_tool`. */
    type: string;
    /** `<serverId>/<tool>`. */
    id: string;
}

/** Options for {@link McpModule.authorizeTool}. */
export interface McpAuthorizeToolOptions {
    /**
     * The registered MCP server id (e.g. `mcp_0123456789abcdef01234567`).
     * This is not the Resource URI.
     */
    serverId: string;
    /** The caller that the MCP server has verified. */
    subject: McpSubject;
    /** The tool name, as the MCP server lists it. */
    tool: string;
    /** Optional W3C `traceparent` header to correlate the decision in LumoAuth's audit log. */
    traceparent?: string;
    /** Optional abort signal. */
    signal?: AbortSignal;
}

/**
 * Result of {@link McpModule.authorizeTool}. A deny is a result with
 * `allowed: false`, not an error.
 */
export interface McpToolDecision {
    allowed: boolean;
    subject: McpSubject;
    resource: McpToolResource;
}

/**
 * Result of `agents.authorizeMcpTool`. A deny is a result with
 * `allowed: false`, not an error.
 */
export interface AgentMcpToolDecision {
    allowed: boolean;
    /** The agent id (`agt_…`). Empty when the server did not return it. */
    agentId: string;
    resource: McpToolResource;
}

export class McpModule {
    private readonly address: LumoAuthAddress;
    private readonly token: () => string | Promise<string>;
    private readonly fetchFn: typeof globalThis.fetch;
    private readonly http: HttpClient;
    private readonly dpop: DpopProofProvider | undefined;

    constructor(config: McpModuleConfig) {
        this.address = new LumoAuthAddress(config).required();
        this.token = config.token;
        this.fetchFn = boundedFetch(serverFetch(config.fetch));
        this.dpop = config.dpop;
        this.http =
            config.http ??
            new HttpClient({
                baseUrl: config.baseUrl,
                customDomain: config.customDomain,
                orgId: config.orgId,
                token: config.token,
                fetch: config.fetch,
                dpop: config.dpop,
            });
    }

    /** What `JSON.stringify()` and `console.log()` show: public values, and never a secret, a key or a token. */
    toJSON(): Record<string, unknown> {
        return {
            baseUrl: this.address.baseUrl,
            orgId: this.address.orgId,
            dpop: this.dpop !== undefined,
        };
    }

    /** @internal */
    [INSPECT](): string {
        return debugText('McpModule', this.toJSON());
    }

    /**
     * Ask whether a verified caller may run one tool on an MCP server.
     *
     * Call it from the MCP server, with the MCP server's own
     * client-credentials token as this client's credential. That token needs
     * the `mcp:authorize` scope, and its client must be a tool authorizer of
     * the MCP server. Never pass the caller's token here.
     *
     * A deny comes back as `{ allowed: false }` and does not throw. Errors
     * (bad request, wrong token, missing scope, unknown server, rate limit)
     * throw the usual `LumoAuth*Error` classes.
     *
     * @throws LumoAuthValidationError before any request when the subject,
     *         server id or tool is not valid.
     */
    async authorizeTool(options: McpAuthorizeToolOptions): Promise<McpToolDecision> {
        const { serverId, subject, tool, traceparent, signal } = options ?? ({} as McpAuthorizeToolOptions);
        if (!subject || (subject.type !== 'user' && subject.type !== 'agent')) {
            throw new LumoAuthValidationError(
                'MCP subject type must be "user" or "agent".',
                [{ field: 'subject.type', value: subject?.type }],
            );
        }
        if (typeof subject.id !== 'string' || subject.id.trim() === '') {
            throw new LumoAuthValidationError('MCP subject id must not be empty.', [
                { field: 'subject.id', value: subject.id },
            ]);
        }
        assertMcpName('serverId', serverId);
        assertMcpTool(tool);
        if (!this.address.hasOrganization) {
            throw new LumoAuthConfigError(
                'mcp requires `orgId` — pass it to the constructor config.',
            );
        }

        const path = this.address.path('mcp.authorizeTool', { serverId });
        // A value that is not a valid traceparent is not sent.
        const http = traceparent === undefined ? this.http : this.http.traced(traceparent);
        const body = await mcpDecision(() =>
            http.post<Record<string, unknown>>(
                path,
                { subject: { type: subject.type, id: subject.id }, tool },
                signal,
            ),
        );
        const sub = isObject(body.subject) ? body.subject : {};
        return {
            allowed: body.allowed === true,
            subject: {
                type: sub.type === 'user' || sub.type === 'agent' ? sub.type : subject.type,
                id: typeof sub.id === 'string' ? sub.id : subject.id,
            },
            resource: mcpResource(body.resource, serverId, tool),
        };
    }

    /**
     * Exchange the caller's token for one that names exactly one MCP server.
     *
     * The new token works only at that MCP server. LumoAuth's own API
     * rejects it. If the MCP server requires DPoP, configure a `dpop` signer:
     * the exchange then carries a DPoP proof and the token comes back
     * sender-constrained. Call `getTokenDetailed` to read `tokenType`
     * (`DPoP` or `Bearer`), and present the token with that scheme.
     *
     * @param serverId The registered Resource URI of the MCP server, which is
     *                 its RFC 8707 resource identifier
     *                 (e.g. `"https://mcp.example.com/mcp"`). It is sent in
     *                 `resource`. Plain http is accepted for localhost and
     *                 private hosts.
     * @returns The access token, with `aud` set to `serverId`.
     * @throws LumoAuthValidationError when `serverId` is not an absolute
     *         http(s) URL.
     */
    async getToken(serverId: string): Promise<string> {
        const { accessToken } = await this.getTokenDetailed(serverId);
        return accessToken;
    }

    /** Like {@link getToken} but returns the full token response. */
    async getTokenDetailed(serverId: string): Promise<McpTokenResponse> {
        if (!this.address.hasOrganization) {
            throw new LumoAuthConfigError(
                'mcp requires `orgId` — pass it to the constructor config.',
            );
        }
        assertMcpServerId(serverId);
        const subjectToken = await this.token();

        const url = this.address.url('oauth.token');
        const init: RequestInit = {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
                subject_token: subjectToken,
                subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
                resource: serverId,
                audience: serverId,
            }),
        };
        let res: Response;
        try {
            res = this.dpop
                ? await fetchWithDpop(this.fetchFn, url, init, this.dpop)
                : await this.fetchFn(url, init);
        } catch (error) {
            throw new LumoAuthNetworkError(
                `MCP token exchange failed: ${error instanceof Error ? error.message : String(error)}`,
                error,
            );
        }

        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok || typeof body.access_token !== 'string') {
            const message =
                typeof body.error_description === 'string'
                    ? body.error_description
                    : `MCP token exchange failed for ${serverId} (HTTP ${res.status})`;
            // A refused credential (`invalid_client`) is the authentication
            // error, a spent agent budget the budget error.
            throw (
                (res.ok ? undefined : errorFromBodyCode(res.status, body, message, retryAfterSeconds(res.headers))) ??
                new LumoAuthApiError(
                    message,
                    typeof body.error === 'string' ? body.error : 'MCP_TOKEN_EXCHANGE_ERROR',
                    res.status,
                    body,
                )
            );
        }

        return {
            accessToken: body.access_token,
            expiresIn: typeof body.expires_in === 'number' ? body.expires_in : null,
            tokenType: typeof body.token_type === 'string' ? body.token_type : null,
            scope: typeof body.scope === 'string' ? body.scope : null,
        };
    }
}

/**
 * The token endpoint binds `aud` only from `resource`, which must be an
 * absolute http(s) URI without a fragment. Check it here, so the caller
 * gets a clear message instead of a 400 `invalid_target`.
 */
function assertMcpServerId(serverId: string): void {
    let url: URL | null = null;
    try {
        url = new URL(serverId);
    } catch {
        url = null;
    }
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.hash !== '' || serverId.includes('#')) {
        throw new LumoAuthValidationError(
            `Invalid MCP server id "${serverId}": the MCP server id must be the server's https URL ` +
                '(its RFC 8707 resource identifier), e.g. https://mcp.example.com/mcp',
            [{ field: 'serverId', value: serverId }],
        );
    }
}

// ── Per-tool check helpers (shared with AgentsModule) ─────────────────

/**
 * The server's limit for a server id and for a tool name in the per-tool
 * check, counted in bytes of the UTF-8 text
 * (sdk-contract/vectors/tool-names.json).
 */
const MCP_NAME_MAX_BYTES = 80;
const MCP_FORBIDDEN_CHARS = /[\/:#*]/;

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @internal Check a server id or tool name before the request. */
export function assertMcpName(field: 'serverId' | 'tool', value: unknown): void {
    const label = field === 'serverId' ? 'MCP server id' : 'MCP tool name';
    if (typeof value !== 'string' || value === '') {
        throw new LumoAuthValidationError(`${label} must not be empty.`, [{ field, value }]);
    }
    if (MCP_FORBIDDEN_CHARS.test(value)) {
        throw new LumoAuthValidationError(
            `${label} "${value}" must not contain "/", ":", "#" or "*".`,
            [{ field, value }],
        );
    }
    // The server refuses every control character (Unicode category Cc).
    if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) {
        throw new LumoAuthValidationError(`${label} must not contain a control character, such as a tab or a line break.`, [
            { field, value },
        ]);
    }
    // The server counts bytes: a name of 41 two-byte characters is too long.
    if (new TextEncoder().encode(value).length > MCP_NAME_MAX_BYTES) {
        throw new LumoAuthValidationError(
            `${label} must be at most ${MCP_NAME_MAX_BYTES} bytes of UTF-8 text.`,
            [{ field, value }],
        );
    }
}

/** @internal Check a tool name before the request. */
export function assertMcpTool(tool: unknown): void {
    assertMcpName('tool', tool);
}

/**
 * @internal Run a per-tool check request. A 403 whose JSON body has
 * `allowed: false` is a deny decision, so its body is returned. Every other
 * error is thrown as is.
 */
export async function mcpDecision(
    send: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
    try {
        const body = await send();
        return isObject(body) ? body : {};
    } catch (error) {
        if (
            error instanceof LumoAuthApiError &&
            error.statusCode === 403 &&
            isObject(error.body) &&
            error.body.allowed === false
        ) {
            return error.body;
        }
        throw error;
    }
}

/** @internal Read `resource` from a decision body. */
export function mcpResource(raw: unknown, serverId: string, tool: string): McpToolResource {
    const r = isObject(raw) ? raw : {};
    return {
        type: typeof r.type === 'string' ? r.type : 'mcp_tool',
        id: typeof r.id === 'string' ? r.id : `${serverId}/${tool}`,
    };
}
