// What a list or form looks like while it loads: its rows drawn as soft placeholders with a band of light passing
// over them (styles.css `skeleton`), so the screen keeps its shape and nothing jumps when the content lands.
import { cx } from './cx.ts';

/** Placeholder rows in a card. `label` is what a screen reader hears ("Loading jobs"). */
export const SkeletonRows = ({ label, rows = 3, icon = true, className }: { label: string; rows?: number; icon?: boolean; className?: string }) => (
  <div role="status" aria-label={label} className={cx('divide-y divide-line-subtle rounded-xl border border-line bg-panel shadow-card', className)}>
    {Array.from({ length: rows }, (_, index) => (
      <div key={index} aria-hidden className="flex items-center gap-3 px-4 py-3">
        {icon && <span className="skeleton size-7 shrink-0 rounded-lg" style={{ animationDelay: `${index * 90}ms` }} />}
        <span className="flex flex-1 flex-col gap-1.5">
          <span className="skeleton h-3" style={{ width: `${[38, 52, 30, 45][index % 4]}%`, animationDelay: `${index * 90}ms` }} />
          <span className="skeleton h-2.5" style={{ width: `${[62, 48, 70, 55][index % 4]}%`, animationDelay: `${index * 90 + 45}ms` }} />
        </span>
      </div>
    ))}
  </div>
);

/** Placeholder lines of text, for a page body or a diff on its way. */
export const SkeletonText = ({ label, lines = 4 }: { label: string; lines?: number }) => (
  <div role="status" aria-label={label} className="flex flex-col gap-2.5 py-1">
    {Array.from({ length: lines }, (_, index) => (
      <span key={index} aria-hidden className="skeleton h-3" style={{ width: `${index === lines - 1 ? 45 : [92, 84, 96, 78][index % 4]}%` }} />
    ))}
  </div>
);
