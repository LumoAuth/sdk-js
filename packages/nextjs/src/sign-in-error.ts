import type { LumoAuthNextConfig } from './config';

/** Query parameter that carries the reason of a failed sign-in. */
export const SIGN_IN_ERROR_PARAM = 'sign_in_error';

/** Errors of the authorization response (RFC 6749 §4.1.2.1, OpenID Connect Core §3.1.2.6) that are passed on. */
const AUTHORIZATION_ERRORS = [
    'access_denied',
    'login_required',
    'consent_required',
    'interaction_required',
    'account_selection_required',
    'unmet_authentication_requirements',
    'temporarily_unavailable',
] as const;

/**
 * Why a sign-in failed. The callback route sends one of these, and never
 * text from the URL:
 *
 * - `access_denied`: the person declined, or may not use the application.
 * - `login_required`, `consent_required`, `interaction_required`,
 *   `account_selection_required`: the answers to `prompt=none`.
 * - `unmet_authentication_requirements`: the `acr_values` were not reached.
 * - `temporarily_unavailable`: LumoAuth asks to try again later.
 * - `sign_in_expired`: the callback came without a sign-in that this browser
 *   started in the last 10 minutes.
 * - `invalid_state`: the callback belongs to another sign-in.
 * - `invalid_response`: the signed response (JARM) did not verify.
 * - `exchange_failed`: the code could not be exchanged for tokens.
 * - `sign_in_failed`: anything else.
 */
export type SignInErrorCode =
    | (typeof AUTHORIZATION_ERRORS)[number]
    | 'sign_in_expired'
    | 'invalid_state'
    | 'invalid_response'
    | 'exchange_failed'
    | 'sign_in_failed';

/** The fixed code for the `error` of an authorization response. */
export function authorizationErrorCode(error: unknown): SignInErrorCode {
    return AUTHORIZATION_ERRORS.find((known) => known === error) ?? 'sign_in_failed';
}

/** Where a failed sign-in ends: `signInErrorUrl`, else `afterSignOutUrl`, with the code. */
export function signInErrorLocation(origin: string, cfg: LumoAuthNextConfig, code: SignInErrorCode): string {
    const url = new URL(origin + (cfg.signInErrorUrl ?? cfg.afterSignOutUrl ?? '/'));
    url.searchParams.set(SIGN_IN_ERROR_PARAM, code);
    return url.toString();
}
