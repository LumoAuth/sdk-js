// Text classes that are the same in every Guard.
//
// The Python Guard is the twin of this code. Python's `\s`, `\w` and
// `str.strip()` are Unicode-aware; JavaScript's `\w` is ASCII and its `\s`
// is a slightly different set. The rules use these classes, so that one
// command text gets one answer in both languages.

/** The members of Python's `\s` (for a `str` pattern), for use inside a character class. */
export const SPACE = '\\t\\n\\x0b\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';

/** The members of Python's `\w` (for a `str` pattern), for use inside a character class of a `u` regex. */
export const WORD = '\\p{L}\\p{N}_';

/** Python's `\b` in a `u` regex: a position between a word character and a character that is not one. */
export const BOUNDARY = `(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`;

const STRIP = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, 'gu');

/** Python's `str.strip()`. */
export function strip(text: string): string {
    return text.replace(STRIP, '');
}

/**
 * Escape a literal for use outside a character class, with or without the
 * `u` flag. (`-` is not escaped: `\-` outside a class is an error with `u`.)
 */
export function escapeRegExp(text: string): string {
    return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
}
