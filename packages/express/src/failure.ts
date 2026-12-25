/**
 * What the caller of an Express application gets when LumoAuth gave no
 * decision (sdk-contract/vectors/upstream-failure.json).
 *
 * An SDK error carries `statusCode`, and Express copies an error's
 * `statusCode` into its answer. Without this file, a refused API key at
 * LumoAuth (401) would reach the caller as the caller's own 401, and an
 * outage as a 500 with LumoAuth's words. The functions here answer by the
 * table instead: 503 for an outage, 502 for a fault of the application,
 * and never LumoAuth's message.
 */
import {
    logLumoAuthFailure,
    lumoAuthFailureAnswer,
    type LumoAuthCredentialOwner,
    type LumoAuthFailureAnswer,
    type LumoAuthFailureLogger,
} from '@lumoauth/shared';

type AnswerResponse = {
    headersSent?: boolean;
    status(code: number): AnswerResponse;
    json(payload: unknown): unknown;
    setHeader(name: string, value: string): unknown;
};

/** Send the answer for one failure: the status, the headers and one error code. */
export function sendLumoAuthFailure(res: AnswerResponse, answer: LumoAuthFailureAnswer): void {
    for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
    res.status(answer.status).json(answer.body);
}

/**
 * Failures of a request that were recorded before a guard ran (an outage
 * while the session's tokens were renewed). The guard reads the record and
 * answers 503, not 401. Keyed by the request object, so nothing is added to
 * `req`.
 */
const RECORDED = new WeakMap<object, LumoAuthFailureAnswer>();

export function recordLumoAuthFailure(req: object, answer: LumoAuthFailureAnswer): void {
    RECORDED.set(req, answer);
}

export function recordedLumoAuthFailure(req: object): LumoAuthFailureAnswer | undefined {
    return RECORDED.get(req);
}

export interface LumoAuthErrorHandlerOptions {
    /**
     * Whose credential the failed requests to LumoAuth carried.
     * `'application'` (default): an API key, a client secret or an agent
     * credential; a 401 or 403 from LumoAuth is answered with 502.
     * `'caller'`: the caller's own access token; a 401 stays 401 and a 403
     * stays 403. Choose `'caller'` only when every LumoAuth client of the
     * routes behind this handler sends the caller's token.
     */
    credential?: LumoAuthCredentialOwner;
    /** Where the reason is written, one line per failure. Default: `console.warn`. */
    logger?: LumoAuthFailureLogger;
}

/**
 * An Express error handler that answers every LumoAuth error by one table.
 * Install it after the routes, before your own error handler:
 *
 * ```ts
 * app.use(lumoAuthErrorHandler());
 * ```
 *
 * | LumoAuth | The caller gets |
 * |---|---|
 * | no connection, timeout, 5xx, 429 | 503 `temporarily_unavailable` (`Retry-After` is copied) |
 * | 401 or 403 for the application's key, another 4xx, an answer that cannot be read | 502 `server_error` |
 * | 404 (an unknown subject), a refused approval | 403 `forbidden` |
 *
 * The answer never holds LumoAuth's message, body or status. The reason is
 * written to the log once, without a credential. Every other error, and a
 * `LumoAuthConfigError`, goes on to the next error handler.
 */
export function lumoAuthErrorHandler(options: LumoAuthErrorHandlerOptions = {}) {
    const credential = options.credential;
    if (credential !== undefined && credential !== 'application' && credential !== 'caller') {
        throw new TypeError("lumoAuthErrorHandler: credential must be 'application' or 'caller'.");
    }
    // Four parameters: Express knows an error handler by this number.
    return function lumoAuthErrors(
        err: unknown,
        req: any, // eslint-disable-line @typescript-eslint/no-explicit-any
        res: any, // eslint-disable-line @typescript-eslint/no-explicit-any
        next: (err?: unknown) => void,
    ): void {
        const answer = lumoAuthFailureAnswer(err, { credential });
        // An answer that has begun cannot be changed: Express ends it.
        if (answer === null || res.headersSent) {
            next(err);
            return;
        }
        logLumoAuthFailure(answer, `${req?.method ?? 'request'} ${pathOf(req)}`, options.logger);
        // A refused bearer token gets the usual challenge.
        if (answer.status === 401 && typeof req?.headers?.authorization === 'string') {
            res.setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
        }
        sendLumoAuthFailure(res, answer);
    };
}

/** The path of the request without its query: a query can hold a code or a token. */
export function pathOf(req: { originalUrl?: unknown; url?: unknown } | undefined): string {
    const url = typeof req?.originalUrl === 'string' ? req.originalUrl : typeof req?.url === 'string' ? req.url : '';
    return url.split('?')[0].replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 200);
}
