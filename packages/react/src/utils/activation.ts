import { Children, Fragment, isValidElement, type ReactNode } from 'react';

/**
 * How the unstyled buttons (`<SignInButton>` and so on) react to their
 * children. The child can be a real control (a `<button>`, a link, a button
 * component of the app's design system) or plain content. A control keeps its
 * own focus, keyboard and disabled behaviour, and the wrapper only listens;
 * plain content has none, so the wrapper is the button.
 */

/** A control in the rendered children. */
export const CONTROL_SELECTOR =
    'button, a[href], input, select, textarea, summary, [role="button"], [role="link"], [tabindex]:not([tabindex="-1"])';

const CONTROL_TAGS = ['button', 'input', 'select', 'textarea', 'summary'];

/**
 * Whether the children contain a control: `true` or `false` when the elements
 * say so, `undefined` when a component has to be rendered first.
 */
export function childrenHoldControl(children: ReactNode): boolean | undefined {
    let unknown = false;
    for (const child of Children.toArray(children)) {
        if (!isValidElement(child)) continue;
        const props = child.props as { children?: ReactNode; href?: unknown; role?: unknown; tabIndex?: unknown };
        if (typeof child.type === 'string') {
            if (CONTROL_TAGS.includes(child.type) || (child.type === 'a' && typeof props.href === 'string')) return true;
            if (props.role === 'button' || props.role === 'link' || (typeof props.tabIndex === 'number' && props.tabIndex >= 0)) return true;
        } else if (child.type !== Fragment) {
            unknown = true;
        }
        const inner = childrenHoldControl(props.children);
        if (inner) return true;
        if (inner === undefined) unknown = true;
    }
    return unknown ? undefined : false;
}

/** The parts of an element that {@link clickActivates} looks at. */
interface TargetElement {
    closest(selector: string): TargetElement | null;
}
interface WrapperElement {
    querySelector(selector: string): unknown;
    contains(node: never): boolean;
}

/**
 * Whether a click inside the wrapper counts. With a control inside, only a
 * click on that control does, and not while it is disabled. Without one, any
 * click does, unless the content says `aria-disabled`.
 */
export function clickActivates(target: TargetElement | null, wrapper: WrapperElement): boolean {
    if (!target) return false;
    const disabled = target.closest(':disabled, [aria-disabled="true"]');
    if (disabled && wrapper.contains(disabled as never)) return false;
    if (!wrapper.querySelector(CONTROL_SELECTOR)) return true;
    const control = target.closest(CONTROL_SELECTOR);
    return control !== null && control !== (wrapper as unknown) && wrapper.contains(control as never);
}

/** Whether a key press on the wrapper itself (plain content) counts: Enter or Space, once per press. */
export function keyActivates(event: { key: string; repeat?: boolean; target: unknown; currentTarget: unknown }): boolean {
    return event.target === event.currentTarget && !event.repeat && (event.key === 'Enter' || event.key === ' ');
}
