// The voice bubble (app/main/voice): a capsule at the bottom of the screen with the orb, what was heard and where it
// goes, and above it a card with Serra's answer, word by word as it is spoken, or the question a job waits on. It is a
// view of the main process's `VoiceView` only; every button is a `voice.act`.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { ArrowUp, Check, ChevronDown, CircleHelp, CornerDownLeft, ExternalLink, Keyboard, Mic, Pencil, Plus, ShieldAlert, Square, Volume2, VolumeX, X } from 'lucide-react';
import type { VoiceAction, VoiceTarget, VoiceView } from '../../../src/api.ts';
import { applyAccent } from '../accent.logic.ts';
import { serra } from '../bridge.ts';
import { useLingering } from '../ui/Dialog.tsx';
import { Orb } from './Orb.tsx';
import { activityLabel, captionPieces, elapsed, hasResponse, hotkeyLabel, moodOf, pickerMove, pillStyle, statusLine } from './pill.logic.ts';
import { playCue } from './sounds.ts';
import { Wave } from './Wave.tsx';
import './pill.css';

const act = (action: VoiceAction): void => { void serra()?.voice.act(action).catch(() => {}); };

/** The glass and its greys (pill.logic.ts), set once on the stage. */
const STAGE_STYLE = pillStyle();

/**
 * The bubble's main buttons and focus ring wear the accent picked in Settings › Appearance. It is read when the page
 * loads (the window is still hidden then, so the first show has it) and again each time the bubble shows or hides, so a
 * change made in the main window is there the next time it is called up.
 */
const useAccent = (shown: boolean): void => {
  useEffect(() => {
    void serra()?.app.getPrefs().then((prefs) => applyAccent(prefs.accent, document.documentElement)).catch(() => {});
  }, [shown]);
};

/** Re-renders every `ms` while `on`, for the card's "12s". */
const useNow = (on: boolean, ms = 1000): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [on, ms]);
  return now;
};

/**
 * The pointer is on the bubble: clicks reach it instead of passing through to the app behind. The window forwards
 * pointer moves while it lets clicks through, so each move checks what is under the pointer. Enter and leave events
 * aren't enough: a card that goes away under the pointer never sends its leave, and the bubble would stay unclickable.
 * When the bubble hides, the app lets clicks through again, so the next time it shows, the first move tells it anew.
 */
const useHitTest = (shown: boolean): void => {
  const told = useRef<boolean | null>(null);
  useEffect(() => { if (!shown) told.current = null; }, [shown]);
  useEffect(() => {
    const tell = (on: boolean): void => {
      if (told.current === on) return;
      told.current = on;
      void serra()?.voice.hover(on).catch(() => {});
    };
    const move = (event: MouseEvent): void => { tell(event.target instanceof Element && event.target.closest('.vp-hit') !== null); };
    const out = (): void => tell(false);
    document.addEventListener('mousemove', move);
    document.documentElement.addEventListener('mouseleave', out);
    return () => {
      document.removeEventListener('mousemove', move);
      document.documentElement.removeEventListener('mouseleave', out);
    };
  }, []);
};

const IconButton = ({ label, onClick, primary, tone, children, disabled }: { label: string; onClick: () => void; primary?: boolean; tone?: 'stop'; children: ReactNode; disabled?: boolean }) => (
  <button type="button" className="vp-icon" data-primary={primary === true} data-tone={tone} aria-label={label} title={label} onClick={onClick} disabled={disabled}>
    {children}
  </button>
);

/** The review ring around the orb: it closes as the send nears, picking up where it is if the page loads late. */
const Ring = ({ ring }: { ring: NonNullable<VoiceView['ring']> }) => {
  const [delay] = useState(() => -Math.min(ring.ms, Math.max(0, Date.now() - ring.startedAt)));
  return (
    <svg className="vp-ring" viewBox="0 0 56 56" aria-hidden="true">
      <circle cx="28" cy="28" r="25" style={{ animationDuration: `${ring.ms}ms`, animationDelay: `${delay}ms` }} />
    </svg>
  );
};

const StatusDot = ({ state }: { state: string }) => <span className="vp-dot" data-state={state} aria-hidden="true" />;

/**
 * Whether a scrolling box has more below what shows: kept true to its size, which changes when a question or notice
 * arrives under it or goes away, and to its scroll position. Drives the fade at its lower edge (`data-more`).
 */
