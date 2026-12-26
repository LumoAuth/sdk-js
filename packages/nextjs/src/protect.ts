import { LumoAuthConfigError } from '@lumoauth/shared';

/** Characters that this syntax gives no meaning. A pattern with one of them would match no path. */
const UNSUPPORTED = /[(){}[\]?#\\\s]/;

/** One path pattern as a regular expression. @throws {LumoAuthConfigError} for a pattern that cannot match a path. */
function patternSource(pattern: string): string {
    const refuse = (why: string): never => {
        throw new LumoAuthConfigError(
            `lumoAuthMiddleware: the protect pattern ${JSON.stringify(pattern)} ${why}. ` +
                'Write a path such as /dashboard/:path*, /projects/:id/settings or /files/*, or pass a RegExp or a function.',
        );
    };
    if (pattern === '*') return '/.*';
    if (!pattern.startsWith('/')) refuse('does not start with "/", so it matches no path');
    const segments = pattern.replace(/\/+$/, '').split('/').slice(1);
    return segments
        .map((segment) => {
            const parameter = /^:([A-Za-z_]\w*)([*+?]?)$/.exec(segment);
            if (parameter) {
                switch (parameter[2]) {
                    case '*':
                        return '(?:/.*)?';
                    case '+':
                        return '/[^/].*';
                    case '?':
                        return '(?:/[^/]+)?';
                    default:
                        return '/[^/]+';
                }
            }
            if (segment === '') refuse('has an empty path segment');
            if (UNSUPPORTED.test(segment)) refuse('has a character that a pattern cannot have');
            // `:name` may stand next to text, as in /files/report-:id.
            const literal = segment.split(/(:[A-Za-z_]\w*|\*)/).map((part, index) => {
                if (index % 2 === 1) return part === '*' ? '.*' : '[^/]+';
                if (part.includes(':')) refuse('has a ":" without a parameter name');
                return part.replace(/[.+^$|]/g, '\\$&');
            });
            return `/${literal.join('')}`;
        })
        .join('');
}

/**
 * The check behind the `protect` list: whether a path is one of `patterns`.
 *
 * `:name` is one path segment, `:name?` is at most one, `:name+` is one or
 * more, `:name*` is any number of them, and `*` is any text. A slash at the
 * end of the path does not matter. A path matches in the form of the URL
 * and in its decoded form.
 *
 * @throws {LumoAuthConfigError} for a pattern that can match no path: the
 *   application does not start, and no page is open by mistake.
 */
export function pathMatcher(patterns: ReadonlyArray<string | RegExp>): (pathname: string) => boolean {
    if (!Array.isArray(patterns)) {
        throw new LumoAuthConfigError('lumoAuthMiddleware: protect must be a list of patterns, or a function.');
    }
    const expressions = patterns.map((pattern) => {
        // A copy: `lastIndex` of a /g or /y expression is this function's own.
        if (pattern instanceof RegExp) return new RegExp(pattern.source, pattern.flags);
        if (typeof pattern !== 'string' || pattern === '') {
            throw new LumoAuthConfigError('lumoAuthMiddleware: a protect pattern must be a path or a RegExp, not an empty value.');
        }
        return new RegExp(`^${patternSource(pattern)}/?$`);
    });
    return (pathname) => {
        const forms = [pathname];
        try {
            forms.push(decodeURIComponent(pathname));
        } catch {
            // Not valid percent-encoding: only the form of the URL counts.
        }
        return expressions.some((expression) =>
            forms.some((form) => {
                expression.lastIndex = 0;
                return expression.test(form);
            }),
        );
    };
}
