import { LumoAuthConfigError } from '../errors';

/**
 * Refuse a credential that cannot travel in a header: every character must
 * be a visible ASCII character. A line break is usually the end of a file
 * that was read without trimming. The message names the option and never
 * holds the value; without this check the HTTP client's own error quotes it.
 *
 * An empty or missing value is not judged here: each caller says what "not
 * set" means for it.
 *
 * @throws {LumoAuthConfigError}
 */
export function assertCredential(value: unknown, name: string): void {
    if (value === undefined || value === null || value === '') return;
    if (typeof value !== 'string' || !/^[\x21-\x7e]+$/.test(value)) {
        throw new LumoAuthConfigError(
            `${name} holds a character that a credential cannot have (white space, a line break, a control character or a character ` +
                'outside ASCII). Remove it, for example a line break at the end of a file.',
        );
    }
}

/**
 * Refuse a credential option that was given and is empty: `null`, an empty
 * string or white space. `undefined` means that the option was left out. An
 * empty value is a mistake (an unset variable, for example), and another
 * credential never takes its place.
 *
 * @throws {LumoAuthConfigError}
 */
export function assertCredentialGiven(value: unknown, name: string): void {
    if (value === undefined) return;
    if (value === null || (typeof value === 'string' && value.trim() === '')) {
        throw new LumoAuthConfigError(`${name} is required: the value that was passed is empty. Pass a value, or leave the option out.`);
    }
}