const useHasMore = <T extends HTMLElement>(): [RefObject<T | null>, boolean, () => void] => {
  const box = useRef<T>(null);
  const [more, setMore] = useState(false);
  const measure = useCallback(() => {
    const element = box.current;
    if (element) setMore(element.scrollTop + element.clientHeight < element.scrollHeight - 1);
  }, []);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return undefined;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    return () => observer.disconnect();
  }, [measure]);
  return [box, more, measure];
};

/** How long a scroll by hand keeps the caption from following the voice. */
const HAND_SCROLL_MS = 3000;

/**
 * Serra's words, lit up as the voice reaches them. A long answer scrolls, its lower edge fading while there is more, and
 * it follows the word being said unless it was just scrolled by hand.
 */
const Caption = ({ caption }: { caption: NonNullable<VoiceView['caption']> }) => {
  const [box, more, measure] = useHasMore<HTMLParagraphElement>();
  const handScrolled = useRef(-Infinity);
  useLayoutEffect(measure, [caption.text, measure]);
  useLayoutEffect(() => {
    const element = box.current;
    const now = element?.querySelector('[data-state="now"]');
    if (!element || !now || performance.now() - handScrolled.current < HAND_SCROLL_MS) return;
    // Keep the word a line clear of the fade at the bottom; instant, so Reduce Motion needs nothing else.
    const word = now.getBoundingClientRect();
    const view = element.getBoundingClientRect();
    const below = word.bottom - (view.bottom - 32);
    if (below > 0) element.scrollTop += below;
    else if (word.top < view.top) element.scrollTop -= view.top - word.top;
  }, [caption.upTo, box]);
  // A new answer starts at its top, following the voice again (the element stays, so the live region keeps speaking).
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = 0;
    handScrolled.current = -Infinity;
    measure();
  }, [caption.id, box, measure]);
  const byHand = (): void => { handScrolled.current = performance.now(); };
  return (
    <p ref={box} className="vp-caption" aria-live="polite" data-more={more} onScroll={measure} onWheel={byHand} onPointerDown={byHand}>
      {captionPieces(caption.text, caption.upTo, caption.speaking).map((piece, index) => (
        <span key={index} data-state={piece.state}>{piece.text}</span>
      ))}
    </p>
  );
};

/** A question's words, scrolling when they are long, so its answers stay in view under them. */
const QuestionText = ({ text }: { text: string }) => {
  const [box, more, measure] = useHasMore<HTMLParagraphElement>();
  useLayoutEffect(measure, [text, measure]);
  return <p ref={box} className="vp-question-text" data-more={more} onScroll={measure}>{text}</p>;
};

const Question = ({ card }: { card: NonNullable<VoiceView['card']> }) => (
  <div className="vp-question" data-permission={card.permission}>
    <div className="vp-question-head">
      {card.permission ? <ShieldAlert size={15} strokeWidth={2.2} aria-hidden="true" /> : <CircleHelp size={15} strokeWidth={2.2} aria-hidden="true" />}
      <span>{card.permission ? 'Permission needed' : card.header || 'Question'}</span>
    </div>
    <QuestionText text={card.question} />
    <div className="vp-options">
      {card.options.map((option, index) => (
        <button key={option.value} type="button" className="vp-option" data-primary={index === 0} onClick={() => act({ kind: 'answer', value: option.value })}>
          {option.label}
        </button>
      ))}
    </div>
  </div>
);

const Notice = ({ notice }: { notice: NonNullable<VoiceView['notice']> }) => {
  const fix: Record<string, string> = { microphone: 'Open Settings', 'start-bot': 'Start Serra', voices: 'Voices…', type: 'Type' };
  return (
    <div className="vp-notice" data-tone={notice.tone} role={notice.tone === 'error' ? 'alert' : 'status'}>
      <span>{notice.text}</span>
      {notice.action && notice.action !== 'type' ? (
        <button type="button" className="vp-link" onClick={() => notice.action && notice.action !== 'type' && act({ kind: 'fix', what: notice.action })}>{fix[notice.action]}</button>
      ) : null}
    </div>
  );
};

/** A card above the capsule. One that is going away fades out, takes no clicks and is left out of the hit test. */
const cardProps = (leaving: boolean, className = '') => ({
  className: `vp-card${className ? ` ${className}` : ''}${leaving ? '' : ' vp-hit'}`,
  'data-leaving': leaving || undefined,
  inert: leaving || undefined,
});

