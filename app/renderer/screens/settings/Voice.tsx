// Settings › Voice: the voice bubble's shortcut and the system voice it speaks with. App prefs, not the bot's profile:
// the shortcut and the voices are this Mac's. Both apply at once, with no restart. One panel, laid out like
// Appearance: each part a title with its control, split by a hairline.
import { useCallback, useEffect, useState } from 'react';
import { Keyboard, Play, RotateCcw } from 'lucide-react';
import type { VoiceSettings } from '../../../../src/api.ts';
import { serra } from '../../bridge.ts';
import { platform } from '../../platform.ts';
import { useSettleWhenReady } from '../../shell/screen-transition.ts';
import { Button, cx, Page, Select, useToast } from '../../ui/index.ts';
import { hotkeyLabel } from '../../voice/pill.logic.ts';
import { AUTOMATIC, heldKeycaps, keycaps, needsBetterVoice, readShortcut, voiceRows } from './voice-settings.logic.ts';

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');

const KEYCAP = 'inline-flex h-6 min-w-6 items-center justify-center rounded-md border border-line-strong bg-raised px-1.5 font-sans text-[12px] text-ink';

/** Keycaps, read-only: ⌥ Space. */
const Keycaps = ({ caps }: { caps: string[] }) => (
  <span className="inline-flex items-center gap-1">
    {caps.map((part) => <kbd key={part} className={KEYCAP}>{part}</kbd>)}
  </span>
);

/**
 * Change turns the keys into a recorder: it shows the modifiers as they are held, the next press with ⌘, ⌃ or ⌥ is the
 * new shortcut, Esc or a click elsewhere cancels. While it records, the window's own shortcuts (⌘K and the rest) wait.
 * The row keeps its size throughout, so nothing below it moves.
 */
const ShortcutSection = ({ settings, save }: { settings: VoiceSettings; save: (accelerator: string | null) => Promise<boolean> }) => {
  const [recording, setRecording] = useState(false);
  const [held, setHeld] = useState<string[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const stop = useCallback(() => { setRecording(false); setHeld([]); setProblem(null); }, []);

  useEffect(() => {
    if (!recording) return undefined;
    const down = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const read = readShortcut(event);
      if (read.kind === 'waiting') { setHeld(heldKeycaps(event)); return; }
      if (read.kind === 'cancel') { stop(); return; }
      if (read.kind === 'invalid') { setHeld([]); setProblem(read.reason); return; }
      stop();
      void save(read.accelerator);
    };
    const up = (event: KeyboardEvent): void => { setHeld(heldKeycaps(event)); };
    // Switching to another app ends it too: the modifiers held on the way out would never be let go here.
    window.addEventListener('blur', stop);
    // Capture on the window, ahead of the palette's and the shell's own listeners.
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
      window.removeEventListener('blur', stop);
    };
  }, [recording, save, stop]);

  const note = problem ?? (recording ? 'Hold ⌘, ⌃ or ⌥ and press a key. Esc cancels.' : 'Press it anywhere to talk to Serra. Press it again to stop; you can still edit your words before they’re sent.');
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[13px] font-medium">Shortcut</h2>
        <div className="flex items-center gap-2">
          {recording ? (
            <span
              aria-hidden
              data-voice-recorder
              // A click on the box keeps recording: Cancel keeps focus, so its blur doesn't end it.
              onMouseDown={(event) => event.preventDefault()}
              className="inline-flex h-7 min-w-32 items-center justify-center gap-1 rounded-md border border-dashed border-focus px-2 text-[12px] text-muted"
            >
              {held.length ? <Keycaps caps={held} /> : 'Press keys…'}
            </span>
          ) : settings.hotkey ? (
            <span data-voice-hotkey={settings.hotkey}><Keycaps caps={keycaps(settings.hotkey)} /></span>
          ) : (
            <span className="text-xs text-muted">None: use Talk to Serra in the menu bar.</span>
          )}
          {settings.chosenHotkey && !recording && (
            <Button size="sm" variant="ghost" icon={<RotateCcw size={13} aria-hidden />} data-voice-hotkey-reset onClick={() => { void save(null); }}>
              Use ⌥ Space
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            className="w-24 justify-center"
            icon={recording ? undefined : <Keyboard size={13} aria-hidden />}
            aria-describedby="voice-shortcut-note"
            data-voice-hotkey-record={recording ? 'on' : 'off'}
            onClick={() => { if (recording) stop(); else { setProblem(null); setRecording(true); } }}
            onBlur={stop}
          >
            {recording ? 'Cancel' : 'Change'}
          </Button>
        </div>
      </div>
      <p id="voice-shortcut-note" role="status" className={cx('min-h-4 text-xs', problem ? 'text-down' : 'text-muted')}>{note}</p>
    </div>
  );
};

