// The raised segment of a segmented control as one element that slides to the chosen option on a spring, the way a
// macOS or iOS segmented control moves, instead of the fill jumping between options.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { cx } from './cx.ts';

interface Box { left: number; top: number; width: number; height: number }

/**
 * Measures the option marked `data-on` inside `ref` and returns the thumb to draw behind it. The first placement
 * doesn't animate; every later one slides. `key` is what changes the choice.
 */
export const useThumb = <E extends HTMLElement>(key: unknown, className: string): { ref: RefObject<E | null>; thumb: ReactNode } => {
  const ref = useRef<E>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [placed, setPlaced] = useState(false);
  useLayoutEffect(() => {
    const container = ref.current;
    if (!container) return;
    const measure = (): void => {
      const on = container.querySelector<HTMLElement>('[data-on]');
      setBox(on ? { left: on.offsetLeft, top: on.offsetTop, width: on.offsetWidth, height: on.offsetHeight } : null);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [key]);
  // Placed once without motion; from the next frame on, moves slide.
  useEffect(() => {
    if (!box || placed) return undefined;
    const frame = requestAnimationFrame(() => setPlaced(true));
    return () => cancelAnimationFrame(frame);
  }, [box, placed]);
  const thumb = box && (
    <span
      aria-hidden
      data-thumb
      style={{ left: 0, top: 0, translate: `${box.left}px ${box.top}px`, width: box.width, height: box.height }}
      className={cx(
        'pointer-events-none absolute',
        placed && 'transition-[translate,width] duration-(--motion-slow) ease-spring',
        className,
      )}
    />
  );
  return { ref, thumb };
};
