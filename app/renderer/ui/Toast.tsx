import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { Button } from './Button.tsx';
import { cx } from './cx.ts';

type ToastTone = 'info' | 'success' | 'error';

export interface ToastOptions {
  message: string;
  tone?: ToastTone;
  /** One action, such as Undo. Clicking it also dismisses the toast. */
  action?: { label: string; onClick: () => void };
  /** Milliseconds before it goes away on its own; 0 keeps it until dismissed. Errors stay by default. */
  duration?: number;
}

interface ToastEntry extends ToastOptions { id: number; leaving?: boolean }

/** How long a toast takes to leave (styles.css, `data-toast-slot`): it stays in the list until then. */
const LEAVE_MS = 200;

const ToastContext = createContext<((toast: ToastOptions) => void) | null>(null);
const StackContext = createContext<HTMLElement | null>(null);

/**
 * The toast corner, for a card that lives there longer than a toast (the star request): portal into it so the two
 * stack instead of overlapping. Null until the stack is mounted.
 */
export const useToastStack = (): HTMLElement | null => useContext(StackContext);

/** Shows a toast: `const toast = useToast(); toast({ message: 'Promoted', action: { label: 'Undo', onClick } })`. */
export const useToast = (): ((toast: ToastOptions) => void) => {
  const show = useContext(ToastContext);
  if (!show) throw new Error('useToast needs a ToastProvider above it.');
  return show;
};

const icons: Record<ToastTone, ReactNode> = {
  info: <Info size={16} className="text-muted" />,
  success: <CircleCheck size={16} className="text-up" />,
  error: <CircleAlert size={16} className="text-down" />,
};

const ToastItem = ({ toast, onDismiss }: { toast: ToastEntry; onDismiss: (id: number) => void }) => {
  const tone = toast.tone ?? 'info';
  const duration = toast.duration ?? (tone === 'error' ? 0 : 6000);
  // A toast under the pointer or holding focus waits (WCAG 2.2.1), then goes on with the time it had left.
  const [held, setHeld] = useState({ pointer: false, focus: false });
  const waiting = held.pointer || held.focus;
  const left = useRef(duration);
  useEffect(() => {
    if (duration <= 0 || waiting) return;
    const started = Date.now();
    const timer = setTimeout(() => onDismiss(toast.id), left.current);
    return () => { clearTimeout(timer); left.current = Math.max(0, left.current - (Date.now() - started)); };
  }, [toast.id, duration, onDismiss, waiting]);
  return (
    <div
      data-toast-slot
      data-leaving={toast.leaving || undefined}
      inert={toast.leaving}
      onPointerEnter={() => setHeld((now) => ({ ...now, pointer: true }))}
      onPointerLeave={() => setHeld((now) => ({ ...now, pointer: false }))}
      onFocus={() => setHeld((now) => ({ ...now, focus: true }))}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setHeld((now) => ({ ...now, focus: false })); }}
    >
    <div className="pt-2">
    <div data-toast role={tone === 'error' ? 'alert' : 'status'} className={cx('flex items-center gap-3 rounded-xl bg-overlay px-3.5 py-2.5 text-[13px] shadow-overlay')}>
      {icons[tone]}
      <span className="flex-1">{toast.message}</span>
      {toast.action && (
        <Button size="sm" onClick={() => { toast.action?.onClick(); onDismiss(toast.id); }}>{toast.action.label}</Button>
      )}
      <Button variant="ghost" size="sm" aria-label="Dismiss" onClick={() => onDismiss(toast.id)} icon={<X size={14} />} />
    </div>
    </div>
    </div>
  );
};

export const ToastProvider = ({ children }: { children: ReactNode }) => {
  const [toasts, setToasts] = useState<ToastEntry[]>([]);
  const nextId = useRef(1);
  const [stack, setStack] = useState<HTMLElement | null>(null);
  // A dismissed toast first leaves (slides aside, the stack closes over it), then goes from the list.
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => { for (const timer of timers.current) clearTimeout(timer); }, []);
  const dismiss = useCallback((id: number) => {
    setToasts((list) => list.map((toast) => (toast.id === id ? { ...toast, leaving: true } : toast)));
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setToasts((list) => list.filter((toast) => toast.id !== id));
    }, LEAVE_MS);
    timers.current.add(timer);
  }, []);
  const show = useCallback((toast: ToastOptions) => {
    const id = nextId.current++;
    // Keep the newest few; one already leaving finishes its exit.
    setToasts((list) => {
      const staying = list.filter((entry) => !entry.leaving);
      const dropped = new Set(staying.slice(0, -3).map((entry) => entry.id));
      return [...list.filter((entry) => !dropped.has(entry.id)), { ...toast, id }];
    });
  }, []);
  return (
    <ToastContext.Provider value={show}>
      <StackContext.Provider value={stack}>{children}</StackContext.Provider>
      <div ref={setStack} aria-live="polite" className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[min(24rem,calc(100vw-2rem))] flex-col [&>*]:pointer-events-auto">
        {toasts.map((toast) => <ToastItem key={toast.id} toast={toast} onDismiss={dismiss} />)}
      </div>
    </ToastContext.Provider>
  );
};
