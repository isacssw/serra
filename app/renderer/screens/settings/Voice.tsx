// Settings › Voice: the voice bubble's shortcut and the system voice it speaks with. App prefs, not the bot's profile:
// the shortcut and the voices are this Mac's. Both apply at once, with no restart.
import { useCallback, useEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Keyboard, Play, RotateCcw } from 'lucide-react';
import type { VoiceSettings } from '../../../../src/api.ts';
import { serra } from '../../bridge.ts';
import { platform } from '../../platform.ts';
import { useSettleWhenReady } from '../../shell/screen-transition.ts';
import { Button, cx, Page, Select, SkeletonRows, useToast } from '../../ui/index.ts';
import { hotkeyLabel } from '../../voice/pill.logic.ts';
import { AUTOMATIC, keycaps, needsBetterVoice, readShortcut, voiceRows } from './voice-settings.logic.ts';

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');

const Card = ({ title, description, children }: { title: string; description: string; children: ReactNode }) => (
  <section className="flex flex-col gap-3 rounded-xl border border-line bg-panel px-5 py-4 shadow-card">
    <div className="flex flex-col gap-0.5">
      <h2 className="text-[13px] font-medium">{title}</h2>
      <p className="text-xs text-muted">{description}</p>
    </div>
    {children}
  </section>
);

/** The shortcut as keycaps: ⌥ Space. */
const Keys = ({ accelerator }: { accelerator: string | null }) => {
  if (!accelerator) return <span className="text-xs text-muted">None. Use Talk to Serra in the menu bar.</span>;
  return (
    <span className="inline-flex items-center gap-1" data-voice-hotkey={accelerator}>
      {keycaps(accelerator).map((part) => (
        <kbd key={part} className="min-w-6 rounded-md border border-line-control bg-control px-1.5 py-0.5 text-center font-sans text-[12px] shadow-field">{part}</kbd>
      ))}
    </span>
  );
};

const ShortcutCard = ({ settings, save }: { settings: VoiceSettings; save: (accelerator: string | null) => Promise<void> }) => {
  const [recording, setRecording] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    const read = readShortcut(event);
    if (read.kind === 'waiting') return;
    if (read.kind === 'cancel') { setRecording(false); setHint(null); return; }
    if (read.kind === 'invalid') { setHint(read.reason); return; }
    setRecording(false);
    setHint(null);
    void save(read.accelerator);
  };
  return (
    <Card title="Shortcut" description="Press it anywhere to talk to Serra; press it again to stop, or to edit before your words are sent.">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Keys accelerator={settings.hotkey} />
        <div className="flex items-center gap-1.5">
          {settings.chosenHotkey && (
            <Button size="sm" variant="ghost" icon={<RotateCcw size={13} aria-hidden />} data-voice-hotkey-reset onClick={() => { void save(null); }}>
              Use ⌥ Space
            </Button>
          )}
          <Button
            size="sm"
            variant={recording ? 'primary' : 'secondary'}
            icon={<Keyboard size={13} aria-hidden />}
            aria-pressed={recording}
            data-voice-hotkey-record={recording ? 'on' : 'off'}
            onClick={() => { setRecording((on) => !on); setHint(null); }}
            onKeyDown={onKeyDown}
            onBlur={() => setRecording(false)}
          >
            {recording ? 'Press the new shortcut…' : 'Change'}
          </Button>
        </div>
      </div>
      {/* Always in the page, so a screen reader hears the prompt when recording starts. */}
      <p className={cx('text-xs text-muted', !recording && !hint && 'sr-only')} role="status">
        {recording || hint ? hint ?? 'Hold ⌘, ⌃ or ⌥ and press a key. Esc cancels.' : ''}
      </p>
    </Card>
  );
};

const VoiceCard = ({ settings, save }: { settings: VoiceSettings; save: (id: string | null) => Promise<void> }) => {
  const value = settings.chosenVoice ?? AUTOMATIC;
  const rows = voiceRows(settings.voices, settings.chosenVoice ? null : settings.voice?.name ?? null);
  const preview = (choice: string): void => { void serra()?.voice.preview(choice === AUTOMATIC ? null : choice).catch(() => {}); };
  return (
    <Card title="Voice" description="The system voice Serra answers with. Premium voices sound the most natural.">
      <div className="flex flex-wrap items-end gap-2">
        <Select
          aria-label="Voice"
          className="min-w-64 flex-1"
          value={value}
          options={rows}
          placeholder={settings.voices.length ? 'Pick a voice' : 'Loading voices…'}
          onChange={(next) => { void save(next === AUTOMATIC ? null : next).then(() => preview(next)); }}
        />
        <Button variant="secondary" icon={<Play size={13} aria-hidden />} data-voice-preview onClick={() => preview(value)}>Preview</Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted" data-voice-in-use>
          {settings.voice ? `Speaking with ${settings.voice.name}.` : 'The voice starts with the bubble.'}
          {needsBetterVoice(settings.voices) && ' Only standard voices are installed, and they sound robotic.'}
        </p>
        <Button size="sm" variant="ghost" data-voice-get-more onClick={() => { void serra()?.voice.act({ kind: 'fix', what: 'voices' }).catch(() => {}); }}>
          Get more voices…
        </Button>
      </div>
      <p className="text-xs text-faint">In System Settings › Accessibility › Read &amp; Speak, click ⓘ next to System voice and download a Premium voice under English.</p>
    </Card>
  );
};

export const Voice = () => {
  const toast = useToast();
  const [settings, setSettings] = useState<VoiceSettings | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    serra()?.voice.settings().then((next) => { if (live) setSettings(next); }, (error: unknown) => { if (live) setFailed(errorText(error)); });
    return () => { live = false; };
  }, []);
  useSettleWhenReady(platform !== 'darwin' || settings !== null || failed !== null);

  const saveHotkey = useCallback(async (accelerator: string | null): Promise<void> => {
    try {
      const next = await serra()?.voice.setHotkey(accelerator);
      if (next) setSettings(next);
      toast({ message: `Shortcut set to ${hotkeyLabel(next?.hotkey ?? null) ?? 'none'}.`, tone: 'success' });
    } catch (error) { toast({ message: errorText(error), tone: 'error' }); }
  }, [toast]);
  const saveVoice = useCallback(async (id: string | null): Promise<void> => {
    try {
      const next = await serra()?.voice.setVoice(id);
      if (next) setSettings(next);
    } catch (error) { toast({ message: errorText(error), tone: 'error' }); }
  }, [toast]);

  if (platform !== 'darwin') {
    return <Page title="Voice"><p className="text-[13px] text-muted">Talking to Serra needs a Mac with macOS 26.</p></Page>;
  }
  return (
    <Page title="Voice">
      {failed && <p className="text-[13px] text-down" role="alert">{failed}</p>}
      {!settings && !failed && <SkeletonRows label="Loading voice settings" rows={2} icon={false} />}
      {settings && (
        <>
          {!settings.available && <p className="text-[13px] text-muted">Voice needs macOS 26. The shortcut still opens the bubble for typing.</p>}
          <ShortcutCard settings={settings} save={saveHotkey} />
          {settings.available && <VoiceCard settings={settings} save={saveVoice} />}
        </>
      )}
    </Page>
  );
};
