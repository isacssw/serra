import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Button } from './Button.tsx';

/** How long a dialog takes to fade out (styles.css). */
const EXIT_MS = 200;

/**
 * `value` while it is set, and for a dialog's exit after it clears. A dialog shown while some value is set
 * (`{server && <ForgetDialog … />}`) would vanish with it; render it from this instead, with `open={value !== null}`,
 * and it fades out first.
 */
export const useLingering = <T,>(value: T | null): T | null => {
  const [last, setLast] = useState(value);
  if (value !== null && value !== last) setLast(value);
  useEffect(() => {
    if (value !== null) return undefined;
    const timer = setTimeout(() => setLast(null), EXIT_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return value ?? last;
};

export interface DialogProps {
  open: boolean;
  /** Called on Escape, the close button or a click on the backdrop. */
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  /** Buttons at the bottom right, primary action last. */
  actions?: ReactNode;
}

/** A modal on the native <dialog>, so focus trapping and Escape come from the browser. */
export const Dialog = ({ open, onClose, title, description, children, actions }: DialogProps) => {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // Closing animates (styles.css), so the content stays until the dialog has faded out.
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setClosing(false);
      dialog.showModal();
      // The browser focuses the first control (the close button); a dialog can name a safer one with data-autofocus.
      dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    }
    if (!open && dialog.open) {
      dialog.close();
      setClosing(true);
      const timer = setTimeout(() => setClosing(false), EXIT_MS);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === ref.current) onClose(); }}
      className="m-auto w-[min(32rem,calc(100vw-2rem))] rounded-2xl border-0 bg-overlay p-0 text-ink shadow-overlay backdrop:bg-scrim"
    >
      {(open || closing) && (
        <div className="flex flex-col gap-4 p-5">
          <div className="flex items-start justify-between gap-4">
            <div className="flex flex-col gap-1">
              <h2 id={titleId} className="text-[15px] font-semibold">{title}</h2>
              {description && <div className="text-sm text-muted">{description}</div>}
            </div>
            <Button variant="ghost" size="sm" aria-label="Close" onClick={onClose} icon={<X size={16} />} />
          </div>
          {children}
          {actions && <div className="flex justify-end gap-2">{actions}</div>}
        </div>
      )}
    </dialog>
  );
};
