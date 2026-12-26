import { HttpClient, LumoAuthConfigError, LumoAuthValidationError } from '@lumoauth/shared';

/**
 * The token vault of an agent (`GET /agents/me/connections`,
 * `POST /agents/me/connections/{connectionId}/token`): third-party access
 * tokens (Google, GitHub, Slack, …) that LumoAuth keeps for the agent and
 * for the users who linked their accounts. Every call uses the agent's own
 * access token (renewed as usual, DPoP-bound when the agent has a signer).
 * The vault refuses a token narrowed with `scope` and a portal test token.
 */

/** An outbound connection that the agent may use. No secret is in it. */
export interface VaultConnection {
    connectionId: string;
    name: string;
    /** The provider key, for example `google`. */
    provider: string;
    /** The provider's display name. */
    providerLabel: string;
    grantMode: string;
    scopes: string[];
    /** `true` when each user links their own account; `false` for one machine credential. */
    userDelegated: boolean;
    /** The machine grant's status (`not_established` when none exists); `null` for a user-delegated connection. */
    machineGrantStatus: string | null;
    /** How many users have an active grant; `null` for a machine connection. */
    linkedUsers: number | null;
}

/**
 * A live third-party access token from the vault. Use it for the call to the
 * provider and drop it; never log it. Refresh tokens never leave LumoAuth.
 */
export interface ConnectionToken {
    accessToken: string;
    /** Always `Bearer` today. */
    tokenType: string;
    /** RFC 3339 time when the provider token expires; `null` when it does not expire. */
    expiresAt: string | null;
    scopes: string[];
}

/** Options of {@link TokenVault.getConnectionToken}. */
export interface ConnectionTokenOptions {
    /**
     * For a user-delegated connection: the user's ID or email address. The
     * token is issued only when that user allowed this agent on their grant,
     * and the agent may act on behalf of users. Leave it out for a machine
     * connection.
     */
    userId?: string;
}

const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

function connectionOf(raw: Record<string, unknown>): VaultConnection {
    return {
        connectionId: text(raw.connection_id),
        name: text(raw.name),
        provider: text(raw.provider),
        providerLabel: text(raw.provider_label, text(raw.provider)),
        grantMode: text(raw.grant_mode),
        scopes: strings(raw.scopes),
        userDelegated: raw.user_delegated === true,
        machineGrantStatus: typeof raw.machine_grant_status === 'string' ? raw.machine_grant_status : null,
        linkedUsers: typeof raw.linked_users === 'number' ? raw.linked_users : null,
    };
}

/** The two vault calls, on the agent's HTTP client. */
export class TokenVault {
    constructor(private readonly http: HttpClient) {}

    /**
     * The active connections that allow this agent, with their grant status.
     *
     * @throws {LumoAuthPermissionDeniedError} `agent_token_required` (the
     *   credential is not an agent's), `test_token_not_accepted`, `cross_tenant`.
     */
    async listConnections(): Promise<VaultConnection[]> {
        const answer = await this.http.get<Record<string, unknown>>(this.http.path('agents.listConnections'));
        const list = Array.isArray(answer?.connections) ? answer.connections : Array.isArray(answer?.data) ? answer.data : null;
        if (!list) {
            throw new LumoAuthValidationError('The connection list answer has no connections.', [{ members: Object.keys(answer ?? {}) }]);
        }
        return list.filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null).map(connectionOf);
    }

    /**
     * A live access token of a connection, refreshed by LumoAuth when needed.
     *
     * The server's reason is in `err.body.error`:
     * `LumoAuthNotFoundError` for `connection_not_found` and `grant_not_found`
     * (the user has not linked the connection, or is unknown);
     * `LumoAuthPermissionDeniedError` for `agent_not_allowed`,
     * `delegation_not_permitted`, `delegation_not_allowed`,
     * `connection_disabled`, `insufficient_scope`;
     * `LumoAuthApiError` (409) for `grant_revoked`, `grant_expired`,
     * `refresh_failed`, and (503) `refresh_in_progress`,
     * `provider_unavailable`; `LumoAuthRateLimitError` for `rate_limited`;
     * `LumoAuthBudgetExceededError` for `budget_exceeded`.
     *
     * @throws {LumoAuthConfigError} without a connection ID, or for a `userId` that is not a string.
     * @throws {LumoAuthValidationError} for an empty `userId`.
     */
    async getConnectionToken(connectionId: string, options: ConnectionTokenOptions = {}): Promise<ConnectionToken> {
        if (typeof connectionId !== 'string' || connectionId === '') {
            throw new LumoAuthConfigError('getConnectionToken() needs the connection ID (conn_…).');
        }
        if (options.userId !== undefined && typeof options.userId !== 'string') {
            throw new LumoAuthConfigError('getConnectionToken(): userId must be the user ID or email address, as a string.');
        }
        // Without a user, the grant of the agent itself would answer.
        if (options.userId !== undefined && options.userId.trim() === '') {
            throw new LumoAuthValidationError('getConnectionToken(): userId is empty. Leave it out for the grant of the agent itself.', [{ field: 'userId' }]);
        }
        const body = options.userId !== undefined ? { user_id: options.userId } : undefined;
        const answer = await this.http.post<Record<string, unknown>>(this.http.path('agents.getConnectionToken', { connectionId }), body);
        if (typeof answer?.access_token !== 'string' || answer.access_token === '') {
            // Never echo the answer: it may hold token material.
            throw new LumoAuthValidationError('The connection token answer has no access_token.', []);
        }
        return {
            accessToken: answer.access_token,
            tokenType: text(answer.token_type, 'Bearer'),
            expiresAt: typeof answer.expires_at === 'string' ? answer.expires_at : null,
            scopes: strings(answer.scopes),
        };
    }
}
