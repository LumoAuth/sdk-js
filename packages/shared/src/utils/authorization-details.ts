import { LumoAuthConfigError } from '../errors';

/**
 * One RFC 9396 authorization details object: what a person authorizes,
 * beyond a scope value. `type` names the kind of object (one of the
 * application's authorization details types); the other members are defined
 * by that type. The common members of RFC 9396 §2.2 are typed here; any other
 * member is kept as it is.
 */
export interface AuthorizationDetail {
    /** The authorization details type, for example `payment_initiation`. */
    type: string;
    locations?: string[];
    actions?: string[];
    datatypes?: string[];
    identifier?: string;
    privileges?: string[];
    [member: string]: unknown;
}

/**
 * Check a list of authorization details: a list of objects, each with a
 * non-empty string `type`. The types themselves are checked by LumoAuth.
 * `undefined` and an empty list give `undefined` (nothing to send).
 *
 * @throws {LumoAuthConfigError} for anything else.
 */
export function checkAuthorizationDetails(details: unknown, caller: string): AuthorizationDetail[] | undefined {
    if (details === undefined || details === null) return undefined;
    if (!Array.isArray(details)) {
        throw new LumoAuthConfigError(`${caller}: authorizationDetails must be a list of objects, each with a type, for example [{ type: 'payment_initiation', … }].`);
    }
    details.forEach((detail, i) => {
        if (typeof detail !== 'object' || detail === null || Array.isArray(detail)) {
            throw new LumoAuthConfigError(`${caller}: authorizationDetails[${i}] must be an object with a type.`);
        }
        const type = (detail as { type?: unknown }).type;
        if (typeof type !== 'string' || type.trim() === '') {
            throw new LumoAuthConfigError(`${caller}: authorizationDetails[${i}] needs a non-empty string type.`);
        }
    });
    return details.length > 0 ? (details as AuthorizationDetail[]) : undefined;
}

/**
 * `authorization_details` as a query or form parameter (a JSON string), or
 * `undefined` when there is nothing to send.
 */
export function authorizationDetailsParameter(details: unknown, caller: string): string | undefined {
    const checked = checkAuthorizationDetails(details, caller);
    return checked ? JSON.stringify(checked) : undefined;
}

/**
 * `authorization_details` of a token request (RFC 9396 §6): a subset of the
 * granted details. `undefined` sends nothing (the whole grant); an empty list
 * is sent as `[]` (none of them).
 */
export function authorizationDetailsTokenParameter(details: unknown, caller: string): string | undefined {
    if (details === undefined || details === null) return undefined;
    const checked = checkAuthorizationDetails(details, caller);
    return JSON.stringify(checked ?? []);
}

/**
 * `authorization_details` for a request object (a JSON array claim), from a
 * list or from its JSON string (the form that `buildAuthorizationUrl()`
 * hands to a `requestObject` function).
 */
export function authorizationDetailsClaim(value: unknown, caller: string): AuthorizationDetail[] | undefined {
    if (typeof value === 'string') {
        let parsed: unknown;
        try {
            parsed = JSON.parse(value);
        } catch {
            throw new LumoAuthConfigError(`${caller}: authorization_details is not a JSON list.`);
        }
        return checkAuthorizationDetails(parsed, caller);
    }
    return checkAuthorizationDetails(value, caller);
}
