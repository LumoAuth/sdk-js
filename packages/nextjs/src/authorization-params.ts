import type { LumoAuthNextConfig } from './config';

/** Authorization request parameters that an app may set on a sign-in. */
export interface SignInParams {
    /** Slug of the organization (a business customer) to sign in for. */
    organization?: string;
    /** The address to fill in on the sign-in page. */
    login_hint?: string;
    /** The authentication level to ask for, for example `urn:lumoauth:acr:mfa`. */
    acr_values?: string;
    /** `login`, `consent`, `select_account`, `create` or `none`; sent as it is. */
    prompt?: string;
    /** The most seconds since the person last signed in. */
    max_age?: number | string;
    /** Languages for the sign-in page, in order of preference. */
    ui_locales?: string;
}

const PARAMS = ['organization', 'login_hint', 'acr_values', 'prompt', 'max_age', 'ui_locales'];

/** The parameters that a login link may carry, when `allowedLoginParams` names them. */
export type LoginLinkParam = 'organization' | 'login_hint' | 'acr_values' | 'prompt';
const LINK_PARAMS: readonly string[] = ['organization', 'login_hint', 'acr_values', 'prompt'];

/** Check the `authorizationParams` of the app. Anything that is not on the list is an error. */
export function checkSignInParams(params: SignInParams | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries((params ?? {}) as Record<string, unknown>)) {
        if (value === undefined) continue;
        if (!PARAMS.includes(name)) {
            throw new Error(`@lumoauth/nextjs: authorizationParams may not set "${name}". It takes ${PARAMS.join(', ')}.`);
        }
        if (name === 'max_age' && typeof value === 'number' && Number.isInteger(value) && value >= 0) {
            out[name] = String(value);
        } else if (typeof value === 'string') {
            if (value !== '') out[name] = value;
        } else {
            throw new Error(`@lumoauth/nextjs: authorizationParams.${name} must be a string.`);
        }
    }
    return out;
}

export function checkAllowedLoginParams(names: readonly string[] | undefined): LoginLinkParam[] {
    const wrong = (names ?? []).find((name) => !LINK_PARAMS.includes(name));
    if (wrong !== undefined) {
        throw new Error(`@lumoauth/nextjs: allowedLoginParams may not name "${wrong}". It takes ${LINK_PARAMS.join(', ')}.`);
    }
    return [...(names ?? [])] as LoginLinkParam[];
}

/**
 * The extra parameters of one sign-in: those of the login link that the app
 * allows, under those that the app sets itself, which always win.
 *
 * `acr_values` counts only from a page of this app. LumoAuth takes the
 * requested level instead of the application's default one, so a link on
 * another site or in an email could otherwise ask for a weaker sign-in.
 */
export async function signInParams(cfg: LumoAuthNextConfig, request: Request): Promise<Record<string, string>> {
    const own =
        typeof cfg.authorizationParams === 'function'
            ? checkSignInParams(await cfg.authorizationParams(request))
            : checkSignInParams(cfg.authorizationParams);
    const query = new URL(request.url).searchParams;
    const fromLink: Record<string, string> = {};
    for (const name of cfg.allowedLoginParams ?? []) {
        if (name === 'acr_values' && request.headers.get('sec-fetch-site') !== 'same-origin') continue;
        const value = query.get(name);
        if (value) fromLink[name] = value;
    }
    return { ...fromLink, ...own };
}
