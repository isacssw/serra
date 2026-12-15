// Appearance (APP-28): the app's theme and accent. App prefs, not part of the bot's profile, so they work with no profile.
import { useState, type ComponentType } from 'react';
import { Check, Monitor, Moon, Sun, type LucideProps } from 'lucide-react';
import type { Accent, Theme } from '../../../main/bridge.ts';
import { registerActions } from '../../commands/registry.ts';
import { accentLabels, accents, accentStyle, palettes, switchAccentAction } from '../../accent.logic.ts';
import { switchThemeAction, themeLabels, themes } from '../../theme.logic.ts';
import { accentStore, themeStore, useAccent, useTheme } from '../../theme.ts';
import { cx, Page, useToast } from '../../ui/index.ts';
import { useThumb } from '../../ui/Thumb.tsx';
import { words } from '../../platform.ts';
import { AppMenuRow } from './AppMenu.tsx';

const unregister = registerActions([switchThemeAction(themeStore, words), switchAccentAction(accentStore)]);
import.meta.hot?.dispose(unregister);

const icons: Record<Theme, ComponentType<LucideProps>> = { system: Monitor, light: Sun, dark: Moon };

/** Saves a choice, showing a toast when it can't. */
const useSave = <T,>(what: string, set: (value: T) => Promise<void>) => {
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const pick = async (next: T): Promise<void> => {
    setSaving(true);
    try { await set(next); }
    catch (reason) { toast({ message: `${what} not saved: ${reason instanceof Error ? reason.message : String(reason)}`, tone: 'error' }); }
    finally { setSaving(false); }
  };
  return { saving, pick };
};

/**
 * System / Light / Dark as one segmented control: a groove set into the card, the chosen segment raised out of it and
 * sliding between them. Native radios, so arrow keys move between them.
 */
const ThemeControl = () => {
  const theme = useTheme();
  const { saving, pick } = useSave<Theme>('Theme', (next) => themeStore.set(next));
  const { ref, thumb } = useThumb<HTMLDivElement>(theme, 'rounded-[7px] border border-line-strong bg-thumb shadow-field');
  return (
    <div ref={ref} role="radiogroup" aria-labelledby="theme-label" aria-busy={saving || undefined} className="relative isolate inline-flex shrink-0 gap-0.5 rounded-[9px] border border-line bg-track p-0.5">
      {thumb}
      {themes.map((value) => {
        const Icon = icons[value];
        const checked = theme === value;
        return (
          <label
            key={value}
            data-on={checked || undefined}
            className={cx(
              'relative flex h-7 cursor-pointer items-center gap-1.5 rounded-[7px] border border-transparent px-2.5 text-[13px] font-medium transition-colors duration-(--motion-slow)',
              'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-focus',
              checked ? 'text-ink' : 'text-muted hover:text-ink',
            )}
          >
            <input
              type="radio"
              name="theme"
              value={value}
              checked={checked}
              data-theme-option={value}
              onChange={() => { void pick(value); }}
              className="sr-only"
            />
            <Icon size={14} strokeWidth={1.75} aria-hidden />
            {themeLabels[value]}
          </label>
        );
      })}
    </div>
  );
};

/** A small window drawn in `accent`'s own colours (in the mode the app shows now): sidebar, selection, a meter, a button. */
const Preview = ({ accent }: { accent: Accent }) => (
  <span aria-hidden style={accentStyle(accent)} className="flex h-[72px] overflow-hidden rounded-[9px] border border-line bg-canvas">
    <span className="flex w-[34%] flex-col gap-1 border-r border-line bg-sidebar p-1.5">
      <span className="h-1 w-2/3 rounded-full bg-faint/40" />
      <span className="mt-1 flex h-2.5 items-center gap-1 rounded-[3px] bg-selected px-1">
        <span className="size-1 rounded-full bg-accent" />
        <span className="h-0.5 flex-1 rounded-full bg-ink/70" />
      </span>
      <span className="flex h-2.5 items-center px-1"><span className="h-0.5 w-3/4 rounded-full bg-muted/50" /></span>
      <span className="flex h-2.5 items-center px-1"><span className="h-0.5 w-1/2 rounded-full bg-muted/50" /></span>
    </span>
    <span className="flex flex-1 flex-col gap-1.5 p-2">
      <span className="h-1.5 w-1/2 rounded-full bg-ink" />
      <span className="flex flex-col gap-1 rounded-[4px] border border-line bg-panel p-1.5">
        <span className="h-0.5 w-5/6 rounded-full bg-muted/70" />
        <span className="h-0.5 w-2/3 rounded-full bg-faint/60" />
        <span className="mt-0.5 h-1 rounded-full bg-track"><span className="block h-full w-3/5 rounded-full bg-data" /></span>
      </span>
      <span className="mt-auto ml-auto h-2.5 w-8 rounded-[3px] bg-accent" />
    </span>
  </span>
);

/** The five palettes as cards, each a native radio drawn as a small window in its colours. */
const AccentPicker = () => {
  const accent = useAccent();
  const { saving, pick } = useSave<Accent>('Accent', (next) => accentStore.set(next));
  return (
    <div role="radiogroup" aria-labelledby="accent-label" aria-busy={saving || undefined} className="grid grid-cols-2 gap-3 @md:grid-cols-3 @xl:grid-cols-5">
      {accents.map((value) => {
        const checked = accent === value;
        return (
          <label
            key={value}
            data-accent-card={value}
            className={cx(
              'group relative flex cursor-pointer flex-col gap-2 rounded-xl border p-1.5 pb-2.5',
              'motion-safe:active:scale-[0.985] transition-[scale,box-shadow,border-color] duration-(--motion-base)',
              'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-4 has-[:focus-visible]:outline-focus',
              !checked ? 'border-line hover:border-line-strong'
                // Graphite's accent is ink, the darkest stroke on the page: its ring is softened to sit beside the others.
                : value === 'graphite' ? 'border-transparent shadow-[0_0_0_2px_color-mix(in_oklab,var(--color-focus)_55%,transparent)]'
                  : 'border-transparent shadow-[0_0_0_2px_var(--color-focus)]',
            )}
          >
            <input
              type="radio"
              name="accent"
              value={value}
              checked={checked}
              data-accent-option={value}
              onChange={() => { void pick(value); }}
              aria-describedby={`accent-note-${value}`}
              className="sr-only"
            />
            <Preview accent={value} />
            <span className="flex items-center justify-between gap-2 px-1">
              <span className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
                <span aria-hidden style={accentStyle(value)} className="size-2.5 rounded-full bg-accent ring-1 ring-line-strong" />
                {accentLabels[value]}
              </span>
              <Check
                size={14}
                strokeWidth={2.25}
                aria-hidden
                className={cx('text-focus transition-[opacity,scale] duration-(--motion-base) ease-spring', checked ? 'scale-100 opacity-100' : 'opacity-0 motion-safe:scale-50')}
              />
            </span>
            <span id={`accent-note-${value}`} className="px-1 text-xs leading-4 text-muted">{palettes[value].note}</span>
          </label>
        );
      })}
    </div>
  );
};

export const Appearance = () => (
  <Page title="Appearance">
    <section className="flex flex-col gap-5 rounded-xl border border-line bg-panel px-5 py-4 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h2 id="theme-label" className="text-[13px] font-medium">Theme</h2>
        <ThemeControl />
      </div>
      <div className="@container flex flex-col gap-3 border-t border-line pt-4">
        <h2 id="accent-label" className="text-[13px] font-medium">Accent</h2>
        <AccentPicker />
      </div>
    </section>
    <AppMenuRow />
  </Page>
);