const VoiceSection = ({ settings, save, preview }: { settings: VoiceSettings; save: (id: string | null) => Promise<boolean>; preview: (choice: string) => void }) => {
  const value = settings.chosenVoice ?? AUTOMATIC;
  const rows = voiceRows(settings.voices, settings.chosenVoice ? null : settings.voice?.name ?? null);
  const robotic = needsBetterVoice(settings.voices);
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-[13px] font-medium">Voice</h2>
        <p className="text-xs text-muted" data-voice-in-use>
          {settings.voice ? `Speaking with ${settings.voice.name}` : 'The voice starts with the bubble'}
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Select
          aria-label="Voice"
          className="min-w-64 flex-1"
          value={value}
          options={rows}
          placeholder={settings.voices.length ? 'Pick a voice' : 'Loading voices…'}
          onChange={(next) => { void save(next === AUTOMATIC ? null : next).then((saved) => { if (saved) preview(next); }); }}
        />
        <Button variant="secondary" icon={<Play size={13} aria-hidden />} data-voice-preview onClick={() => preview(value)}>Preview</Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className={cx('text-xs', robotic ? 'text-ink' : 'text-muted')}>
          {robotic
            ? 'Only standard voices are installed, and they sound robotic. In System Settings › Accessibility › Read & Speak, click ⓘ next to System voice and download a Premium voice under English.'
            : 'Premium voices sound the most natural.'}
        </p>
        <Button size="sm" variant="ghost" flush data-voice-get-more onClick={() => { void serra()?.voice.act({ kind: 'fix', what: 'voices' }).catch(() => {}); }}>
          Get more voices…
        </Button>
      </div>
    </div>
  );
};

/** What the panel looks like while the settings load: its two parts, so nothing jumps when they arrive. */
const Loading = () => (
  <section role="status" aria-label="Loading voice settings" className="flex flex-col gap-4 rounded-xl border border-line bg-panel px-5 py-4 shadow-card">
    {[0, 1].map((part) => (
      <div key={part} aria-hidden className={cx('flex flex-col gap-3', part > 0 && 'border-t border-line pt-4')}>
        <span className="skeleton h-3 w-24" style={{ animationDelay: `${part * 90}ms` }} />
        <span className="skeleton h-7 w-full rounded-md" style={{ animationDelay: `${part * 90}ms` }} />
      </div>
    ))}
  </section>
);

export const Voice = () => {
  const toast = useToast();
  const [settings, setSettings] = useState<VoiceSettings | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    const read = (): void => {
      serra()?.voice.settings().then((next) => { if (live) { setSettings(next); setFailed(null); } }, (error: unknown) => { if (live) setFailed(errorText(error)); });
    };
    read();
    // Back from System Settings, where "Get more voices…" leads: a voice downloaded there shows at once.
    window.addEventListener('focus', read);
    return () => { live = false; window.removeEventListener('focus', read); };
  }, [attempt]);
  useSettleWhenReady(platform !== 'darwin' || settings !== null || failed !== null);

  const saveHotkey = useCallback(async (accelerator: string | null): Promise<boolean> => {
    try {
      const next = await serra()?.voice.setHotkey(accelerator);
      if (next) setSettings(next);
      toast({ message: `Shortcut set to ${hotkeyLabel(next?.hotkey ?? null) ?? 'none'}.`, tone: 'success' });
      return true;
    } catch (error) { toast({ message: errorText(error), tone: 'error' }); return false; }
  }, [toast]);
  const saveVoice = useCallback(async (id: string | null): Promise<boolean> => {
    try {
      const next = await serra()?.voice.setVoice(id);
      if (next) setSettings(next);
      return true;
    } catch (error) { toast({ message: `Voice not changed: ${errorText(error)}`, tone: 'error' }); return false; }
  }, [toast]);
  const preview = useCallback((choice: string): void => {
    serra()?.voice.preview(choice === AUTOMATIC ? null : choice).catch((error: unknown) => { toast({ message: `Couldn’t play the preview: ${errorText(error)}`, tone: 'error' }); });
  }, [toast]);

  if (platform !== 'darwin') {
    return <Page title="Voice"><p className="text-[13px] text-muted">Talking to Serra needs a Mac with macOS 26.</p></Page>;
  }
  return (
    <Page title="Voice">
      {failed && !settings && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-panel px-5 py-4 shadow-card">
          <p className="text-[13px] text-down">Couldn’t read the voice settings: {failed}</p>
          <Button size="sm" variant="secondary" onClick={() => { setFailed(null); setAttempt((n) => n + 1); }}>Try again</Button>
        </div>
      )}
      {!settings && !failed && <Loading />}
      {settings && (
        <>
          {!settings.available && <p className="text-[13px] text-muted">Voice needs macOS 26. The shortcut still opens the bubble for typing.</p>}
          <section className="flex flex-col gap-4 rounded-xl border border-line bg-panel px-5 py-4 shadow-card">
            <ShortcutSection settings={settings} save={saveHotkey} />
            {settings.available && <VoiceSection settings={settings} save={saveVoice} preview={preview} />}
          </section>
        </>
      )}
    </Page>
  );
};