/** Above the capsule: the job the words went to, then what Serra says, or what the job is waiting on. */
const Response = ({ view, now, leaving }: { view: VoiceView; now: number; leaving: boolean }) => {
  const { activity, caption, card, elsewhere, notice } = view;
  const canOpen = activity !== null || card !== null || elsewhere !== null;
  return (
    <section {...cardProps(leaving)} aria-label="Serra">
      {canOpen || view.demo ? (
        <header className="vp-card-head">
          {activity ? (
            <>
              <StatusDot state={activity.state} />
              <span className="vp-job" title={activity.job}>{activity.job}</span>
              <span className="vp-state">{activityLabel[activity.state]}</span>
              <span className="vp-time">{elapsed(activity.since, now)}</span>
            </>
          ) : <span className="vp-job vp-dim">Serra</span>}
          <span className="vp-grow" />
          {view.demo ? <span className="vp-demo" title="Simulated jobs: nothing reaches a real worker">Demo</span> : null}
          {canOpen ? (
            <button type="button" className="vp-link" onClick={() => act({ kind: 'open' })}>
              {elsewhere ? `Open in ${elsewhere.where}` : 'Open'} <ExternalLink size={12} strokeWidth={2.2} aria-hidden="true" />
            </button>
          ) : null}
        </header>
      ) : null}
      {caption ? <Caption caption={caption} /> : null}
      {card ? <Question card={card} /> : null}
      {elsewhere && !caption ? <p className="vp-caption vp-dim">{elsewhere.job} is waiting for you in {elsewhere.where}.</p> : null}
      {notice ? <Notice notice={notice} /> : null}
    </section>
  );
};

const ROW_META: Record<NonNullable<VoiceTarget['status']>, string> = { waiting: 'needs you', running: 'working', idle: 'earlier', failed: 'stopped' };

const PICKER_ID = 'vp-picker-list';

/**
 * Where the words go: a list of jobs. It takes focus on the current one when it opens; ↑ ↓ Home End move, Return or a
 * click picks, Esc closes (Pill's key handler) and gives focus back to the line that opened it.
 */
const Picker = ({ view, close, leaving }: { view: VoiceView; close: () => void; leaving: boolean }) => {
  const pick = (target: VoiceTarget): void => { act({ kind: 'target', id: target.id }); close(); };
  const key = hotkeyLabel(view.hotkey);
  const [list, more, measure] = useHasMore<HTMLUListElement>();
  useLayoutEffect(measure, [view.targets.length, measure]);
  const current = Math.max(0, view.targets.findIndex((target) => target.id === view.target.id));
  useEffect(() => {
    if (leaving) return;
    // When it opens (the current row changes only by picking, which closes it): moving between rows is the keys' job.
    list.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[current]?.focus();
  }, [leaving, current, list]);
  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
    const options = [...(list.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])];
    const from = options.findIndex((option) => option === document.activeElement);
    const next = pickerMove(from < 0 ? current : from, event.key, options.length);
    if (next === null) return;
    event.preventDefault();
    options[next]?.focus();
  };
  return (
    <section {...cardProps(leaving, 'vp-picker')} aria-label="Where your words go">
      <div className="vp-picker-title" id="vp-picker-title">Talk to</div>
      <ul ref={list} id={PICKER_ID} role="listbox" aria-labelledby="vp-picker-title" data-more={more} onScroll={measure} onKeyDown={onKeyDown}>
        {view.targets.map((target, index) => (
          <li key={target.id} role="none">
            <button type="button" role="option" tabIndex={index === current ? 0 : -1} aria-selected={target.id === view.target.id} className="vp-row" onClick={() => pick(target)}>
              {target.kind === 'new' ? <span className="vp-row-icon"><Plus size={13} strokeWidth={2.4} /></span> : <StatusDot state={target.status ?? 'idle'} />}
              <span className="vp-row-title">{target.kind === 'new' ? 'New job' : target.title}</span>
              {target.status && target.kind === 'job' ? <span className="vp-row-meta">{ROW_META[target.status]}</span> : null}
              {target.id === view.target.id ? <Check size={14} strokeWidth={2.4} className="vp-row-check" /> : null}
            </button>
          </li>
        ))}
      </ul>
      <footer className="vp-picker-foot">
        <span>{view.voice ? `Voice: ${view.voice.name}` : view.available ? 'Voice' : 'Voice off: type instead'}{key ? ` · ${key} to talk` : ''}</span>
        {view.voice?.quality === 'compact' ? <button type="button" className="vp-link" onClick={() => act({ kind: 'fix', what: 'voices' })}>Get a natural voice</button> : null}
      </footer>
    </section>
  );
};

