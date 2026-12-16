import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { CONTROL_SELECTOR, childrenHoldControl, clickActivates, keyActivates } from '../utils/activation';

/**
 * The wrapper around the children of an unstyled button. One click or key
 * press runs `onActivate` once, whatever the child is:
 *
 * - a `<button>`, a link or a button component: the wrapper has no role and
 *   no tab stop of its own, and listens to the click that the control sends
 *   (browsers send one for Enter and Space too). A link does not follow its
 *   `href`. A disabled control does nothing.
 * - text or other plain content: the wrapper is the button.
 *
 * @internal
 */
export function Activator({ children, onActivate }: { children: ReactNode; onActivate: () => void }) {
    const ref = useRef<HTMLSpanElement>(null);
    // A component is taken for a control until it is rendered.
    const [holdsControl, setHoldsControl] = useState(() => childrenHoldControl(children) !== false);

    // After every render, because the children can change.
    useEffect(() => {
        if (ref.current) setHoldsControl(ref.current.querySelector(CONTROL_SELECTOR) !== null);
    });

    const ownRole = holdsControl
        ? {}
        : {
              role: 'button',
              tabIndex: 0,
              onKeyDown: (e: KeyboardEvent<HTMLSpanElement>) => {
                  if (e.target === e.currentTarget && e.key === ' ') e.preventDefault(); // Space scrolls the page.
                  if (keyActivates(e) && clickActivates(e.target as Element, e.currentTarget)) onActivate();
              },
          };

    return (
        <span
            ref={ref}
            // The child must not act as well: no following of a link, no
            // submitting of a form. In the capture phase, because the link of
            // a router leaves an event alone that is already prevented.
            onClickCapture={(e: MouseEvent<HTMLSpanElement>) => {
                const control = (e.target as Element).closest('a[href], button');
                if (!control || !e.currentTarget.contains(control)) return;
                if (control.tagName !== 'BUTTON' || (control as HTMLButtonElement).form) e.preventDefault();
            }}
            onClick={(e: MouseEvent<HTMLSpanElement>) => {
                if (clickActivates(e.target as Element, e.currentTarget)) onActivate();
            }}
            {...ownRole}
        >
            {children}
        </span>
    );
}
