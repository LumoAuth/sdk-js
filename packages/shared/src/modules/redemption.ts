// What `approvals.redeem`, `approvals.require` and `jit.redeem` share: the
// error of a refused redemption, and the facts of a call that a request
// carries. sdk-contract/vectors/approval-require.json and jit-redeem.json
// hold the rules.

import { LumoAuthApiError, LumoAuthNetworkError, LumoAuthRateLimitError, LumoAuthValidationError, errorBodyCode } from '../errors';
import { callDigest } from '../utils/tool-calls';
import { NOT_JSON } from '../utils/http';

/**
 * One exact call: the name of the tool or action and its arguments. The SDK
 * sends only the digest of the two (`callDigest(name, arguments)`), never
 * the arguments themselves.
 */
export interface CallToApprove {
    /** The name of the tool or action, 1 to 128 characters, as the code that runs it receives it. */
    name: string;
    /** The arguments of the call: an object. Leave it out for a call without arguments. */
    arguments?: Record<string, unknown> | null;
}

/** The longest name that LumoAuth stores for an approval (`authorization_details.type`, `meta.tool`). */
export const CALL_NAME_MAX_LENGTH = 128;

const DIGEST = /^[0-9a-f]{64}$/;

export function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True for 64 lower-case hexadecimal characters. */
export function isCallDigest(value: unknown): value is string {
    return typeof value === 'string' && DIGEST.test(value);
}

/**
 * The digest of `call`, after the checks that both approval calls and
 * `jit.redeem` make before any request.
 *
 * @throws LumoAuthValidationError for a value that is not `{ name, arguments }`,
 *   a name outside 1 to 128 characters, and arguments without a canonical form.
 */
export function digestOfCall(call: unknown): string {
    if (!isObject(call)) {
        throw new LumoAuthValidationError('call must be an object with the name and the arguments of the call.', [{ field: 'call' }]);
    }
    const { name } = call;
    // Counted in characters, as the server counts them.
    if (typeof name !== 'string' || name === '' || [...name].length > CALL_NAME_MAX_LENGTH) {
        throw new LumoAuthValidationError(`call.name must be a string of 1 to ${CALL_NAME_MAX_LENGTH} characters.`, [
            { field: 'call.name' },
        ]);
    }
    const args = call.arguments;
    if (args !== undefined && args !== null && !isObject(args)) {
        throw new LumoAuthValidationError('call.arguments must be an object. Leave it out for a call without arguments.', [
            { field: 'call.arguments' },
        ]);
    }
    return callDigest(name, args as Record<string, unknown> | null | undefined);
}

/**
 * The error of a redeem call. The class stays the usual one of the answer
 * (errors.json). Its `code` becomes the reason of the body (`grant_used`,
 * `call_mismatch`, `limit_exceeded`), and its message becomes the server's
 * `error_description` when the body has one. An answer that is not JSON is a
 * validation error: it is never read as a redemption.
 */
export function redemptionError(error: unknown): unknown {
    const notJson =
        error instanceof LumoAuthValidationError && error.issues.some((issue) => (issue as { code?: unknown } | null)?.code === NOT_JSON);
    if (notJson || (error instanceof LumoAuthNetworkError && error.cause instanceof SyntaxError)) {
        return new LumoAuthValidationError('The answer to the redeem call is not JSON. Do not run the action.', [
            { field: 'redeemed' },
        ]);
    }
    if (!(error instanceof LumoAuthApiError)) return error;
    const body = isObject(error.body) ? error.body : {};
    const reason = typeof body.error === 'string' && body.error !== '' ? body.error : errorBodyCode(body);
    const own = (name: string, value: unknown): void => {
        Object.defineProperty(error, name, { value, enumerable: true, configurable: true, writable: false });
    };
    if (reason) own('code', reason);
    if (typeof body.error_description === 'string' && body.error_description !== '') {
        Object.defineProperty(error, 'message', {
            value: body.error_description,
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    if (error instanceof LumoAuthRateLimitError && error.retryAfter === undefined && typeof body.retry_after === 'number') {
        own('retryAfter', body.retry_after);
    }
    return error;
}