/** What is being heard: the newest words stay in view, and the start fades out only once it runs off the left. */
const LiveTranscript = ({ text }: { text: string }) => {
  const line = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const element = line.current;
    // Overflow at the start isn't scrollable, so scrollWidth misses it: measure the words themselves.
    const words = element?.firstElementChild;
    if (element && words instanceof HTMLElement) setOverflow(words.offsetWidth > element.clientWidth + 1);
  }, [text]);
  return <span ref={line} className="vp-transcript vp-live" data-overflow={overflow}><span>{text}</span></span>;
};

const Capsule = ({ view, picking, openPicker, trigger }: { view: VoiceView; picking: boolean; openPicker: () => void; trigger: RefObject<HTMLButtonElement | null> }) => {
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(view.draft);
  useEffect(() => { if (view.typing) { setDraft(view.draft); input.current?.focus(); } }, [view.typing, view.draft]);

  const { phase } = view;
  const mood = moodOf(view);
  const wide = phase !== 'idle' || view.typing || view.transcript !== '';
  const key = hotkeyLabel(view.hotkey);

  const onKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); act({ kind: 'draft', text: draft }); act({ kind: 'send' }); }
  };

  let primary: ReactNode;
  if (view.typing) {
    primary = (
      <input ref={input} className="vp-input" value={draft} placeholder="Type to Serra…" aria-label="Message"
        onChange={(event) => { setDraft(event.target.value); act({ kind: 'draft', text: event.target.value }); }} onKeyDown={onKey} />
    );
  } else if (phase === 'listening') {
    primary = view.transcript ? <LiveTranscript text={view.transcript} /> : <span className="vp-shimmer">Listening…</span>;
  } else if (phase === 'thinking' || phase === 'review' || phase === 'sending') {
    primary = <span className="vp-transcript" data-phase={phase}>{view.transcript || '…'}</span>;
  } else if (phase === 'speaking') {
    primary = <span className="vp-shimmer vp-warm">Serra is answering</span>;
  } else {
    primary = <span className="vp-hint">{view.available ? 'Ask Serra anything' : 'Type to Serra'}</span>;
  }

  return (
    <div className="vp-capsule vp-hit" data-wide={wide} data-mood={mood} style={{ ['--vp-level' as string]: phase === 'listening' ? view.level.toFixed(3) : '0' }}>
      <button type="button" className="vp-orb-button" aria-label={phase === 'listening' ? 'Stop listening' : 'Talk'} onClick={() => act({ kind: 'toggle' })}>
        <Orb mood={mood} level={phase === 'listening' ? view.level : 0} beat={view.caption?.upTo ?? 0} />
        {view.ring ? <Ring key={view.ring.startedAt} ring={view.ring} /> : null}
      </button>
      <div className="vp-body">
        <div className="vp-primary">{primary}</div>
        <button
          ref={trigger}
          type="button"
          className="vp-target"
          onClick={openPicker}
          aria-label={`Where your words go: ${statusLine(view)}`}
          aria-haspopup="listbox"
          aria-expanded={picking}
          aria-controls={picking ? PICKER_ID : undefined}
        >
          <CornerDownLeft size={11} strokeWidth={2.4} aria-hidden="true" />
          <span>{statusLine(view)}</span>
          <ChevronDown size={11} strokeWidth={2.4} aria-hidden="true" />
        </button>
      </div>
      <div className="vp-actions">
        {phase === 'listening' ? (
          <>
            <Wave level={view.level} />
            <IconButton label="Stop" tone="stop" primary onClick={() => act({ kind: 'stop' })}><Square size={12} strokeWidth={0} fill="currentColor" /></IconButton>
          </>
        ) : phase === 'review' ? (
          <>
            <IconButton label="Edit" onClick={() => act({ kind: 'edit' })}><Pencil size={14} strokeWidth={2.2} /></IconButton>
            <IconButton label="Send now" primary onClick={() => act({ kind: 'send' })}><ArrowUp size={16} strokeWidth={2.6} /></IconButton>
          </>
        ) : phase === 'thinking' || phase === 'sending' ? (
          <span className="vp-spinner" role="img" aria-label={phase === 'sending' ? 'Sending' : 'Finishing'} />
        ) : phase === 'speaking' ? (
          <>
            <IconButton label={view.muted ? 'Unmute' : 'Mute'} onClick={() => act({ kind: 'mute' })}>{view.muted ? <VolumeX size={15} strokeWidth={2.2} /> : <Volume2 size={15} strokeWidth={2.2} />}</IconButton>
            <IconButton label="Stop speaking" tone="stop" primary onClick={() => act({ kind: 'hush' })}><Square size={12} strokeWidth={0} fill="currentColor" /></IconButton>
          </>
        ) : view.typing ? (
          <>
            {view.available ? <IconButton label="Talk instead" onClick={() => act({ kind: 'toggle' })}><Mic size={15} strokeWidth={2.2} /></IconButton> : null}
            <IconButton label="Send" primary disabled={!draft.trim()} onClick={() => { act({ kind: 'draft', text: draft }); act({ kind: 'send' }); }}><ArrowUp size={16} strokeWidth={2.6} /></IconButton>
          </>
        ) : (
          <>
            {key && !wide ? <kbd className="vp-kbd">{key}</kbd> : null}
            <IconButton label="Type instead" onClick={() => act({ kind: 'type' })}><Keyboard size={15} strokeWidth={2.2} /></IconButton>
            {view.available ? <IconButton label="Talk" primary onClick={() => act({ kind: 'toggle' })}><Mic size={15} strokeWidth={2.4} /></IconButton> : null}
          </>
        )}
        <button type="button" className="vp-close" aria-label="Close" title="Close (Esc)" onClick={() => act({ kind: 'dismiss' })}><X size={12} strokeWidth={2.6} /></button>
      </div>
    </div>
  );
};

export const Pill = () => {
  const [view, setView] = useState<VoiceView | null>(null);
  const [picking, setPicking] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const lastCue = useRef<number | null>(null);
  /** Closes the picker. */
  const closePicker = useCallback(() => {
    setPicking(false);
    // Focus that was in it goes back where the person was: the message they are typing, or the line that opened it.
    if (document.activeElement?.closest('.vp-picker')) (document.querySelector<HTMLElement>('.vp-input') ?? trigger.current)?.focus();
  }, []);

  useEffect(() => {
    const bridge = serra();
    if (!bridge) return;
    void bridge.voice.view().then(setView).catch(() => {});
    return bridge.on.voice(setView);
  }, []);

  useEffect(() => {
    const cue = view?.cue;
    if (!cue || cue.at === lastCue.current) return;
    const first = lastCue.current === null;
    lastCue.current = cue.at;
    // A reload shouldn't replay the last sound.
    if (!first || Date.now() - cue.at < 1500) playCue(cue.kind);
  }, [view?.cue]);

  // Starting to talk, sending or hiding closes the picker: the card above is the answer's again. Only on the change, so a
  // picker opened mid-answer stays open while the level and the words keep coming.
  const shown = view?.shown ?? false;
  const phase = view?.phase ?? 'idle';
  useEffect(() => { setPicking(false); }, [shown, phase]);

  const onKey = useCallback((event: globalThis.KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    if (picking) { closePicker(); return; }
    act({ kind: view?.phase === 'idle' && !view.typing ? 'dismiss' : 'cancel' });
  }, [picking, view, closePicker]);
  useEffect(() => {
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onKey]);

  useHitTest(view?.shown === true);
  useAccent(view?.shown === true);
  const now = useNow(view?.activity !== null && view?.activity !== undefined);
  // The card above the capsule, kept a moment after it goes so it can fade out like the app's dialogs.
  const slot = !view ? null : picking ? 'picker' : hasResponse(view) ? 'response' : null;
  const keptSlot = useLingering(slot);
  const keptView = useLingering(slot ? view : null);
  if (!view) return null;
  const leaving = slot === null;
  const cardView = leaving ? keptView ?? view : view;
  return (
    <main className="vp-stage" data-shown={view.shown} style={STAGE_STYLE}>
      <div className="vp-stack">
        {keptSlot === 'picker' ? <Picker view={cardView} close={closePicker} leaving={leaving} />
          : keptSlot === 'response' && hasResponse(cardView) ? <Response view={cardView} now={now} leaving={leaving} /> : null}
        <Capsule view={view} picking={picking} trigger={trigger} openPicker={() => setPicking((open) => !open)} />
      </div>
    </main>
  );
};
